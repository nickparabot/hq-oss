"""`hqc`: the broker's ops CLI and server entry point.

  hqc serve                                  run the broker (config from HQC_* env)
  hqc check                                  validate config, secret files and database, then exit
  hqc tenant-add <slug> --visa-org <org_id>  add a tenant; user_id = HMAC(org id) (SR-C4)
  hqc profile-token <slug> <profile>         first bearer for (tenant, profile); printed once
  hqc rotate <slug> <profile>                new bearer; the old one gets 401 at once
  hqc revoke <slug> <profile>                drop the bearer (offboarding, SR-C17)
  hqc pause <slug> | hqc resume <slug>       per-tenant pause: no calls at all (SR-C20, BR-38)
  hqc hold-all on|off|status                 broker-wide "hold everything" (SR-C20, BR-38)
  hqc tenants | hqc profiles <slug>          list (no secrets)

Runs on the broker host only, inside the container, as the broker user:
  docker exec <container> hqc <command>
Bearers are printed once to stdout (warning on stderr) and stored as SHA-256 only. Never paste one
into Kanban, Basecamp, chat or a PR: it goes straight into the tenant's profile .env (E4).
"""

from __future__ import annotations

import argparse
import logging
import os
import sys
from datetime import datetime, timezone

from . import __version__
from .config import Config, ConfigError
from .identity import MIN_USER_ID_KEY_BYTES, derive_user_id
from .secretfile import Secret, load_secret
from .store import Store, StoreError

log = logging.getLogger("hq_broker")

BEARER_WARNING = (
    "(shown once; stored only as a hash. Put it straight into the tenant profile's .env as "
    "HQ_CONNECT_TOKEN. Never paste it into Kanban, Basecamp, chat or a PR.)"
)


def _ts(epoch: int | None) -> str:
    if epoch is None:
        return "-"
    return datetime.fromtimestamp(epoch, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def load_secrets(config: Config) -> dict[str, Secret]:
    mins = {"user_id_key": MIN_USER_ID_KEY_BYTES}
    return {
        name: load_secret(name, path, min_len=mins.get(name, 8))
        for name, path in config.secret_paths.items()
    }


def cmd_serve(config: Config) -> int:
    from .server import serve  # uvicorn is only imported by the server process

    os.umask(0o077)
    secrets = load_secrets(config)  # fail closed before listening if any secret is wrong
    store = Store(config.db_path)
    try:
        return serve(config, store, secrets)
    finally:
        store.close()


def cmd_check(config: Config) -> int:
    secrets = load_secrets(config)
    store = Store(config.db_path)
    try:
        n = len(store.tenants())
        version = store.schema_version
    finally:
        store.close()
    names = ", ".join(f"{s.name} ({len(s)} bytes)" for s in secrets.values())
    print(f"ok: config, secret files [{names}], database schema v{version} ({n} tenants)")
    return 0


def cmd_ops(config: Config, args: argparse.Namespace) -> int:
    os.umask(0o077)
    store = Store(config.db_path)
    try:
        c = args.cmd
        if c == "tenant-add":
            key = load_secret("user_id_key", config.secret_paths["user_id_key"],
                              min_len=MIN_USER_ID_KEY_BYTES)
            user_id = derive_user_id(key.reveal(), args.visa_org)
            t = store.add_tenant(args.slug, args.visa_org, user_id)
            print(f"added {t.slug}  {t.tenant_id}  user_id {t.user_id}")
        elif c in ("profile-token", "rotate"):
            fn = store.issue_profile_token if c == "profile-token" else store.rotate
            bearer = fn(args.slug, args.profile)
            print(bearer)
            print(BEARER_WARNING, file=sys.stderr)
        elif c == "revoke":
            changed = store.revoke(args.slug, args.profile)
            print("revoked" if changed else "no live bearer for that profile")
            return 0 if changed else 1
        elif c in ("pause", "resume"):
            changed = store.set_paused(args.slug, c == "pause")
            state = "paused" if c == "pause" else "active"
            print(f"{args.slug}: {state}" + ("" if changed else " (unchanged)"))
        elif c == "hold-all":
            if args.state != "status":
                store.set_hold_all(args.state == "on")
            print(f"hold-all: {'on' if store.hold_all() else 'off'}")
        elif c == "tenants":
            for t in store.tenants():
                print(f"{t.slug}  {t.tenant_id}  {t.status}  user_id {t.user_id}  "
                      f"created {_ts(t.created_at)}")
        elif c == "profiles":
            for p in store.profiles(args.slug):
                bearer = f"bearer issued {_ts(p.bearer_issued_at)}" if p.has_bearer else "no bearer"
                print(f"{p.name}  {p.profile_id}  {p.status}  {bearer}")
    finally:
        store.close()
    return 0


def parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="hqc", description="HQ Connect broker")
    ap.add_argument("--version", action="version", version=__version__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve", help="run the broker (config from HQC_* env)")
    sub.add_parser("check", help="validate config, secret files and database, then exit")
    ta = sub.add_parser("tenant-add", help="add a tenant (user_id = HMAC of the Visa org id)")
    ta.add_argument("slug")
    ta.add_argument("--visa-org", required=True, metavar="ORG_ID")
    for name, text in (
        ("profile-token", "first bearer for (tenant, profile)"),
        ("rotate", "new bearer for (tenant, profile); the old one stops working"),
        ("revoke", "drop the bearer for (tenant, profile)"),
    ):
        p = sub.add_parser(name, help=text)
        p.add_argument("slug")
        p.add_argument("profile")
    for name, text in (("pause", "pause a tenant (no calls)"), ("resume", "un-pause a tenant")):
        sub.add_parser(name, help=text).add_argument("slug")
    ha = sub.add_parser("hold-all", help="broker-wide hold-everything switch")
    ha.add_argument("state", choices=("on", "off", "status"))
    sub.add_parser("tenants", help="list tenants")
    sub.add_parser("profiles", help="list a tenant's profiles").add_argument("slug")
    return ap


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s", stream=sys.stderr)
    args = parser().parse_args(argv)
    if os.geteuid() == 0:
        # R-BROKER-1 condition 2. Also keeps `docker exec -u 0 ... hqc` from leaving root-owned
        # database files the broker can no longer write.
        print("hqc: refusing to run as root", file=sys.stderr)
        return 2
    try:
        config = Config.from_env()
        if args.cmd == "serve":
            return cmd_serve(config)
        if args.cmd == "check":
            return cmd_check(config)
        return cmd_ops(config, args)
    except (ConfigError, StoreError, ValueError) as exc:
        print(f"hqc: {exc}", file=sys.stderr)
        return 2
