"""``hermes hq ask ...`` and ``hermes hq integrations`` (C3 / PRD S6).

Agents raise merge/deploy asks and read the human's answer here; nothing in this file merges or
deploys (R6). The agent runs its own gate after an Approve and reports the result::

    hermes hq ask merge --repo OWNER/NAME --pr N --sha HEAD --recommend approve --reason "..."
    hermes hq ask deploy --app NAME [--env production] --commit SHA40 --recommend approve --reason "..."
    hermes hq ask status <ask_id> [--json]
    hermes hq ask wait <ask_id> [--timeout S] [--json]    blocks until answered (exit 0), else 3
    hermes hq ask done <ask_id> [--note "..."]             the agent merged/deployed
    hermes hq ask declined <ask_id> --reason "..."         the agent's gate refused (AC-30)
    hermes hq ask withdraw <ask_id> [--reason "..."]
    hermes hq ask list [--state open|all|...] [--json]
    hermes hq integrations [--json]                         what is on, and why not (no secrets)

``--board/--task`` link an agent ask to a Kanban card: the answer is then also posted on the card.
"""
from __future__ import annotations

import argparse
import json
import time
from typing import Callable, TextIO

from .asks import ANSWERS, AskError, AskLog
from .hooks import current_profile
from .integrations import load_integrations, public_summary
from .store import Store

EXIT_PENDING = 3


def setup(sub) -> None:
    ask = sub.add_parser("ask", help="Merge/deploy asks: ask a human via HQ, read the answer, report the gate result")
    asub = ask.add_subparsers(dest="ask_command", metavar="{merge,deploy,status,wait,done,declined,withdraw,list}")
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--recommend", required=True, choices=ANSWERS, help="Your recommendation (required)")
    common.add_argument("--reason", required=True, help="Why, in your words (shown to the human as the agent's words)")
    common.add_argument("--title", default="", help="Short title (defaults to the PR title in the app)")
    common.add_argument("--board", default="", help="Kanban board of a linked card")
    common.add_argument("--task", default="", help="Kanban task id of a linked card (the answer is posted there too)")
    common.add_argument("--json", action="store_true")
    m = asub.add_parser("merge", parents=[common], help="Ask a human to approve merging a PR")
    m.add_argument("--repo", required=True, help="owner/name (must be in hq.integrations.github.repos)")
    m.add_argument("--pr", type=int, required=True)
    m.add_argument("--sha", default="", help="The PR head you want approved (recommended: an approval binds to it)")
    d = asub.add_parser("deploy", parents=[common], help="Ask a human to approve a deploy")
    d.add_argument("--app", required=True, help="An app name from hq.integrations.deploy.apps")
    d.add_argument("--env", default="", help="Must match the app's configured environment")
    d.add_argument("--commit", required=True,
                   help="The full 40-hex commit you want deployed (an Approve binds to it, SR-11)")
    for name, helptext in (("status", "Show an ask and its answer"), ("wait", "Wait for the answer")):
        p = asub.add_parser(name, help=helptext)
        p.add_argument("ask_id")
        p.add_argument("--json", action="store_true")
        if name == "wait":
            p.add_argument("--timeout", type=float, default=3600.0)
            p.add_argument("--interval", type=float, default=5.0, help=argparse.SUPPRESS)
    done = asub.add_parser("done", help="Report that your gate passed and you merged/deployed")
    done.add_argument("ask_id")
    done.add_argument("--note", default="")
    dec = asub.add_parser("declined", help="Report that your gate refused after an Approve (AC-30)")
    dec.add_argument("ask_id")
    dec.add_argument("--reason", required=True)
    wd = asub.add_parser("withdraw", help="Withdraw an open ask")
    wd.add_argument("ask_id")
    wd.add_argument("--reason", default="")
    ls = asub.add_parser("list", help="List asks")
    ls.add_argument("--state", default="open")
    ls.add_argument("--json", action="store_true")

    integ = sub.add_parser("integrations", help="Show which read-only integrations are on (never secrets)")
    integ.add_argument("--json", action="store_true")


def _print_ask(a: dict, out: TextIO) -> None:
    t = a["target"]
    what = f"{t['repo']}#{t['number']}" if a["kind"] == "merge" else f"{t['app']} ({t['environment']})"
    print(f"{a['ask_id']}  {a['kind']} {what}  state={a['state']}", file=out)
    asked = t.get("head_sha") if a["kind"] == "merge" else t.get("commit")
    if asked:
        print(f"  bound sha: {asked}", file=out)  # Security N-C4: the full SHA, never a prefix
    if a.get("answer"):
        ans = a["answer"]
        print(f"  answer: {ans['label']} by {ans['by'] or '?'} at {time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(ans['at']))}", file=out)
        sha = ans.get("sha") or asked
        if ans.get("answer") == "approve" and sha:
            print(f"  Approved: {a['kind']} only this exact head {sha}. If it has moved, ask again.", file=out)
        if ans.get("text"):
            print(f"  text: {ans['text']}", file=out)
    if a.get("agent_outcome"):
        print(f"  outcome: {a['agent_outcome']['label']}", file=out)


def handle(cmd: str, args: argparse.Namespace, out: TextIO, store: Store, *,
           sleep: Callable[[float], None] = time.sleep, clock: Callable[[], float] = time.time) -> int:
    settings = load_integrations()
    if cmd == "integrations":
        summary = public_summary(settings)
        findings = [f.as_dict() for f in settings.findings]
        if args.json:
            print(json.dumps({**summary, "findings": findings}, indent=2), file=out)
            return 0
        gh, dep = summary["github"], summary["deploy"]
        print(f"github: {'on' if gh['enabled'] else 'off'}" + (f" ({', '.join(gh['repos'])})" if gh["enabled"] else ""), file=out)
        print(f"deploy: {'on' if dep['enabled'] else 'off'}" + (
            f" (coolify: {', '.join(a['name'] for a in dep['apps'])})" if dep["enabled"] else ""), file=out)
        for f in findings:
            print(f"  {f['level']}: {f['message']}", file=out)
        return 0

    log = AskLog(store, settings)
    sub = getattr(args, "ask_command", None)
    try:
        if sub == "merge":
            ask, _ = log.create_merge(repo=args.repo, pr_number=args.pr, head_sha=args.sha, recommended=args.recommend,
                                      reason=args.reason, title=args.title, profile=current_profile(),
                                      board=args.board, task_id=args.task)
        elif sub == "deploy":
            ask, _ = log.create_deploy(app=args.app, environment=args.env, commit_sha=args.commit,
                                       recommended=args.recommend, reason=args.reason, title=args.title,
                                       profile=current_profile(), board=args.board, task_id=args.task)
        elif sub in ("status", "wait"):
            ask = log.get(args.ask_id)
            if ask is None:
                raise AskError("unknown_ask", 404)
            deadline = clock() + getattr(args, "timeout", 0.0)
            while sub == "wait" and ask.state(int(clock())) == "open" and clock() < deadline:
                sleep(max(0.5, args.interval))
                ask = log.get(args.ask_id) or ask
            a = ask.as_dict(int(clock()))
            if args.json:
                print(json.dumps(a, indent=2), file=out)
            else:
                _print_ask(a, out)
            return EXIT_PENDING if sub == "wait" and a["state"] == "open" else 0
        elif sub == "done":
            ask = log.report(args.ask_id, outcome="done", reason=args.note)
        elif sub == "declined":
            ask = log.report(args.ask_id, outcome="declined", reason=args.reason)
        elif sub == "withdraw":
            ask = log.withdraw(args.ask_id, reason=args.reason)
        elif sub == "list":
            rows = log.open() if args.state == "open" else log.list(state=None if args.state == "all" else args.state)
            if args.json:
                print(json.dumps([a.as_dict() for a in rows], indent=2), file=out)
            else:
                for a in rows:
                    _print_ask(a.as_dict(), out)
                if not rows:
                    print("no asks", file=out)
            return 0
        else:
            print("usage: hermes hq ask {merge,deploy,status,wait,done,declined,withdraw,list} ...", file=out)
            return 2
    except AskError as exc:
        print(f"hq ask: {exc.code}", file=out)
        return 1
    a = ask.as_dict()
    if getattr(args, "json", False):
        print(json.dumps(a, indent=2), file=out)
    else:
        _print_ask(a, out)
        if sub in ("merge", "deploy"):
            print(f"  wait for the answer: hermes hq ask wait {ask.id}", file=out)
    return 0
