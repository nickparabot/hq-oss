"""``hermes hq question ...``: read and reconcile blocking questions (Phase 1a).

    hermes hq question list [--state open|answered|all] [--limit N] [--json]
    hermes hq question show <question_id> [--json]
    hermes hq question metrics [--days N] [--json]
    hermes hq question reconcile [--json]

There is deliberately **no answer verb**: the only resolve path is an HQ Inbox tap through
``POST /questions/<id>/answer`` from the authenticated owner's device (A1 condition 3), and
``answer_question`` is neither an agent tool nor a CLI command.
"""
from __future__ import annotations

import argparse
import json
import sys
from typing import TextIO

from .questions import UNSIGNED_LABEL, Questions, reconcile


def setup(sub) -> None:
    q = sub.add_parser("question", help="Blocking questions: list, show, metrics, reconcile")
    qsub = q.add_subparsers(dest="question_command",
                            metavar="{list,show,metrics,reconcile}")
    ls = qsub.add_parser("list", help="List questions (open by default)")
    ls.add_argument("--state", choices=("open", "answered", "all"), default="open")
    ls.add_argument("--limit", type=int, default=50)
    ls.add_argument("--json", action="store_true")
    show = qsub.add_parser("show", help="One question, with its checkpoint and call brief")
    show.add_argument("question_id")
    show.add_argument("--json", action="store_true")
    metrics = qsub.add_parser("metrics", help="Median blocked->answered, parked > 24 h, per agent")
    metrics.add_argument("--days", type=int, default=7)
    metrics.add_argument("--json", action="store_true")
    rec = qsub.add_parser("reconcile", help="Compare answered rows with the accept log (A1 cond. 4)")
    rec.add_argument("--json", action="store_true")


def handle(args, out: TextIO, store) -> int:
    cmd = getattr(args, "question_command", None)
    log = Questions(store)
    if cmd == "list":
        rows = log.open(limit=args.limit) if args.state == "open" else log.answered(limit=args.limit)
        if args.json:
            print(json.dumps({"questions": [r.as_dict(detail=True) for r in rows],
                              "label": UNSIGNED_LABEL}, indent=2), file=out)
            return 0
        if not rows:
            print("no questions", file=out)
            return 0
        for q in rows:
            when = q.parked_at or q.created_at
            print(f"{q.id}  [{q.state}] {q.qtype}/{q.category} {q.board}:{q.task_id}"
                  f"  {q.agent}  {when}", file=out)
            print(f"    {q.question[:160]}", file=out)
            if q.state == "answered":
                print(f"    -> {q.bounded_answer()}  ({UNSIGNED_LABEL})", file=out)
        return 0
    if cmd == "show":
        q = log.get(args.question_id)
        if q is None:
            print(f"unknown question: {args.question_id}", file=out)
            return 1
        data = q.as_dict(detail=True)
        if args.json:
            print(json.dumps(data, indent=2), file=out)
            return 0
        for key in ("question_id", "state", "type", "category", "board", "task_id", "agent",
                    "question", "recommended", "answer", "answer_kind", "verified",
                    "checkpoint_sha", "free_text"):
            print(f"{key}: {data.get(key)}", file=out)
        if data.get("state") == "answered":
            print(f"label: {UNSIGNED_LABEL}", file=out)
        print("brief: " + json.dumps(data.get("brief") or {}, indent=2), file=out)
        return 0
    if cmd == "metrics":
        data = log.metrics(days=args.days)
        if args.json:
            print(json.dumps(data, indent=2), file=out)
            return 0
        print(f"last {data['window_days']}d: asked {data['asked']}, answered {data['answered']},"
              f" open {data['open']}, parked >24h {data['parked_over_24h']}"
              f" (alert >5: {'yes' if data['alert'] else 'no'})", file=out)
        print(f"median blocked -> answered: {data['median_blocked_to_answered_s']} s", file=out)
        for agent, row in sorted(data["per_agent"].items()):
            print(f"  {agent or '(unknown)':12} asked {row['asked']:3}  blocking"
                  f" {row['blocking']:3}  rate {row['blocking_rate']}", file=out)
        return 0
    if cmd == "reconcile":
        data = reconcile(store)
        if args.json:
            print(json.dumps(data, indent=2), file=out)
        else:
            print(f"answered rows: {data['answered_rows']}  log lines: {data['log_lines']}"
                  f"  ({data['log_path']})", file=out)
            for key in ("missing_log_line", "orphan_log_line", "duplicate_log_line"):
                if data[key]:
                    print(f"  INCIDENT {key}: {', '.join(data[key][:20])}", file=out)
            if data["unparseable_lines"]:
                print(f"  INCIDENT unparseable lines: {data['unparseable_lines']}", file=out)
            print("OK: every answered question has exactly one accept line." if data["ok"]
                  else "MISMATCH: treat as an incident (Anton A1 condition 4).", file=out)
        return 0 if data["ok"] else 3
    print("usage: hermes hq question {list,show,metrics,reconcile} ...", file=out)
    return 2


__all__ = ["setup", "handle"]
