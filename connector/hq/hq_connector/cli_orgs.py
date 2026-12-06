"""``hermes hq orgs ...`` and ``hermes hq usage``: the attribution spine's operator surface.

    hermes hq orgs sync [--json]        # Logto Management API -> local orgs + org_members
    hermes hq orgs list [--json]        # what the cache holds (never a source of truth)
    hermes hq orgs attribute [--dry-run] [--json]   # backfill session_org from state.db
    hermes hq usage [--days N] [--json] # tokens/cost per business, unattributed kept separate

``hqctl`` in the plan (``docs/plans/hq-admin-console.md``) is this CLI: the console is a second
surface over the same data, never the only path. Nothing here prints a credential.
"""
from __future__ import annotations

import argparse
import json
import sys
from typing import TextIO

from . import orgs as _orgs
from .config import load_settings


def setup(sub) -> None:
    o = sub.add_parser("orgs", help="Business registry: sync from Logto, list, backfill attribution")
    osub = o.add_subparsers(dest="orgs_command", metavar="{sync,list,attribute}")
    sync = osub.add_parser("sync", help="Sync orgs + members from Logto (idempotent; never deletes)")
    sync.add_argument("--json", action="store_true")
    ls = osub.add_parser("list", help="List the local org cache")
    ls.add_argument("--json", action="store_true")
    attr = osub.add_parser("attribute", help="Backfill session_org for existing HQ sessions")
    attr.add_argument("--dry-run", action="store_true", help="Report what would be written, write nothing")
    attr.add_argument("--json", action="store_true")

    u = sub.add_parser("usage", help="Usage per business for a window; unattributed is its own line")
    u.add_argument("--days", type=int, default=7)
    u.add_argument("--json", action="store_true")


def _fmt_tokens(n: int) -> str:
    return f"{n / 1_000_000:.1f}M" if n >= 1_000_000 else f"{n / 1_000:.1f}k" if n >= 1_000 else str(n)


def handle(args, out: TextIO, store) -> int:
    cmd = getattr(args, "hq_command", None)
    if cmd == "usage":
        data = _orgs.usage(store, days=args.days)
        if args.json:
            print(json.dumps(data, indent=2), file=out)
            return 0
        print(f"last {data['window_days']}d, HQ conversations only", file=out)
        if not data["orgs"]:
            print("  (no attributed business in this window)", file=out)
        for b in data["orgs"]:
            label = b["name"] or b["slug"] or b["org_id"]
            if not b["known"]:
                label += "  [not in the local org cache: run `hermes hq orgs sync`]"
            print(f"  {label:32} sessions {b['sessions']:4}  in {_fmt_tokens(b['input_tokens']):>7}"
                  f"  out {_fmt_tokens(b['output_tokens']):>7}  cache {_fmt_tokens(b['cache_read_tokens']):>8}"
                  f"  ${b['cost_usd']:.2f}", file=out)
        t = data["attributed_total"]
        print(f"  {'attributed total':32} sessions {t['sessions']:4}  in {_fmt_tokens(t['input_tokens']):>7}"
              f"  out {_fmt_tokens(t['output_tokens']):>7}  cache {_fmt_tokens(t['cache_read_tokens']):>8}"
              f"  ${t['cost_usd']:.2f}", file=out)
        u = data["unattributed"]
        # Never folded into the total above: a session with no org is a fact, not a rounding error.
        print(f"  {'UNATTRIBUTED':32} sessions {u['sessions']:4}  in {_fmt_tokens(u['input_tokens']):>7}"
              f"  out {_fmt_tokens(u['output_tokens']):>7}  cache {_fmt_tokens(u['cache_read_tokens']):>8}"
              f"  ${u['cost_usd']:.2f}", file=out)
        if u["sessions"]:
            print("  unattributed = no session_org row (a device with no visa_org, or a session that "
                  "predates the hook). Run `hermes hq orgs attribute`.", file=out)
        return 0

    sub = getattr(args, "orgs_command", None)
    if sub == "sync":
        settings = load_settings()
        logto = settings.logto
        if not logto.endpoint or not logto.m2m_client_id:
            print("hq.logto is not configured: set hq.logto.endpoint and hq.logto.m2m_client_id in "
                  "config.yaml, and the M2M client secret in the environment variable named by "
                  "hq.logto.secret_env (default HQ_LOGTO_M2M_SECRET).", file=out)
            return 2
        if not logto.secret():
            print(f"hq.logto.secret_env names {logto.secret_env}, which is not set in this "
                  "environment. Export it and run again.", file=out)
            return 2
        try:
            result = _orgs.sync(store, _orgs.LogtoClient(logto))
        except _orgs.LogtoError as exc:
            print(f"orgs sync failed: {exc.code}: {exc}", file=out)
            return 3
        if args.json:
            print(json.dumps(result, indent=2), file=out)
            return 0
        print(f"orgs sync: created {result['created']}, updated {result['updated']}, "
              f"unchanged {result['unchanged']}, members {result['members']}, "
              f"orgs {result['orgs']}", file=out)
        if result["stale"]:
            print("  STALE (in the local cache, not in Logto — an incident, not a merge): "
                  + ", ".join(result["stale"]), file=out)
        return 0
    if sub == "list":
        with store._conn() as conn:
            rows = [dict(r) for r in conn.execute(
                "SELECT id, slug, name, host, plan, status, owner_visa_sub, owner_email, synced_at"
                " FROM orgs ORDER BY name, id")]
            members = {r[0]: r[1] for r in conn.execute(
                "SELECT org_id, COUNT(*) FROM org_members GROUP BY org_id")}
        for r in rows:
            r["members"] = members.get(r["id"], 0)
        if args.json:
            print(json.dumps({"orgs": rows}, indent=2), file=out)
            return 0
        if not rows:
            print("no orgs cached: run `hermes hq orgs sync`", file=out)
            return 0
        for r in rows:
            print(f"{r['id']}  {r['slug'] or '-':24} {r['name'] or '-':32} {r['host'] or '-':40}"
                  f" plan={r['plan'] or '?'} status={r['status']} members={r['members']}"
                  f" owner={r['owner_email'] or r['owner_visa_sub'] or '-'}", file=out)
        return 0
    if sub == "attribute":
        result = _orgs.sweep(store, dry_run=args.dry_run)
        if args.json:
            print(json.dumps(result, indent=2), file=out)
            return 0
        verb = "would attribute" if args.dry_run else "attributed"
        print(f"{verb} {len(result['attributed'])}, already attributed {result['already']}, "
              f"unattributed {len(result['unattributed'])}", file=out)
        for row in result["unattributed"]:
            print(f"  unattributed {row['session_id']} ({row['profile']}): {row['reason']}", file=out)
        return 0
    print("usage: hermes hq orgs {sync,list,attribute} ...", file=out)
    return 2


__all__ = ["setup", "handle"]
