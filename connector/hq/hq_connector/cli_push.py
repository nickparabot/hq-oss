"""``hermes hq relay ...``, ``hermes hq push ...`` and ``hermes hq decisions`` (C2).

    hermes hq relay enrol --url https://relay.example [--token-file PATH]   # token prompted, never echoed
    hermes hq relay status [--json]
    hermes hq relay rotate
    hermes hq relay leave
    hermes hq push status [--json]       # outbox states, registrations, AC-45 send latency
    hermes hq push test                  # queue a content-free test event (channel hq.alerts)
    hermes hq decisions [--profile P] [--kind K] [--limit N] [--json]

The enrolment token (``hqre_...``) and the backend key (``hqrk_...``) are never printed, logged
or accepted as a command-line argument (it would land in shell history and ``ps``).
"""
from __future__ import annotations

import argparse
import getpass
import json
import secrets
import time
from pathlib import Path
from typing import Callable, Optional, TextIO

from . import audit as _audit
from .decisions import ITEM_KINDS, DecisionLog
from .outbox import Outbox
from .push import PushRegistry
from .relay_client import (
    RelayClient, RelayCredentials, RelayError, credentials_path, delete_credentials, load_credentials,
    normalise_relay_url, save_credentials)
from .store import Store

_CLI_ACTOR = "cli"


def setup(sub) -> None:
    relay = sub.add_parser("relay", help="Push relay enrolment for this backend (enrol, status, rotate, leave)")
    rsub = relay.add_subparsers(dest="relay_command", metavar="{enrol,status,rotate,leave}")
    enrol = rsub.add_parser("enrol", help="Enrol this backend with the push relay (one-time token from the relay operator)")
    enrol.add_argument("--url", required=True, help="Relay base URL, e.g. https://relay.example (https only)")
    enrol.add_argument("--token-file", default=None,
                       help="Read the enrolment token from this file (mode 0600) instead of prompting")
    # Declared only to refuse it: a token on the command line lands in shell history and `ps`
    # (and argparse would otherwise treat --token as an abbreviation of --token-file).
    enrol.add_argument("--token", dest="token_arg", default=None, help=argparse.SUPPRESS)
    status = rsub.add_parser("status", help="Show the relay enrolment and sender status (never the key)")
    status.add_argument("--json", action="store_true")
    rsub.add_parser("rotate", help="Rotate this backend's relay key (old key stops working at once)")
    rsub.add_parser("leave", help="Leave the relay: delete this backend and its device registrations there")

    push = sub.add_parser("push", help="Push outbox: status, or queue a test event")
    psub = push.add_subparsers(dest="push_command", metavar="{status,test}")
    pstatus = psub.add_parser("status", help="Outbox states, registrations and send latency (AC-45)")
    pstatus.add_argument("--json", action="store_true")
    psub.add_parser("test", help="Queue a content-free test event to every paired device with push on")

    dec = sub.add_parser("decisions", help="Decision log (append-only): answers given in HQ")
    dec.add_argument("--profile", default="")
    dec.add_argument("--kind", default="", choices=("",) + ITEM_KINDS)
    dec.add_argument("--limit", type=int, default=20)
    dec.add_argument("--json", action="store_true")


def handle(cmd: str, args: argparse.Namespace, out: TextIO, store: Store, *,
           read_secret: Callable[[str], str] = getpass.getpass,
           client_factory: Callable[..., RelayClient] = RelayClient) -> Optional[int]:
    if cmd == "relay":
        return _relay(args, out, store, read_secret, client_factory)
    if cmd == "push":
        return _push(args, out, store)
    if cmd == "decisions":
        return _decisions(args, out, store)
    return None


# ---- relay ---------------------------------------------------------------------------------

def _relay(args, out: TextIO, store: Store, read_secret, client_factory) -> int:
    sub = getattr(args, "relay_command", None)
    if sub == "enrol":
        return _enrol(args, out, store, read_secret, client_factory)
    try:
        creds = load_credentials()
    except Exception as exc:
        print(f"hq relay: {credentials_path()} is unusable: {exc}", file=out)
        return 1
    if sub == "rotate":
        if creds is None:
            print("hq relay: not enrolled", file=out)
            return 1
        try:
            backend_id, key = client_factory(creds.url, creds.backend_key).rotate()
        except RelayError as exc:
            print(f"hq relay: rotate failed ({exc.status} {exc.code})", file=out)
            return 1
        save_credentials(RelayCredentials(creds.url, backend_id, key, creds.enrolled_at))
        store.set_meta("relay_status_backend", None)
        _audit.audit("relay_rotate", outcome="ok", by=_CLI_ACTOR)
        print(f"Rotated the relay key for backend {backend_id}. The old key no longer works.", file=out)
        return 0
    if sub == "leave":
        if creds is None:
            print("hq relay: not enrolled", file=out)
            return 1
        try:
            client_factory(creds.url, creds.backend_key).leave()
        except RelayError as exc:
            if exc.status != 401:  # 401: the relay already forgot us
                print(f"hq relay: leave failed ({exc.status} {exc.code}); credentials kept", file=out)
                return 1
        delete_credentials()
        PushRegistry(store).requeue_all()
        _audit.audit("relay_leave", outcome="ok", by=_CLI_ACTOR)
        print("Left the relay: this backend and its device registrations are deleted there. "
              "Phones get no more pushes from this backend until it enrols again.", file=out)
        return 0
    # status (default)
    return _relay_status(args, out, store, creds)


def _read_token(args, read_secret) -> str:
    if args.token_file:
        path = Path(args.token_file)
        if path.stat().st_mode & 0o077:
            raise PermissionError(f"{path} is readable by group/others; chmod 600 it")
        return path.read_text(encoding="utf-8").strip()
    return read_secret("Relay enrolment token (hqre_..., not echoed): ").strip()


def _enrol(args, out: TextIO, store: Store, read_secret, client_factory) -> int:
    if getattr(args, "token_arg", None) is not None:
        print("hq relay enrol: never pass the token on the command line; omit it to be prompted, "
              "or use --token-file", file=out)
        return 2
    url = normalise_relay_url(args.url)
    if url is None:
        print("hq relay enrol: --url must be https://host[:port] (plain http only to a loopback host)", file=out)
        return 2
    try:
        existing = load_credentials()
    except Exception:
        existing = None
    if existing is not None:
        print(f"hq relay enrol: already enrolled as {existing.backend_id} at {existing.url}. "
              "Run `hermes hq relay leave` first.", file=out)
        return 1
    try:
        token = _read_token(args, read_secret)
    except (OSError, EOFError, KeyboardInterrupt) as exc:
        print(f"hq relay enrol: no token ({type(exc).__name__})", file=out)
        return 2
    try:
        backend_id, key = client_factory(url).enrol(token)
    except RelayError as exc:
        hint = " (token spent, expired or wrong)" if exc.status == 401 else ""
        print(f"hq relay enrol: refused ({exc.status} {exc.code}){hint}", file=out)
        _audit.audit("relay_enrol", outcome=str(exc.status), reason=exc.code, by=_CLI_ACTOR)
        return 1
    path = save_credentials(RelayCredentials(url, backend_id, key, int(time.time())))
    PushRegistry(store).requeue_all()
    store.set_meta("relay_status_backend", None)
    _audit.audit("relay_enrol", outcome="ok", by=_CLI_ACTOR)
    print(f"Enrolled with {url} as backend {backend_id}. Key saved to {path} (0600).\n"
          "Restart is not needed: the dashboard's sender picks it up within a few seconds.", file=out)
    return 0


def _relay_status(args, out: TextIO, store: Store, creds: Optional[RelayCredentials]) -> int:
    info = {
        "enrolled": creds is not None, **(creds.redacted() if creds else {}),
        "relay_status": store.get_meta("relay_status"), "last_ok": store.get_meta("relay_last_ok"),
        "credentials_file": str(credentials_path()),
    }
    if getattr(args, "json", False):
        print(json.dumps(info, indent=2), file=out)
        return 0
    if creds is None:
        print("Not enrolled with a push relay. `hermes hq relay enrol --url https://<relay>`.", file=out)
        return 0
    print(f"Relay {creds.url}  backend {creds.backend_id}  status {info['relay_status'] or '-'}", file=out)
    if info["relay_status"] == "unauthorized":
        print("The relay refused the key (401). Push is paused. Re-enrol (leave, then enrol with a fresh "
              "token) or rotate if the key is still valid.", file=out)
    return 0


# ---- push ------------------------------------------------------------------------------------

def _push(args, out: TextIO, store: Store) -> int:
    sub = getattr(args, "push_command", None)
    outbox = Outbox(store)
    if sub == "test":
        event_id = outbox.add("test", dedupe_key=f"test:{secrets.token_hex(8)}")
        _audit.audit("push_test", outcome="queued", by=_CLI_ACTOR)
        print(f"Queued test event {event_id}. Phones with push on should show a test notification "
              "within about 30 s. `hermes hq push status` shows the send.", file=out)
        return 0
    regs = PushRegistry(store).all()
    drops = PushRegistry(store).pending_drops()
    stats = outbox.latency_stats()
    info = {"latency": stats, "relay_drops_pending": drops, "registrations": [
        {"device_id": r.device_id, "platform": r.platform, "state": r.state, "channels": list(r.channels),
         "synced_at": r.synced_at, "last_error": r.last_error} for r in regs],
        "recent": [{"id": e.id, "kind": e.kind, "state": e.state, "p": e.delivered_priority,
                    "silenced": e.silenced, "created_at": e.created_at, "sent_at": e.sent_at,
                    "error": e.last_error} for e in outbox.recent(limit=10)]}
    if getattr(args, "json", False):
        print(json.dumps(info, indent=2), file=out)
        return 0
    print(f"Outbox (7 days): {stats['states'] or {}}; sent {stats['sent']}, "
          f"send latency p50 {stats['p50_s']} s, p95 {stats['p95_s']} s", file=out)
    print(f"Relay drops pending: {drops}"
          + ("  (the relay has not yet confirmed forgetting a token — after a revoke that token "
             "still belongs to a device we no longer authenticate)" if drops else ""), file=out)
    print(f"Registrations: {len(regs)}", file=out)
    for r in regs:
        print(f"  {r.device_id:16} {r.platform:5} {r.state:11} {','.join(r.channels)}", file=out)
    return 0


# ---- decisions ---------------------------------------------------------------------------------

def _decisions(args, out: TextIO, store: Store) -> int:
    rows = DecisionLog(store).list(profile=args.profile or None, item_kind=args.kind or None, limit=args.limit)
    if args.json:
        print(json.dumps([d.as_dict() for d in rows], indent=2), file=out)
        return 0
    if not rows:
        print("No decisions recorded.", file=out)
        return 0
    for d in rows:
        when = time.strftime("%Y-%m-%d %H:%M", time.gmtime(d.decided_at)) + "Z"
        print(f"{when} {d.id} {d.item_kind:11} {d.profile or '-':10} chose {d.chosen!r} "
              f"by {d.owner_label} ({d.device_id}) -> {d.delivery_result or 'pending'}", file=out)
    return 0


__all__ = ["handle", "setup"]
