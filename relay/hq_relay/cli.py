"""`hq-relay` command line: serve, check, and the operator-only admin commands.

Admin commands run on the relay host only, as the relay user, against the relay database. Secrets
they create (enrolment tokens) are printed once to stdout and never stored in clear.
"""

from __future__ import annotations

import argparse
import logging
import os
import re
import secrets
import signal
import sys
import threading
import time
from datetime import datetime, timezone

from . import __version__
from .api import RelayApp
from .config import Config, ConfigError
from .credentials import load_service_account
from .providers import ApnsProvider, FcmProvider, ProviderUnavailable, push_data
from .server import RelayServer
from .store import Store

log = logging.getLogger("hq_relay")


def _duration(text: str) -> int:
    m = re.fullmatch(r"(\d+)([smhd])", text.strip())
    if not m:
        raise argparse.ArgumentTypeError("use e.g. 30m, 24h, 7d")
    return int(m.group(1)) * {"s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]


def _ts(epoch: int) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def build_providers(config: Config) -> dict:
    if not config.fcm_credentials:
        raise ConfigError("HQ_RELAY_FCM_CREDENTIALS is not set")
    account = load_service_account(config.fcm_credentials)
    return {
        "fcm": FcmProvider(account, endpoint=config.fcm_endpoint),
        "apns": ApnsProvider(),
    }


def cmd_serve(config: Config) -> int:
    os.umask(0o077)
    providers = build_providers(config)
    store = Store(config.db_path)
    app = RelayApp(store, providers, config.limits)
    server = RelayServer((config.host, config.port), app, trust_proxy=config.trust_proxy)

    def _stop(*_: object) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    log.info("hq-relay %s listening on %s:%d", __version__, config.host, server.server_address[1])
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        store.close()
    return 0


def cmd_check(config: Config) -> int:
    providers = build_providers(config)
    store = Store(config.db_path)
    n = len(store.list_backends())
    store.close()
    fcm = providers["fcm"]
    print(f"ok: config, FCM credentials (file permissions and shape), database ({n} backends)")
    print(f"fcm endpoint: {fcm.url.split('/v1/')[0]}")
    return 0


def cmd_admin(config: Config, args: argparse.Namespace) -> int:
    os.umask(0o077)
    store = Store(config.db_path)
    try:
        if args.what == "enrol-token":
            if args.action == "create":
                token = store.create_enrol_token(uses=args.uses, ttl=args.ttl)
                print(token)
                print(
                    f"(shown once; {args.uses} use(s), expires {_ts(int(time.time()) + args.ttl)}. "
                    "Hand it to the backend operator out of band. Never paste it into Kanban, "
                    "Basecamp, chat or a PR.)",
                    file=sys.stderr,
                )
            elif args.action == "list":
                now = int(time.time())
                for t in store.list_enrol_tokens():
                    state = "expired" if t.expires_at <= now else f"{t.uses_left} use(s) left"
                    print(f"{t.id}  created {_ts(t.created_at)}  expires {_ts(t.expires_at)}  {state}")
            elif args.action == "revoke":
                n = store.revoke_enrol_token(args.id)
                print(f"revoked {n}")
                return 0 if n else 1
        elif args.what == "backends":
            if args.action == "list":
                for backend_id, created, devices in store.list_backends():
                    print(f"{backend_id}  created {_ts(created)}  devices {devices}")
            elif args.action == "delete":
                ok = store.delete_backend(args.backend_id)
                print("deleted" if ok else "no such backend")
                return 0 if ok else 1
        elif args.what == "test-push":
            return _test_push(config, store, args.backend_id, args.priority)
    finally:
        store.close()
    return 0


def _test_push(config: Config, store: Store, backend_id: str, priority: int) -> int:
    """Send one content-free push with a random event id to a backend's devices (R1 done-check).

    The app will fetch /events/<e> from its backend, get "gone", and show the generic fallback.
    """
    providers = build_providers(config)
    devices = store.devices(backend_id)
    if not devices:
        print("no devices registered for that backend")
        return 1
    data = push_data(backend_id, "t" + secrets.token_urlsafe(16), priority)
    results: dict[str, int] = {}
    for token, platform in devices:
        provider = providers.get(platform)
        if provider is None or not provider.available:
            results["unavailable"] = results.get("unavailable", 0) + 1
            continue
        try:
            outcome = provider.send(token, data, priority == 1).value
        except ProviderUnavailable:
            print("FCM access token could not be obtained (check credentials and the IAM role)")
            return 1
        results[outcome] = results.get(outcome, 0) + 1
    print("results: " + ", ".join(f"{k}={v}" for k, v in sorted(results.items())))
    return 0 if results.get("ok") else 1


def parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="hq-relay", description="HQ push relay")
    ap.add_argument("--version", action="version", version=__version__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve", help="run the relay (config from HQ_RELAY_* env)")
    sub.add_parser("check", help="validate config, credentials and database, then exit")
    admin = sub.add_parser("admin", help="operator commands (relay host only)")
    asub = admin.add_subparsers(dest="what", required=True)
    et = asub.add_parser("enrol-token", help="enrolment tokens for new backends")
    etsub = et.add_subparsers(dest="action", required=True)
    c = etsub.add_parser("create")
    c.add_argument("--uses", type=int, default=1)
    c.add_argument("--ttl", type=_duration, default=24 * 3600)
    etsub.add_parser("list")
    r = etsub.add_parser("revoke")
    r.add_argument("id")
    be = asub.add_parser("backends")
    besub = be.add_subparsers(dest="action", required=True)
    besub.add_parser("list")
    d = besub.add_parser("delete")
    d.add_argument("backend_id")
    tp = asub.add_parser("test-push", help="one content-free push to a backend's devices")
    tp.add_argument("backend_id")
    tp.add_argument("--priority", type=int, choices=(0, 1), default=0)
    return ap


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s", stream=sys.stderr)
    args = parser().parse_args(argv)
    if os.geteuid() == 0:
        # R-RELAY-1 condition 2: the relay never runs as root (container uid 10001, or the
        # systemd User=). Also keeps `docker exec -u 0 ... admin` from leaving root-owned files.
        print("hq-relay: refusing to run as root", file=sys.stderr)
        return 2
    try:
        config = Config.from_env()
        if args.cmd == "serve":
            return cmd_serve(config)
        if args.cmd == "check":
            return cmd_check(config)
        return cmd_admin(config, args)
    except (ConfigError, ValueError) as exc:
        print(f"hq-relay: {exc}", file=sys.stderr)
        return 2
