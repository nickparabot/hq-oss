"""``hermes hq metering``: roll up per-session usage per business, set allowances, watch the wall.

    hermes hq metering rollup [--day YYYY-MM-DD | --days N] [--json]
    hermes hq metering report [--days N] [--json]
    hermes hq metering show <org_id> [--json]
    hermes hq metering budget <org_id> --tokens N [--period month|week|day] [--soft-pct 80]
                                   [--degrade-for-staff] [--json]
    hermes hq metering top-up <org_id> --tokens N [--note TEXT] [--json]

The nightly job is ``hermes hq metering rollup`` (yesterday by default). It is idempotent: running it
again for the same day rewrites that day and cannot double count. ``--days N`` backfills a window,
which is also how the existing ``source='hq'`` sessions get their ``session_org`` row.

The wall is enforced by the dashboard process (``__init__._register_metering``): a staff seat over
its allowance gets an explainable 402 from ``/api/auth/ws-ticket``, an owner seat is moved to the
cheaper model for every LLM request. ``usage show`` prints the same state the app sees.
"""
from __future__ import annotations

import json
import time
from datetime import date, timedelta
from typing import Optional, TextIO

from . import audit as _audit
from .metering import (PERIODS, budget_state, rollup, report, set_budget, add_top_up, utc_day)


def setup(sub) -> None:
    u = sub.add_parser("metering", help="Usage per business: rollup, report, allowances, top-ups (P2)")
    usub = u.add_subparsers(dest="metering_command", metavar="{rollup,report,show,budget,top-up}")

    r = usub.add_parser("rollup", help="Roll a UTC day up from state.db (idempotent; default yesterday)")
    r.add_argument("--day", default=None, help="YYYY-MM-DD (default: yesterday, UTC)")
    r.add_argument("--days", type=int, default=0, help="Backfill the last N days instead of one")
    r.add_argument("--json", action="store_true")

    rep = usub.add_parser("report", help="Per-business usage, actions, state and recent alerts")
    rep.add_argument("--days", type=int, default=7)
    rep.add_argument("--json", action="store_true")

    sh = usub.add_parser("show", help="One business: state, allowance, burn rate, owner-facing actions")
    sh.add_argument("org_id")
    sh.add_argument("--json", action="store_true")

    b = usub.add_parser("budget", help="Set a business's allowance (0 disables the wall)")
    b.add_argument("org_id")
    b.add_argument("--tokens", type=int, required=True)
    b.add_argument("--period", default="month", choices=PERIODS)
    b.add_argument("--soft-pct", dest="soft_pct", type=int, default=80)
    b.add_argument("--degrade-for-staff", action="store_true",
                   help="Degrade staff seats too instead of stopping them (default: hard stop)")
    b.add_argument("--json", action="store_true")

    t = usub.add_parser("top-up", help="Add tokens to a business's allowance for this period")
    t.add_argument("org_id")
    t.add_argument("--tokens", type=int, required=True)
    t.add_argument("--note", default="")
    t.add_argument("--json", action="store_true")


def _rollup(args, out: TextIO, store) -> int:
    days = []
    if args.days and args.days > 0:
        today = date.fromisoformat(utc_day())
        days = [(today - timedelta(days=i)).isoformat() for i in range(args.days - 1, -1, -1)]
    else:
        days = [args.day] if args.day else [None]
    rows = []
    for day in days:
        rep = rollup(store, day)
        rows.append(rep)
        if not args.json:
            print(f"{rep['day']}: {rep['sessions']} sessions, {len(rep['orgs'])} businesses, "
                  f"{rep['unattributed']} unattributed, {len(rep['alerts'])} alerts", file=out)
            for org_id, b in sorted(rep["orgs"].items()):
                print(f"  {org_id[:24]:24} sessions {b['sessions']:>4}  messages {b['messages']:>5}  "
                      f"in {b['input_tokens']:>12}  out {b['output_tokens']:>10}  "
                      f"cache {b['cache_read_tokens']:>12}  ${b['cost_usd']:.4f}", file=out)
            for a in rep["alerts"]:
                print(f"  alert: {a['org_id']} crossed {a['threshold']}% ({a['state']})", file=out)
    if args.json:
        print(json.dumps(rows, indent=2), file=out)
    elif any(r["attributed_now"] for r in rows):
        print(f"attributed {sum(r['attributed_now'] for r in rows)} sessions for the first time", file=out)
    return 0


def _report(args, out: TextIO, store) -> int:
    rep = report(store, days=args.days)
    if args.json:
        print(json.dumps(rep, indent=2), file=out)
        return 0
    print(f"{rep['from']} .. {rep['to']}", file=out)
    print(f"{'BUSINESS':24} {'STATE':9} {'PCT':>4} {'ACTIONS':>8} {'SESSIONS':>8} {'COST':>9}  ENDS", file=out)
    for o in rep["orgs"]:
        print(f"{o['org_id'][:24]:24} {o['state']:9} {o['pct']:>3}% {o['actions']['total']:>8} "
              f"{o['sessions']:>8} ${o['cost_usd']:>8.4f}  {o['projection'].get('ends_on') or '-'}", file=out)
    gap = rep["unattributed"]
    if gap["sessions"]:
        print(f"unattributed: {gap['sessions']} sessions, {gap['messages']} messages, "
              f"${gap['cost_usd']:.4f} (no device org — shown, never folded into a business)", file=out)
    for a in rep["recent_alerts"][:5]:
        when = time.strftime("%Y-%m-%d %H:%M", time.gmtime(a["created_at"]))
        print(f"alert {a['org_id']} {a['threshold']}% {a['state']} at {when}Z {a['detail']}", file=out)
    return 0


def _show(args, out: TextIO, store) -> int:
    with store._conn() as conn:
        st = budget_state(conn, args.org_id)
    if args.json:
        print(json.dumps(st, indent=2), file=out)
        return 0
    print(f"{st['org_id']}: {st['state']} ({st['pct']}% of {st['token_allowance']} tokens this "
          f"{st['period']}; {st['tokens_used']} used, {st['remaining']} left)", file=out)
    print(f"actions this {st['period']}: {st['actions']['total']} "
          f"({st['actions']['messages']} messages, {st['actions']['decisions']} decisions)", file=out)
    if st["projection"]["per_day"]:
        print(f"burn rate: {st['projection']['per_day']} tokens/day — allowance "
              f"{st['projection']['text']}", file=out)
    if st["message"]:
        print(f"app copy: {st['message']}", file=out)
    return 0


def _budget(args, out: TextIO, store) -> int:
    with store._conn(write=True) as conn:
        b = set_budget(conn, args.org_id, period=args.period, token_allowance=args.tokens,
                       soft_pct=args.soft_pct, hard_stop=not args.degrade_for_staff)
    _audit.audit("usage_budget_set", org_id=args.org_id, period=args.period,
                 token_allowance=args.tokens, soft_pct=args.soft_pct,
                 hard_stop=b["hard_stop"], by="cli")
    if args.json:
        print(json.dumps(b, indent=2), file=out)
        return 0
    wall = "hard stop for staff, degrade for owner" if b["hard_stop"] else "degrade for every seat"
    print(f"{args.org_id}: {b['token_allowance']} tokens per {b['period']}, soft at "
          f"{b['soft_pct']}%, {wall}", file=out)
    return 0


def _top_up(args, out: TextIO, store) -> int:
    if args.tokens <= 0:
        print("metering top-up: --tokens must be positive", file=out)
        return 2
    with store._conn(write=True) as conn:
        t = add_top_up(conn, args.org_id, args.tokens, note=args.note, created_by="cli")
        st = budget_state(conn, args.org_id)
    _audit.audit("usage_top_up", org_id=args.org_id, tokens=args.tokens, top_up_id=t["id"], by="cli")
    if args.json:
        print(json.dumps({"top_up": t, "state": st}, indent=2), file=out)
        return 0
    print(f"{args.org_id}: +{args.tokens} tokens ({t['id']}) — now {st['state']} at {st['pct']}%",
          file=out)
    return 0


def handle(args, out: TextIO, store) -> int:
    sub = getattr(args, "metering_command", None)
    if sub == "rollup":
        return _rollup(args, out, store)
    if sub == "report":
        return _report(args, out, store)
    if sub == "show":
        return _show(args, out, store)
    if sub == "budget":
        return _budget(args, out, store)
    if sub == "top-up":
        return _top_up(args, out, store)
    print("metering: run `hermes hq metering --help`", file=out)
    return 2
