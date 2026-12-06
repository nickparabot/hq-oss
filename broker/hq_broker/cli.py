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
  hqc catalog [<toolkit>]                    the classification table at the pinned versions
  hqc allow <slug> <profile> <toolkit> [--tool SLUG ...]
                                             add exposed tools to a profile's allow-list
                                             (default: every exposed tool of the toolkit)
  hqc disallow <slug> <profile> <toolkit> [--tool SLUG ...]
  hqc allowed <slug> <profile>               a profile's allow-list (what its MCP list shows)

Connect flow (E3):
  hqc app-set <toolkit> --auth-config ac_... --kind managed|custom
                                             which Composio auth config connects a toolkit
  hqc apps                                   list the connectable apps
  hqc app-allow|app-deny <slug> <profile> <toolkit>
                                             a profile may (not) use a toolkit (R5)
  hqc connect-link <slug> <toolkit>          one-time start URL for an owner (M1, AC-51); the
                                             person who opens it must pass the Visa owner check
  hqc connections <slug>                     list connections (broker ids only)
  hqc disconnect <slug> <connection_id>      pause, revoke, delete (BR-31)
  hqc devices <slug> | hqc device-revoke <slug> <device_key_id>
  hqc visa-jwks < jwks.json                  install Visa's public key set (from
                                             https://visa.ourco.example/oidc/jwks)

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
from .catalog import CatalogError, load_catalog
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
    catalog = load_catalog()
    store = Store(config.db_path)
    try:
        n = len(store.tenants())
        version = store.schema_version
    finally:
        store.close()
    names = ", ".join(f"{s.name} ({len(s)} bytes)" for s in secrets.values())
    pins = ", ".join(f"{k}@{v}" for k, v in sorted(catalog.pins.items()))
    print(f"ok: config, secret files [{names}], database schema v{version} ({n} tenants), "
          f"catalogue {pins} ({len(catalog.exposed())} exposed tools)")
    return 0


def composio_client(config: Config):
    """The real Composio client, built only for commands that call Composio. Tests replace it."""
    from .composio_http import HttpComposio

    key = load_secret("composio_api_key", config.secret_paths["composio_api_key"])
    return HttpComposio(key, config.connect.composio_base_url)


COMPOSIO_FACTORY = composio_client


def cmd_visa_jwks(config: Config) -> int:
    from .visa import parse_jwks

    raw = sys.stdin.buffer.read(64 * 1024 + 1)
    keys, skipped = parse_jwks(raw)  # refuses private members, non-JSON, no P-384 key
    path = config.connect.jwks_path
    tmp = f"{path}.tmp"
    fd = os.open(tmp, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o644)
    with os.fdopen(fd, "wb") as fh:
        fh.write(raw)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)
    print(f"installed {len(keys)} Visa signing key(s)" + (f", skipped {len(skipped)}" if skipped else ""))
    return 0


def cmd_connect(config: Config, store: Store, args: argparse.Namespace) -> int:
    from .connect import ConnectService, Refused
    from .connect_store import ConnectStore

    cs = ConnectStore(store)
    c = args.cmd
    if c == "app-set":
        cs.catalogue_set(args.toolkit, args.auth_config, args.kind)
        print(f"{args.toolkit}: {args.kind} auth config set")
    elif c == "apps":
        for e in cs.catalogue_all():
            print(f"{e.toolkit}  {e.auth_kind}  {e.auth_config_id}")
    elif c in ("app-allow", "app-deny"):
        changed = cs.allow_toolkit(args.slug, args.profile, args.toolkit, c == "app-allow")
        print(f"{args.slug}/{args.profile} {args.toolkit}: "
              f"{'allowed' if c == 'app-allow' else 'not allowed'}" + ("" if changed else " (unchanged)"))
    elif c == "connections":
        t = store._need_tenant(args.slug)
        for cn in cs.connections(t.tenant_id):
            print(f"{cn.connection_id}  {cn.toolkit}  {cn.status}  created {_ts(cn.created_at)}")
    elif c == "devices":
        for dk, created, revoked in cs.devices(args.slug):
            print(f"{dk}  enrolled {_ts(created)}  " + (f"revoked {_ts(revoked)}" if revoked else "active"))
    elif c == "device-revoke":
        changed = cs.revoke_device(args.slug, args.device_key_id)
        print("revoked" if changed else "no active device key with that id")
        return 0 if changed else 1
    elif c in ("connect-link", "disconnect"):
        if c == "connect-link" and not config.connect.enabled:
            raise StoreError("the connect flow is off: set HQC_PUBLIC_ORIGIN and the Visa client ids")
        svc = ConnectService(store, COMPOSIO_FACTORY(config), config.connect)
        t = store._need_tenant(args.slug)
        try:
            if c == "connect-link":
                r = svc.start(t, args.toolkit, origin="ops")
                print(r["start_url"])
                print(f"(one use, expires {_ts(r['expires_at'])}; attempt {r['attempt_id']}. The person "
                      "who opens it must sign in to Visa as an owner of this business.)", file=sys.stderr)
            else:
                r = svc.disconnect(t.tenant_id, args.connection_id)
                if r is None:
                    print(f"hqc: no connection {args.connection_id} for {args.slug}", file=sys.stderr)
                    return 1
                print(f"{r['connection_id']}: {r['state']}, upstream revoke "
                      f"{'done' if r['revoked'] else 'not supported or failed'}")
                for step in r["provider_checklist"]:
                    print(f"  owner check: {step}")
        except Refused as exc:
            print(f"hqc: refused: {exc.code}", file=sys.stderr)
            return 1
    return 0


CONNECT_COMMANDS = {"app-set", "apps", "app-allow", "app-deny", "connect-link",
                    "connections", "disconnect", "devices", "device-revoke"}


def cmd_ops(config: Config, args: argparse.Namespace) -> int:
    os.umask(0o077)
    if args.cmd == "visa-jwks":
        return cmd_visa_jwks(config)
    store = Store(config.db_path)
    try:
        c = args.cmd
        if c in CONNECT_COMMANDS:
            return cmd_connect(config, store, args)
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
        elif c == "catalog":
            catalog = load_catalog()
            for t in sorted(catalog.tools.values(), key=lambda t: (t.toolkit, not t.exposed, t.slug)):
                if args.toolkit and t.toolkit != args.toolkit:
                    continue
                print(f"{t.toolkit}@{t.version}  {t.cls:<2}  {'exposed  ' if t.exposed else 'unexposed'}"
                      f"  {t.slug}")
        elif c in ("allow", "disallow"):
            catalog = load_catalog()
            if args.toolkit not in catalog.pins:
                raise StoreError(f"toolkit {args.toolkit!r} is not in the catalog")
            exposed = {t.slug for t in catalog.exposed(args.toolkit)}
            tools = sorted(set(args.tool)) if args.tool else None
            if c == "allow":
                if tools is None:
                    tools = sorted(exposed)
                bad = [t for t in tools if t not in exposed]
                if bad:
                    raise StoreError("not exposed by the catalog (unclassified, unreviewed, H2 or "
                                     f"another toolkit): {', '.join(bad)}")
                n = store.grant_tools(args.slug, args.profile, args.toolkit, tools)
                print(f"{args.slug}/{args.profile}: {n} tool(s) added")
            else:
                n = store.revoke_tools(args.slug, args.profile, args.toolkit, tools)
                print(f"{args.slug}/{args.profile}: {n} tool(s) removed")
        elif c == "allowed":
            catalog = load_catalog()
            for toolkit, tool in store.profile_allow_list(args.slug, args.profile):
                t = catalog.tool(tool)
                state = "" if t is not None and t.exposed else "  (no longer exposed: not served)"
                print(f"{toolkit}  {tool}{state}")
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
    cat = sub.add_parser("app-set", help="the Composio auth config for a toolkit")
    cat.add_argument("toolkit")
    cat.add_argument("--auth-config", required=True, metavar="AC_ID")
    cat.add_argument("--kind", required=True, choices=("managed", "custom"))
    sub.add_parser("apps", help="list the connectable apps (toolkit -> auth config)")
    for name in ("app-allow", "app-deny"):
        p = sub.add_parser(name, help="allow or deny a toolkit for a profile")
        p.add_argument("slug")
        p.add_argument("profile")
        p.add_argument("toolkit")
    cl = sub.add_parser("connect-link", help="one-time connect start URL for an owner (M1)")
    cl.add_argument("slug")
    cl.add_argument("toolkit")
    sub.add_parser("connections", help="list a tenant's connections").add_argument("slug")
    dc = sub.add_parser("disconnect", help="disconnect one app (BR-31)")
    dc.add_argument("slug")
    dc.add_argument("connection_id")
    sub.add_parser("devices", help="list a tenant's enrolled owner devices").add_argument("slug")
    dr = sub.add_parser("device-revoke", help="revoke an owner device key")
    dr.add_argument("slug")
    dr.add_argument("device_key_id")
    sub.add_parser("visa-jwks", help="install Visa's public JWKS from stdin")
    sub.add_parser("catalog", help="the classification table").add_argument("toolkit", nargs="?")
    for name, text in (("allow", "add exposed tools to a profile's allow-list"),
                       ("disallow", "remove tools from a profile's allow-list")):
        p = sub.add_parser(name, help=text)
        p.add_argument("slug")
        p.add_argument("profile")
        p.add_argument("toolkit")
        p.add_argument("--tool", action="append", default=[], metavar="SLUG")
    al = sub.add_parser("allowed", help="a profile's allow-list")
    al.add_argument("slug")
    al.add_argument("profile")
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
    except (ConfigError, StoreError, CatalogError, ValueError) as exc:
        print(f"hqc: {exc}", file=sys.stderr)
        return 2
