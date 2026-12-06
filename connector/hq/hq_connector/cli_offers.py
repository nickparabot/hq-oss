"""``hermes hq offer ...``: raise, read and withdraw agent-initiated offers (O-14).

    hermes hq offer raise --trigger follow_up|quiet_card --evidence <ref> --ask "..." --why "..." \\
                          [--action create_card --card-title "..."] [--board B --task T] [--json]
    hermes hq offer status <offer_id> [--json]
    hermes hq offer list [--state open|all] [--json]
    hermes hq offer withdraw <offer_id> [--reason "..."]
    hermes hq offer metrics [--days N] [--json]

The verb is ``offer raise``, **not** ``ask offer`` (O-14): ``ask`` in this connector means "may I do
a thing that is gated", and its answers are approve/request-changes/hold with a biometric. An
offer's answers are accept / decline / snooze, and there is deliberately **no answer verb here**:
the only resolve path is an HQ Inbox tap through ``POST /offers/<id>/answer`` from the owner's
paired device.
"""
from __future__ import annotations

import argparse
import json
import sys
from typing import TextIO

from .offers import OfferError, Offers, load_policy


def setup(sub) -> None:
    o = sub.add_parser("offer", help="Offer cards: raise, status, list, withdraw, metrics")
    osub = o.add_subparsers(dest="offer_command", metavar="{raise,status,list,withdraw,metrics}")
    r = osub.add_parser("raise", help="Offer work to the owner (Accept starts it; it approves nothing)")
    r.add_argument("--trigger", choices=("follow_up", "quiet_card"), default="follow_up")
    r.add_argument("--evidence", default=None,
                   help="task:<board>:<task_id> or brief:<id> — must resolve at raise time")
    r.add_argument("--ask", required=True, help="One line, <=140 characters: shall I start this?")
    r.add_argument("--why", default="", help="One line, <=200 characters: why now")
    r.add_argument("--action", choices=("create_card", "start_card"), default="create_card")
    r.add_argument("--card-title", dest="card_title", default="", help="<=120 characters")
    r.add_argument("--board", default="", help="start_card: the card's board")
    r.add_argument("--task", default="", help="start_card: the card id")
    r.add_argument("--profile", default=None, help=argparse.SUPPRESS)  # tests / operator only
    r.add_argument("--json", action="store_true")
    st = osub.add_parser("status", help="One offer: its state and the human's reason/note")
    st.add_argument("offer_id")
    st.add_argument("--json", action="store_true")
    ls = osub.add_parser("list", help="List offers (open by default)")
    ls.add_argument("--state", choices=("open", "all"), default="open")
    ls.add_argument("--limit", type=int, default=50)
    ls.add_argument("--json", action="store_true")
    w = osub.add_parser("withdraw", help="Withdraw an unopened offer")
    w.add_argument("offer_id")
    w.add_argument("--reason", default="")
    me = osub.add_parser("metrics", help="Acceptance rate, expiry rate, median answer time")
    me.add_argument("--days", type=int, default=14)
    me.add_argument("--json", action="store_true")


def handle(args, out: TextIO, store) -> int:
    cmd = getattr(args, "offer_command", None)
    offers = Offers(store)
    if cmd == "raise":
        policy = load_policy()
        if not policy.enabled:
            print("hq offer: offers are not enabled (hq.offers.enabled: false or unset in the "
                  "connector config)", file=out)
            return 2
        card = {"board": args.board, "task_id": args.task} if args.board or args.task else None
        try:
            offer, duplicate = offers.raise_offer(
                profile=args.profile, trigger=args.trigger, evidence=args.evidence, ask=args.ask,
                why=args.why, action=args.action, card=card, card_title=args.card_title,
                board=args.board or None)
        except OfferError as exc:
            payload = {"ok": False, "error": exc.code, **exc.extra}
            if args.json:
                print(json.dumps(payload, indent=2), file=out)
            else:
                print(f"hq offer: refused ({exc.code})"
                      + (f" {json.dumps(exc.extra, sort_keys=True)}" if exc.extra else ""), file=out)
            return 1
        data = {"ok": True, "offer_id": offer.id, "duplicate": duplicate, "offer": offer.as_dict()}
        if args.json:
            print(json.dumps(data, indent=2), file=out)
        else:
            print(f"{offer.id}{' (duplicate: the existing offer is returned)' if duplicate else ''}",
                  file=out)
            print(f"  {offer.profile}: {offer.ask}", file=out)
            print(f"  {offer.as_dict()['action_line']}", file=out)
            print("  The owner answers it in HQ. Read it with `hermes hq offer status "
                  f"{offer.id}`.", file=out)
        return 0
    if cmd == "status":
        offer = offers.get(args.offer_id)
        if offer is None:
            print(f"hq offer: unknown offer {args.offer_id}", file=out)
            return 1
        data = {**offer.as_dict(), "events": offers.events(offer.id)}
        if args.json:
            print(json.dumps(data, indent=2), file=out)
            return 0
        for key in ("id", "state", "profile", "trigger", "ask", "why", "action", "action_line",
                    "answer", "reason", "note", "card_created", "snooze_count", "snoozed_until",
                    "superseded_reason"):
            value = data.get(key)
            if value not in (None, ""):
                print(f"{key}: {value}", file=out)
        print(f"evidence: {data['evidence']['label'] or data['evidence']['ref']}", file=out)
        return 0
    if cmd == "list":
        rows = offers.open(limit=args.limit) if args.state == "open" else offers.list(
            state="all", limit=args.limit)
        if args.json:
            print(json.dumps({"offers": [o.as_dict() for o in rows], "counts": offers.counts()},
                             indent=2), file=out)
            return 0
        if not rows:
            print("no offers", file=out)
            return 0
        for o in rows:
            print(f"{o.id}  [{o.state_at()}] {o.profile}/{o.trigger}  {o.created_at}  "
                  f"{o.action}", file=out)
            print(f"    {o.ask}", file=out)
            if o.state_at() not in ("open", "snoozed"):
                print(f"    -> {o.answer}" + (f" ({o.reason})" if o.reason else ""), file=out)
        return 0
    if cmd == "withdraw":
        try:
            offer = offers.withdraw(args.offer_id, reason=args.reason)
        except OfferError as exc:
            print(f"hq offer: {exc.code}", file=out)
            return 1
        print(f"{offer.id}: {offer.state_at()}", file=out)
        return 0
    if cmd == "metrics":
        data = offers.metrics(days=args.days)
        if args.json:
            print(json.dumps(data, indent=2), file=out)
            return 0
        print(f"last {data['window_days']}d: raised {data['raised']}, answered {data['answered']},"
              f" accepted {data['accepted']} (rate {data['acceptance_rate']}),"
              f" expired {data['expired']} (rate {data['expired_rate']})", file=out)
        print(f"median raise -> answer: {data['median_raise_to_answer_s']} s", file=out)
        for reason, n in sorted(data["decline_reasons"].items()):
            print(f"  declined {reason}: {n}", file=out)
        return 0
    print("usage: hermes hq offer {raise,status,list,withdraw,metrics} ...", file=out)
    return 2


__all__ = ["setup", "handle"]
