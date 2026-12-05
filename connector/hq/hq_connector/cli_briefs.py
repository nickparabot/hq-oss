"""``hermes hq brief ...`` (A8 / PRD S9, AC-53): publish and list briefs for the HQ app.

    hermes hq brief publish <file|-> --kind daily|weekly --title "..." [--json]
    hermes hq brief list [--json]

The file is Markdown. ``hq-decision:<item_ref>`` (an item_ref from the inbox, e.g.
``kanban:muchiround:t_1234``) renders as a decision chip in the app; answering still goes
through the inbox flow (R6). The newest briefs are kept (briefs.KEEP).
"""
from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import TextIO

from .briefs import KINDS, MAX_BODY_BYTES, BriefError, BriefLog
from .hooks import current_profile
from .store import Store


def setup(sub) -> None:
    brief = sub.add_parser("brief", help="Briefs: publish a daily/weekly brief to the HQ app's feed")
    bsub = brief.add_subparsers(dest="brief_command", metavar="{publish,list}")
    pub = bsub.add_parser("publish", help="Publish a Markdown file as a brief")
    pub.add_argument("file", help="Markdown file, or - for stdin")
    pub.add_argument("--kind", required=True, choices=KINDS)
    pub.add_argument("--title", required=True)
    pub.add_argument("--json", action="store_true")
    ls = bsub.add_parser("list", help="List the newest briefs")
    ls.add_argument("--json", action="store_true")


def _read(path: str, stdin: TextIO) -> str:
    if path == "-":
        return stdin.read(MAX_BODY_BYTES + 1)
    p = Path(path)
    if not p.is_file():
        raise BriefError("file_not_found")
    if p.stat().st_size > MAX_BODY_BYTES:
        raise BriefError("body_too_large", 413)
    try:
        return p.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        raise BriefError("not_utf8") from None


def handle(args, out: TextIO, store: Store, *, stdin: TextIO = sys.stdin) -> int:
    log = BriefLog(store)
    sub = getattr(args, "brief_command", None)
    try:
        if sub == "publish":
            b = log.publish(kind=args.kind, title=args.title, body=_read(args.file, stdin), profile=current_profile())
            if args.json:
                print(json.dumps(b.summary(), indent=2), file=out)
            else:
                print(f"published {b.id}  {b.kind}  \"{b.title}\"  ({b.bytes} bytes, {b.summary()['decisions']} decision chips)",
                      file=out)
            return 0
        if sub == "list":
            rows = [b.summary() for b in log.list()]
            if args.json:
                print(json.dumps(rows, indent=2), file=out)
            else:
                for r in rows:
                    at = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(r["created_at"]))
                    print(f"{r['id']}  {r['kind']:6}  {at}  {r['title']}", file=out)
                if not rows:
                    print("no briefs", file=out)
            return 0
    except BriefError as exc:
        print(f"hq brief: {exc.code}", file=out)
        return 1
    print("usage: hermes hq brief {publish,list} ...", file=out)
    return 2
