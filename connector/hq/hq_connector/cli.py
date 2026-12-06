"""``hermes hq ...``: pair, list, confirm, rename and revoke devices; run the self-check.

    hermes hq pair [--label NAME] [--profile P | --app-profile P] [--ttl S] [--no-wait] [--no-qr]
    hermes hq devices [--all] [--json]
    hermes hq devices revoke <device_id>
    hermes hq devices confirm <device_id> [--deny]
    hermes hq devices rename <device_id> <label>
    hermes hq doctor [--json] [--byo] [--edge-file PATH] [--dashboard-port N]
    hermes hq doctor --edge https://HOST [--connect-to IP] [--json]   (BYO-15, edge_probe.py; byo.py)
    hermes hq setup --host HOST [--dashboard-url URL] [--profiles all|a,b] [--apply]   (BYO, cli_setup.py)
    hermes hq relay {enrol,status,rotate,leave}   (C2, cli_push.py)
    hermes hq push {status,test}
    hermes hq decisions [--profile P] [--kind K]
    hermes hq ask {merge,deploy,status,wait,done,declined,withdraw,list}   (C3, cli_asks.py)
    hermes hq integrations [--json]
    hermes hq brief {publish,list}                                       (A8, cli_briefs.py)
    hermes hq metrics [--json] [--days N]                                 (A8, cli_metrics.py)
    hermes hq question {list,show,metrics,reconcile}                      (1a, cli_questions.py)
    hermes hq metering {rollup,report,show,budget,top-up}                 (P2, cli_usage.py)
    hermes hq orgs {sync,list,attribute}                                 (P0, cli_orgs.py)
    hermes hq usage [--days N]                                           (P0, cli_orgs.py)
    hermes hq offer {raise,status,list,withdraw,metrics}                  (offers, cli_offers.py)
    hermes hq projects purge --yes [--owner OWNER]                        (D9, spec Part C)

``--profile`` is Hermes' global flag: it is consumed before this command runs and switches
HERMES_HOME to that profile, so the connector reads the profile back from HERMES_HOME (the device
table always lives in the root ``<HERMES_HOME>/hq/``). ``--app-profile`` sets the app's default
profile without switching homes.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Callable, Optional, TextIO

from . import audit as _audit
from .config import config_findings, has_errors, load_settings
from .constants import PAIRING_TTL_S
from .jws import short_fingerprint
from .names import is_valid_name
from .pairing import pairing_uri, render_qr_terminal
from .sockets import on_revoked
from .store import RedeemError, Store, hermes_root

_PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_CLI_ACTOR = "cli"


def setup_parser(parser: argparse.ArgumentParser) -> None:
    sub = parser.add_subparsers(dest="hq_command", metavar="{pair,devices,doctor,setup,relay,push,decisions,ask,integrations,brief,metrics,projects,question,metering,orgs,usage,offer}")

    pair = sub.add_parser("pair", help="Pair a phone: print a one-time QR code and manual code (5 min, single use)")
    pair.add_argument("--label", default="", help="Device label shown in `hermes hq devices`")
    pair.add_argument("--app-profile", dest="app_profile", default=None,
                      help="Default profile for the app (alternative to Hermes' global --profile)")
    pair.add_argument("--ttl", type=int, default=PAIRING_TTL_S, help="Seconds the code stays valid (30-300)")
    pair.add_argument("--no-wait", action="store_true",
                      help="Print the code and exit; confirm later with `hermes hq devices confirm`")
    pair.add_argument("--no-qr", action="store_true", help="Print the manual code only")
    pair.add_argument("--timeout", type=float, default=None, help=argparse.SUPPRESS)  # tests

    devices = sub.add_parser("devices", help="List paired devices; revoke, confirm or rename one")
    devices.add_argument("--all", action="store_true", help="Include revoked devices")
    devices.add_argument("--json", action="store_true")
    dsub = devices.add_subparsers(dest="devices_command", metavar="{revoke,confirm,rename}")
    revoke = dsub.add_parser("revoke", help="Revoke a device (tokens refused, chat sockets closed; restart the dashboard to drop audio/kanban streams)")
    revoke.add_argument("device_id")
    revoke.add_argument("--force", action="store_true",
                        help="Also remove a business's LAST owner phone (AC-104: the owner then needs "
                             "a 72 h recovery from their Visa account)")
    confirm = dsub.add_parser("confirm", help="Confirm (or --deny) a pending device")
    confirm.add_argument("device_id")
    confirm.add_argument("--deny", action="store_true")
    rename = dsub.add_parser("rename", help="Rename a device")
    rename.add_argument("device_id")
    rename.add_argument("label")

    doctor = sub.add_parser(
        "doctor", help="Run the connector self-check (--edge https://<host>: probe the HQ edge)",
        description="Run the connector self-check. On a self-hosted backend (hq.deployment: selfhosted) or "
                    "with --byo it adds the BYO host checks. --edge probes the HQ hostname from wherever "
                    "you run it (read-only, fake credentials) and records the result for `hermes hq pair`.")
    doctor.add_argument("--json", action="store_true")
    doctor.add_argument("--edge", default=None, metavar="https://HOST",
                        help="Probe this HQ edge (36 read-only rows, no credentials) instead of the local checks")
    doctor.add_argument("--connect-to", dest="connect_to", action="append", default=None, metavar="IP",
                        help="With --edge: probe this address instead of DNS (repeatable)")
    doctor.add_argument("--dashboard-port", dest="dashboard_port", type=int, default=9119,
                        help="The dashboard's port (default 9119), for the bind check and E-34")
    doctor.add_argument("--edge-file", dest="edge_file", default=None, metavar="PATH",
                        help="Compare an installed 00-hq-allowlist.caddy with the kit's (BYO-13)")
    doctor.add_argument("--byo", action="store_true", help="Run the BYO host checks on any deployment")

    from .cli_setup import setup as _setup_setup
    _setup_setup(sub)

    from .cli_push import setup as _setup_push
    _setup_push(sub)
    from .cli_asks import setup as _setup_asks
    _setup_asks(sub)
    from .cli_briefs import setup as _setup_briefs
    _setup_briefs(sub)
    from .cli_metrics import setup as _setup_metrics
    _setup_metrics(sub)

    from .cli_usage import setup as _setup_metering  # P2 metering
    _setup_metering(sub)
    from .cli_questions import setup as _setup_questions
    _setup_questions(sub)
    from .cli_orgs import setup as _setup_orgs
    _setup_orgs(sub)
    from .cli_offers import setup as _setup_offers
    _setup_offers(sub)

    # D9 (spec Part C, C.7 and Kuda 6a): the only projects operator command. No seeding.
    projects = sub.add_parser("projects", help="HQ Projects: purge every project and membership (chats untouched)")
    psub = projects.add_subparsers(dest="projects_command", metavar="{purge}")
    purge = psub.add_parser("purge", help="Delete every HQ project, membership and retry reference on this backend")
    purge.add_argument("--yes", action="store_true", help="Required: confirm the purge")
    purge.add_argument("--owner", default=None, help=argparse.SUPPRESS)  # one owner only (D11 pilot hosts)


def handle(args: argparse.Namespace, *, out: TextIO = sys.stdout, inp: Callable[[str], str] = input,
           store: Optional[Store] = None, sleep: Callable[[float], None] = time.sleep, **push_kw) -> int:
    store = store or Store()
    cmd = getattr(args, "hq_command", None)
    if cmd == "pair":
        return _pair(args, out, inp, store, sleep)
    if cmd == "devices":
        return _devices(args, out, store)
    if cmd == "doctor":
        return _doctor(args, out)
    if cmd == "setup":
        from .cli_setup import handle as _handle_setup
        return _handle_setup(args, out)
    if cmd in ("relay", "push", "decisions"):
        from .cli_push import handle as _handle_push
        return _handle_push(cmd, args, out, store, **push_kw)
    if cmd in ("ask", "integrations"):
        from .cli_asks import handle as _handle_asks
        return _handle_asks(cmd, args, out, store)
    if cmd == "brief":
        from .cli_briefs import handle as _handle_briefs
        return _handle_briefs(args, out, store, **({"stdin": push_kw["stdin"]} if "stdin" in push_kw else {}))
    if cmd == "metrics":
        from .cli_metrics import handle as _handle_metrics
        return _handle_metrics(args, out, store)
    if cmd == "metering":
        from .cli_usage import handle as _handle_metering
        return _handle_metering(args, out, store)
    if cmd == "question":
        from .cli_questions import handle as _handle_questions
        return _handle_questions(args, out, store)
    if cmd in ("orgs", "usage"):
        from .cli_orgs import handle as _handle_orgs
        return _handle_orgs(args, out, store)
    if cmd == "offer":
        from .cli_offers import handle as _handle_offers
        return _handle_offers(args, out, store)
    if cmd == "projects":
        return _projects(args, out, store)
    print("usage: hermes hq {pair,devices,doctor,relay,push,decisions,ask,integrations,brief,"
          "metrics,projects,question,orgs,usage,offer} ...",
          file=out)
    return 2


# ---- projects (D9) ---------------------------------------------------------------------------

def _projects(args, out: TextIO, store: Store) -> int:
    from .projects import Projects
    if getattr(args, "projects_command", None) != "purge":
        print("usage: hermes hq projects purge --yes", file=out)
        return 2
    projects = Projects(store)
    if not args.yes:
        n = projects.counts()
        print(f"This deletes {n['projects']} project(s) and {n['members']} membership(s). Chats are not touched."
              " Re-run with --yes.", file=out)
        return 2
    removed = projects.purge(args.owner)
    _audit.audit("projects_purge", by=_CLI_ACTOR, count=removed["projects"], outcome="ok")
    print(f"purged {removed['projects']} project(s), {removed['project_members']} membership(s),"
          f" {removed['project_client_refs']} retry reference(s). Chats are untouched.", file=out)
    return 0


# ---- doctor ----------------------------------------------------------------------------------

def _doctor(args, out: TextIO) -> int:
    if getattr(args, "edge", None):
        return _doctor_edge(args, out)
    from .questions import rollout_status
    settings = load_settings()
    findings = config_findings(settings)
    rollout = rollout_status()
    # BYO host checks: automatic under selfhosted, opt-in elsewhere, so the output for existing
    # callers (dogfood, managed, no flags) is unchanged.
    byo_on = settings.selfhosted or getattr(args, "byo", False) or bool(getattr(args, "edge_file", None))
    byo: list = []
    if byo_on:
        from .byo import edge_file_findings, edge_gate, should_findings, startup_findings
        if not settings.selfhosted:
            byo += startup_findings()  # selfhosted already has them in config_findings
        byo += should_findings(dashboard_port=getattr(args, "dashboard_port", 9119))
        if getattr(args, "edge_file", None):
            byo += edge_file_findings(args.edge_file)
        if settings.selfhosted and settings.public_origin:
            refusal, warns = edge_gate(settings.public_origin)
            from .config import Finding
            if refusal:
                byo.append(Finding("warn", "pairing_locked", f"pairing is locked: {refusal}"))
            byo += [Finding("warn", code, w) for code, w in warns]
    failed = has_errors(findings) or has_errors(byo)
    if getattr(args, "json", False):
        doc = {"ok": not failed, "public_origin": settings.public_origin,
               "deployment": settings.deployment, "data_dir": str(hermes_root() / "hq"),
               "findings": [f.as_dict() for f in findings]}
        if byo_on:
            doc["byo_findings"] = [f.as_dict() for f in byo]
        doc["blocking_questions"] = rollout
        print(json.dumps(doc, indent=2), file=out)
    else:
        print(f"hq-connector self-check ({hermes_root() / 'hq'})", file=out)
        print(f"  public_origin: {settings.public_origin or '-'}   deployment: {settings.deployment}", file=out)
        for f in findings:
            print(f"  {f.level.upper():5} {f.code}: {f.message}", file=out)
        if byo_on:
            print("  BYO host checks (security baseline BYO-n):", file=out)
            for f in byo:
                print(f"  {f.level.upper():5} {f.code}: {f.message}", file=out)
            if settings.selfhosted and settings.public_origin:
                print(f"  Next: `hermes hq doctor --edge {settings.public_origin}` (on this host, and once from "
                      "outside)", file=out)
        print(f"  blocking questions (1a): {rollout['count']} worker profiles, plugin enabled in "
              + (f"all {rollout['count']}." if rollout["all_plugin_enabled"]
                 else f"{sum(1 for r in rollout['profiles'] if r['plugin_enabled'])}/{rollout['count']}."),
              file=out)
        for row in rollout["profiles"]:
            if row["problems"]:
                print(f"    {row['profile']}: " + "; ".join(row["problems"]), file=out)
        if rollout["feature_enabled_in"]:
            print("    feature on in: " + ", ".join(rollout["feature_enabled_in"]), file=out)
        print("  OK: the connector can be enabled." if not failed
              else "  REFUSING: fix the errors above; the hq-device provider stays disabled.", file=out)
    return 1 if failed else 0


def _doctor_edge(args, out: TextIO) -> int:
    """``doctor --edge``: probe (BYO-15), compare with hq.public_origin (BYO-4), record (BYO-14)."""
    from .edge_probe import format_report, parse_edge_origin, run_probe
    try:
        origin, _host, _port = parse_edge_origin(args.edge)
    except ValueError as exc:
        print(f"hq doctor: {exc}", file=out)
        return 2
    settings = load_settings()
    configured = settings.public_origin
    rep = run_probe(args.edge, connect_to=getattr(args, "connect_to", None),
                    dashboard_port=getattr(args, "dashboard_port", 9119))
    match = bool(configured) and configured == origin
    record = None
    if configured:
        from .byo import write_record
        record = write_record(rep, origin_matches=match)
    ok = rep.passed and (match or not configured)
    if getattr(args, "json", False):
        doc = rep.as_dict()
        doc.update({"public_origin_matches": match if configured else None, "ok": ok,
                    "record": str(record) if record else None})
        print(json.dumps(doc, indent=2), file=out)
        return 0 if ok else 1
    for line in format_report(rep):
        print(line, file=out)
    if configured and not match:
        print(f"  FAIL  BYO-4 the edge you probed ({origin}) is not this backend's hq.public_origin ({configured}). "
              "Phone tokens are bound to hq.public_origin, so probe that hostname, or fix hq.public_origin with "
              "`hermes hq setup --host <hostname> --apply`.", file=out)
    elif not configured:
        print("  WARN  BYO-S11 this Hermes has no hq.public_origin, so nothing was compared or recorded. Run it on "
              "the HQ host too: that run is what unlocks `hermes hq pair`.", file=out)
    if record:
        state = "pairing unlocked" if ok else "pairing stays locked"
        if settings.selfhosted:
            print(f"  recorded: {record} ({state}, valid 7 days)", file=out)
        else:
            print(f"  recorded: {record}", file=out)
        from .byo import probe_mode_warning
        mode_warn = probe_mode_warning(rep.probe_mode, origin)
        if ok and mode_warn:
            print(f"  WARN  {mode_warn[:1].upper()}{mode_warn[1:]}", file=out)
    return 0 if ok else 1


# ---- pair ------------------------------------------------------------------------------------

def _profile_for(args) -> tuple[str, Optional[str]]:
    explicit = (getattr(args, "app_profile", None) or "").strip().casefold()
    if not explicit:
        home = os.environ.get("HERMES_HOME", "").strip()
        if home and Path(home).parent.name == "profiles":
            explicit = Path(home).name
    if not explicit or explicit == "default":
        return "", None
    if not _PROFILE_RE.match(explicit):
        return "", f"invalid profile name: {explicit!r}"
    if not (hermes_root() / "profiles" / explicit).is_dir():
        return "", f"unknown profile: {explicit!r}"
    return explicit, None


def _pair(args, out: TextIO, inp, store: Store, sleep) -> int:
    settings = load_settings()
    findings = config_findings(settings)
    if has_errors(findings):
        print("hq pair: refusing; the self-check failed:", file=out)
        for f in findings:
            if f.level == "error":
                print(f"  {f.code}: {f.message}", file=out)
        return 1
    profile, err = _profile_for(args)
    if err:
        print(f"hq pair: {err}", file=out)
        return 2
    if settings.selfhosted:
        from .byo import edge_gate, terminal_refusal
        refusal = terminal_refusal("pair")  # BYO-12
        if refusal is None:
            refusal, warns = edge_gate(settings.public_origin)  # BYO-14
            for _code, w in warns:
                print(f"hq pair: warning: {w}", file=out)
        if refusal:
            print(f"hq pair: refusing; {refusal}", file=out)
            return 1
    label = (args.label or "").strip()
    if label and not is_valid_name(label):
        print("hq pair: --label must be 1-64 printable characters (no control, bidi or zero-width "
              "characters, NFC)", file=out)
        return 2
    try:
        new = store.create_pairing(label=label, profile=profile, created_by=_CLI_ACTOR, ttl_s=args.ttl,
                                   require_confirm=settings.require_confirmation)
    except ValueError as exc:
        print(f"hq pair: {exc}", file=out)
        return 2
    _audit.audit("pairing_created", pairing_id=new.pairing.id, label=label or None, profile=profile or None,
                 by=_CLI_ACTOR)
    uri = pairing_uri(settings.public_origin, new)
    print(f"Pair a phone with {settings.public_origin}" + (f" (profile {profile})" if profile else ""), file=out)
    if not args.no_qr:
        print(render_qr_terminal(uri), file=out)
    print(f"Or enter manually: backend {settings.public_origin}  code {new.manual_code}", file=out)
    print(f"Single use, expires in {new.pairing.expires_at - new.pairing.created_at} s. "
          "Anyone who scans it first can pair; do not share or screenshot it.", file=out)
    out.flush()
    if args.no_wait:
        if new.pairing.require_confirm:
            print("After the phone pairs, confirm it with `hermes hq devices confirm <id>`.", file=out)
        return 0
    return _wait_and_confirm(new.pairing.id, out, inp, store, sleep, args.timeout)


def _root_note() -> str:
    """BYO-S4 on the pair prompt (baseline 5.7): say it when the phone would be root-equivalent."""
    try:
        if not load_settings().selfhosted:
            return ""
        from .byo import privileged_user
        return " On this box, that includes root." if privileged_user() else ""
    except Exception:
        return ""


def _wait_and_confirm(pairing_id: str, out: TextIO, inp, store: Store, sleep, timeout) -> int:
    deadline = time.monotonic() + timeout if timeout is not None else None
    try:
        while True:
            pairing = store.get_pairing(pairing_id)
            if pairing is None:
                print("hq pair: pairing vanished", file=out)
                return 1
            if pairing.state == "redeemed":
                break
            if pairing.state != "open" or not pairing.is_open():
                store.cancel_pairing(pairing_id)
                print(f"hq pair: pairing {pairing.state if pairing.state != 'open' else 'expired'}; "
                      "nothing was paired.", file=out)
                return 1
            if deadline is not None and time.monotonic() > deadline:
                store.cancel_pairing(pairing_id)
                print("hq pair: timed out; pairing cancelled.", file=out)
                return 1
            sleep(1.0)
    except KeyboardInterrupt:
        store.cancel_pairing(pairing_id)
        print("\nhq pair: cancelled.", file=out)
        return 130
    device = store.get_device(pairing.device_id)
    if device is None:
        print("hq pair: redeemed device not found", file=out)
        return 1
    print(f"Phone redeemed the code: '{device.label}' (reports itself as '{device.reported_name}'), "
          f"key {short_fingerprint(device.key.thumbprint)}", file=out)
    if device.status == "active":
        print(f"Paired: {device.id}", file=out)
        return 0
    try:
        answer = inp(f"Pair '{device.label}'? This device will be able to do anything you can do here."
                     f"{_root_note()} [y/N] ")
    except (EOFError, KeyboardInterrupt):
        answer = ""
    approve = answer.strip().lower() in ("y", "yes")
    device = store.confirm_device(device.id, approve=approve, by=_CLI_ACTOR)
    _audit.audit("device_confirm", device_id=device.id, label=device.label, status=device.status, by=_CLI_ACTOR)
    if device.status == "active":
        print(f"Paired: {device.id}", file=out)
        return 0
    on_revoked(device.id)
    print("Not paired (denied or confirmation window expired); the device was revoked.", file=out)
    return 1


# ---- devices ---------------------------------------------------------------------------------

def _devices(args, out: TextIO, store: Store) -> int:
    sub = getattr(args, "devices_command", None)
    if sub == "revoke":
        try:
            device = store.revoke_device(args.device_id, by=_CLI_ACTOR, allow_last_owner=args.force)
        except RedeemError as exc:
            if exc.code != "last_owner_device":
                raise
            # AC-104: this is the one phone that can approve the business's next phones.
            print(f"hq devices: {args.device_id} is the last owner phone of its business, and removing it "
                  "leaves nobody who can approve a new phone. The owner recovers from their Visa account "
                  "(fresh MFA + owner role) in 72 h. Re-run with --force to remove it anyway.", file=out)
            return 1
        if device is None:
            print(f"hq devices: unknown device {args.device_id}", file=out)
            return 1
        effects = on_revoked(device.id)
        _audit.audit("device_revoke", device_id=device.id, label=device.label, by=_CLI_ACTOR,
                     count=effects["sockets_closed"])
        print(f"Revoked {device.id} ('{device.label}'). Its tokens are refused now (REST gets 401), and the "
              "dashboard closes its chat (/api/ws) sockets within about a second.\n"
              "Its audio and kanban-events streams are NOT closed: restart the dashboard to drop them "
              "(required if the device is lost or compromised).", file=out)
        return 0
    if sub == "confirm":
        pending = store.get_device(args.device_id)
        lapsed = (pending is not None and pending.status == "pending"
                  and pending.confirm_deadline() <= int(time.time()))
        settings = load_settings()
        auto_adopt = settings.visa.auto_adopts_first_owner
        if pending is not None and pending.via_visa and pending.status == "pending" and not args.deny:
            # Break-glass only (SR-43 / PO-7): a human at a terminal, never a step in the Visa funnel.
            # The self-serve path asks the owner in the app; nothing here dials a phone. PO-3: no
            # string here may promise a call or a voice note. And where first-owner auto-adopt is on
            # for this tenant, a first-owner phone is refused outright (AC-SR-5): it activates
            # itself, so a CLI confirmation would be a bypass of the org-MFA anchor.
            print(f"Visa {pending.role} phone '{pending.label}' ({pending.visa_email or 'no verified email'}); "
                  f"code {short_fingerprint(pending.key.thumbprint)}. Break-glass confirmation at this "
                  "terminal; confirm only if this phone's owner asked you to, and the code on their "
                  "screen matches.", file=out)
            if auto_adopt and pending.approver == "ops":
                print("hq devices: refusing; this phone activates itself from Muchiround Visa. If it did "
                      "not, the org's MFA attestation is missing (hq.visa.first_owner_mfa_attested_at).",
                      file=out)
                return 1
        if not args.deny and settings.selfhosted:
            # BYO-12: approving a phone is a human act at a real terminal. --deny stays open to
            # scripts and agents: it can only take access away.
            from .byo import terminal_refusal
            refusal = terminal_refusal("devices confirm")
            if refusal:
                print(f"hq devices: refusing; {refusal}", file=out)
                return 1
        try:
            device = store.confirm_device(args.device_id, approve=not args.deny, by=_CLI_ACTOR,
                                          auto_adopt_enabled=auto_adopt)
        except KeyError:
            print(f"hq devices: unknown device {args.device_id}", file=out)
            return 1
        except ValueError as exc:
            print(f"hq devices: {exc}", file=out)
            return 1
        _audit.audit("device_confirm", device_id=device.id, label=device.label, status=device.status, by=_CLI_ACTOR)
        if device.status == "revoked":
            on_revoked(device.id)
        if lapsed:
            # AC-FO-11: a lapsed window is a named outcome, not a silent deny.
            print(f"{device.id}: the request expired; the device was closed", file=out)
            return 1
        print(f"{device.id}: {device.status}", file=out)
        return 0 if device.status == "active" or args.deny else 1
    if sub == "rename":
        label = args.label.strip()
        if not is_valid_name(label):
            print("hq devices: label must be 1-64 printable characters (no control, bidi or zero-width "
                  "characters, NFC)", file=out)
            return 2
        device = store.rename_device(args.device_id, label)
        if device is None:
            print(f"hq devices: unknown device {args.device_id}", file=out)
            return 1
        _audit.audit("device_rename", device_id=device.id, label=device.label, by=_CLI_ACTOR)
        print(f"{device.id}: renamed to '{device.label}'", file=out)
        return 0
    # AC-104: a recovery whose 72 h are up becomes the owner phone here too, so what this lists
    # is what the connector will accept, even if the phone never came back.
    for activated in store.activate_due_recovery():
        _audit.audit("owner_recovery_completed", device_id=activated.id, label=activated.label,
                     org=activated.visa_org, until=activated.confirm_deadline(), by=_CLI_ACTOR)
    devices = store.list_devices(include_revoked=args.all)
    if args.json:
        print(json.dumps([d.public_dict() for d in devices], indent=2), file=out)
        return 0
    if not devices:
        print("No paired devices.", file=out)
        return 0
    print(f"{'ID':16} {'STATUS':8} {'LABEL':24} {'KEY':20} {'LAST SEEN':18} {'ROLE':32} APPROVED BY", file=out)
    now_s = int(time.time())
    for d in devices:
        seen = time.strftime("%Y-%m-%d %H:%M", time.gmtime(d.last_seen)) + "Z" if d.last_seen else "-"
        role = f"visa:{d.role}" if d.via_visa else "cli"
        status = d.status
        if d.status == "pending" and d.via_visa:
            if d.approver == "recovery":
                role += f" (recovery, owner at {time.strftime('%Y-%m-%d %H:%M', time.gmtime(d.confirm_deadline()))}Z)"
            elif d.confirm_deadline() <= now_s:
                # AC-FO-11: a lapsed request reads as expired, never as pending.
                status = "expired (window closed)"
            elif d.approver == "ops":
                role += " (waits for ops)"
            else:
                role += " (waits for an owner phone)"
        if d.link_pending:  # SR-43 link step: an identity waiting to land on a paired phone
            role += f" (link to visa:{d.link_role} waits for an owner phone)"
        # C-d: approved_by is how an auditor tells an auto-adopted first owner phone
        # ('visa:first-owner') from a CLI-confirmed one ('cli') or an owner-approved one (a device id).
        print(f"{d.id:16} {status:8} {d.label[:24]:24} {short_fingerprint(d.key.thumbprint):20} {seen:18} "
              f"{role:32} {d.approved_by or '-'}", file=out)
    return 0
