"""Briefs feed (A8 / PRD S9, AC-53 to AC-55): daily and weekly briefs an agent or a cron publishes
for the HQ app.

    hermes hq brief publish <file> --kind daily|weekly --title "..."   (CLI, cli_briefs.py)
    hq_brief_publish {title, kind, markdown}                           (agent tool, tools.py)

A brief is Markdown. The app renders it natively (SR-25: no HTML, no JS, no WebView); a line or
link ``hq-decision:<item_ref>`` becomes an inline decision chip (AC-55) that opens the normal
inbox flow, so a brief can never answer anything by itself (R6).

Unlike the push outbox, a brief IS content. It lives in the same 0600 ``hq.db`` and is served only
to a device-authenticated caller over TLS. The feed keeps the newest ``KEEP`` briefs; the app keeps
the last 30 per backend, encrypted (AC-54).
"""
from __future__ import annotations

import re
import secrets
import sqlite3
import time
import unicodedata
from dataclasses import dataclass
from typing import Optional

KINDS = ("daily", "weekly")
KEEP = 200
MAX_TITLE = 120
MAX_BODY_BYTES = 128 * 1024
LIST_MAX = 30
# Anton A8 N-7: the agent tool may publish at most this many briefs per profile per hour. The CLI
# (a human or a cron on the box) is not limited.
TOOL_LIMIT_PER_HOUR = 10
RATE_WINDOW_S = 3600
BRIEF_ID_RE = re.compile(r"^brf_[A-Za-z0-9_-]{16,32}$")
# The same item_ref shapes the inbox hands out (``req:<id>``, ``kanban:<board>:<task>``, ``ask:<id>``).
DECISION_REF_RE = re.compile(r"hq-decision:([A-Za-z0-9_:.-]{3,200})")

SCHEMA = """
CREATE TABLE IF NOT EXISTS briefs (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    id          TEXT NOT NULL UNIQUE,
    kind        TEXT NOT NULL CHECK (kind IN ('daily', 'weekly')),
    title       TEXT NOT NULL,
    body        TEXT NOT NULL,
    profile     TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL,
    bytes       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS briefs_newest ON briefs (seq DESC);
-- Anton A8 N-7: one row per agent-tool publish, pruned to the last hour. Its own table, so the
-- feed's KEEP pruning can never forget a recent publish.
CREATE TABLE IF NOT EXISTS brief_tool_publishes (
    profile     TEXT NOT NULL,
    at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS brief_tool_publishes_by_profile ON brief_tool_publishes (profile, at);
"""


class BriefError(Exception):
    def __init__(self, code: str, status: int = 400):
        super().__init__(code)
        self.code = code
        self.status = status


@dataclass(frozen=True)
class Brief:
    id: str
    kind: str
    title: str
    body: str
    profile: str
    created_at: int
    bytes: int

    def summary(self) -> dict:
        return {"id": self.id, "kind": self.kind, "title": self.title, "profile": self.profile,
                "created_at": self.created_at, "bytes": self.bytes,
                "decisions": len(decision_refs(self.body))}

    def as_dict(self) -> dict:
        return {**self.summary(), "body": self.body}


def decision_refs(body: str) -> list[str]:
    seen: list[str] = []
    for m in DECISION_REF_RE.finditer(body):
        if m.group(1) not in seen:
            seen.append(m.group(1))
    return seen


def _clean_title(title: str) -> str:
    t = " ".join(str(title or "").split())
    if not t:
        raise BriefError("title_required")
    if any(unicodedata.category(ch) in ("Cc", "Cf") for ch in t):
        raise BriefError("bad_title")
    if len(t) > MAX_TITLE:
        raise BriefError("title_too_long")
    return t


def _clean_body(body: object) -> str:
    if not isinstance(body, str):
        raise BriefError("bad_body")
    # Normalise newlines; drop NUL and other C0 controls except tab/newline (never rendered).
    text = body.replace("\r\n", "\n").replace("\r", "\n")
    text = "".join(ch for ch in text if ch in "\n\t" or unicodedata.category(ch) != "Cc")
    if not text.strip():
        raise BriefError("body_required")
    if len(text.encode("utf-8")) > MAX_BODY_BYTES:
        raise BriefError("body_too_large", 413)
    return text


def _row(row: sqlite3.Row) -> Brief:
    return Brief(id=row["id"], kind=row["kind"], title=row["title"], body=row["body"], profile=row["profile"],
                 created_at=row["created_at"], bytes=row["bytes"])


class BriefLog:
    def __init__(self, store):
        self.store = store

    def publish(self, *, kind: str, title: str, body: object, profile: str = "",
                now: Optional[int] = None, hourly_limit: Optional[int] = None) -> Brief:
        """``hourly_limit`` (the agent tool, N-7): at most that many publishes for ``profile`` in the
        last hour, else ``rate_limited`` (429). Checked and recorded in the insert's transaction."""
        if kind not in KINDS:
            raise BriefError("bad_kind")
        t, b = _clean_title(title), _clean_body(body)
        prof = str(profile or "")[:64]
        at = int(now if now is not None else time.time())
        brief = Brief(id="brf_" + secrets.token_urlsafe(16), kind=kind, title=t, body=b, profile=prof,
                      created_at=at, bytes=len(b.encode("utf-8")))
        with self.store._conn(write=True) as conn:
            if hourly_limit is not None:
                conn.execute("DELETE FROM brief_tool_publishes WHERE at <= ?", (at - RATE_WINDOW_S,))
                used = conn.execute("SELECT COUNT(*) FROM brief_tool_publishes WHERE profile = ? AND at > ?",
                                    (prof, at - RATE_WINDOW_S)).fetchone()[0]
                if used >= hourly_limit:
                    raise BriefError("rate_limited", 429)
                conn.execute("INSERT INTO brief_tool_publishes (profile, at) VALUES (?, ?)", (prof, at))
            conn.execute(
                "INSERT INTO briefs (id, kind, title, body, profile, created_at, bytes) VALUES (?,?,?,?,?,?,?)",
                (brief.id, brief.kind, brief.title, brief.body, brief.profile, brief.created_at, brief.bytes))
            conn.execute("DELETE FROM briefs WHERE seq NOT IN (SELECT seq FROM briefs ORDER BY seq DESC LIMIT ?)",
                         (KEEP,))
            # A content-free wake-up on hq.briefs (R4): the phone fetches the brief itself.
            from .outbox import enqueue
            enqueue(conn, "brief", dedupe_key=f"brief:{brief.id}", profile=prof, ref_id=brief.id, now=at)
        return brief

    def list(self, *, limit: int = LIST_MAX) -> list[Brief]:
        n = max(1, min(int(limit), LIST_MAX))
        with self.store._conn() as conn:
            rows = conn.execute("SELECT * FROM briefs ORDER BY seq DESC LIMIT ?", (n,)).fetchall()
        return [_row(r) for r in rows]

    def get(self, brief_id: str) -> Optional[Brief]:
        if not BRIEF_ID_RE.match(brief_id or ""):
            return None
        with self.store._conn() as conn:
            row = conn.execute("SELECT * FROM briefs WHERE id = ?", (brief_id,)).fetchone()
        return _row(row) if row else None

    def count(self) -> int:
        with self.store._conn() as conn:
            return int(conn.execute("SELECT COUNT(*) FROM briefs").fetchone()[0])
