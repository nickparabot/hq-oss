"""Read-only view of Kanban cards, plus the two board writes the connector owns.

The ``kanban_task_blocked`` hook carries ``reason`` but not the block kind (feasibility section 4),
so the connector reads the task row. Every read here opens the board's SQLite file read-only
(``mode=ro``): the connector never runs the board migrations, and a missing board is simply empty.
Its board writes are ``post_decision_comment`` (C3) and ``unblock_task`` (1a: the HQ Inbox answer
resumes a parked card), both through Hermes' own ``kanban_db`` API and never raw SQL.
"""
from __future__ import annotations

import json
import logging
import sqlite3
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator, Optional

from .liveness import ENDED as _ENDED, UNREADABLE as _UNREADABLE, WAITING as _WAITING
from .liveness import note_unreadable

_log = logging.getLogger("hq_connector")


@dataclass(frozen=True)
class NeedsInput:
    board: str
    task_id: str
    title: str
    assignee: str
    reason: str
    blocked_at: int

    def as_dict(self) -> dict:
        return {"board": self.board, "task_id": self.task_id, "title": self.title,
                "assignee": self.assignee, "reason": self.reason, "blocked_at": self.blocked_at}


def _db_path(board: str) -> Optional[Path]:
    try:
        from hermes_cli import kanban_db
        return Path(kanban_db.kanban_db_path(board or None))
    except Exception as exc:  # pragma: no cover - pinned Hermes has it
        _log.debug("hq-connector: kanban path lookup failed: %s", type(exc).__name__)
        return None


def board_slugs() -> list[str]:
    try:
        from hermes_cli.kanban_db_boards import list_boards
        return [str(b.get("slug")) for b in list_boards(include_archived=False) if b.get("slug")]
    except Exception as exc:  # pragma: no cover - defensive
        _log.debug("hq-connector: list_boards failed: %s", type(exc).__name__)
        return ["default"]


@contextmanager
def _ro(board: str) -> Iterator[Optional[sqlite3.Connection]]:
    path = _db_path(board)
    if path is None or not path.is_file():
        yield None
        return
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=2.0)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


def task_block_kind(board: str, task_id: str) -> tuple[Optional[str], Optional[str]]:
    """``(status, block_kind)`` of one task, or ``(None, None)`` when it can't be read."""
    try:
        with _ro(board) as conn:
            if conn is None:
                return None, None
            row = conn.execute("SELECT status, block_kind FROM tasks WHERE id = ?", (task_id,)).fetchone()
    except sqlite3.Error as exc:
        _log.debug("hq-connector: task read failed: %s", type(exc).__name__)
        return None, None
    return (row["status"], row["block_kind"]) if row else (None, None)


#: ``task_wait_state`` answers, from ``liveness`` — one shared vocabulary for every source that feeds
#: the queue. Never a bool: "the card is not blocked" and "the board could not be read" must not
#: share a return value, or an error path resolves waits that are still live.
WAITING, ENDED, UNREADABLE = _WAITING, _ENDED, _UNREADABLE


def wait_states(board: str, task_ids: list[str]) -> dict[str, str]:
    """The tri-state for many cards on ONE board in ONE query.

    The queue is permanently long (70 rows on day one, 43 of them board cards), so liveness must not
    cost a board read per row: that is the shape that gets slow exactly when the queue is long, i.e.
    always. Every id asked about is in the result; a board that cannot be read answers ``UNREADABLE``
    for all of them rather than omitting the keys, because a caller must never read absence as
    "nothing is waiting".
    """
    ids = [str(t) for t in task_ids]
    if not ids:
        return {}
    try:
        with _ro(board) as conn:
            if conn is None:
                note_unreadable(f"board:{board}")
                return {t: UNREADABLE for t in ids}
            marks = ",".join("?" for _ in ids)
            rows = conn.execute(
                f"SELECT id, status, block_kind FROM tasks WHERE id IN ({marks})", ids).fetchall()
    except sqlite3.Error as exc:
        _log.debug("hq-connector: task wait-state read failed: %s", type(exc).__name__)
        note_unreadable(f"board:{board}")
        return {t: UNREADABLE for t in ids}
    waiting = {r["id"] for r in rows if r["status"] == "blocked" and r["block_kind"] == "needs_input"}
    return {t: (WAITING if t in waiting else ENDED) for t in ids}


def task_wait_state(board: str, task_id: str) -> str:
    """Is the card still blocked waiting on ``needs_input``? Three answers, not two.

    ``ENDED`` — the board read cleanly and the card is gone or no longer blocked waiting on us:
    nothing is waiting on this question, so it can be resolved as orphaned.
    ``UNREADABLE`` — the board could not be read at all (missing file, sqlite error). The caller
    must leave the row alone: a failed read returns the same empty answer as a clean one, and
    treating that as ``ENDED`` is a silent drop authored by an error path.
    """
    return wait_states(board, [task_id])[str(task_id)]


def is_open_needs_input(board: str, task_id: str) -> bool:
    status, kind = task_block_kind(board, task_id)
    return status == "blocked" and kind == "needs_input"


def _blocked_meta(conn: sqlite3.Connection, task_id: str) -> tuple[str, int]:
    row = conn.execute(
        "SELECT payload, created_at FROM task_events WHERE task_id = ? AND kind = 'blocked'"
        " ORDER BY id DESC LIMIT 1", (task_id,)).fetchone()
    if row is None:
        return "", 0
    reason = ""
    try:
        payload = json.loads(row["payload"] or "null")
        if isinstance(payload, dict) and isinstance(payload.get("reason"), str):
            reason = payload["reason"]
    except ValueError:
        pass
    return reason, int(row["created_at"])


def needs_input(boards: Optional[list[str]] = None, *, limit: int = 200) -> list[NeedsInput]:
    """Every card blocked with kind ``needs_input`` on every live board, oldest first."""
    out: list[NeedsInput] = []
    for board in boards if boards is not None else board_slugs():
        try:
            with _ro(board) as conn:
                if conn is None:
                    continue
                rows = conn.execute(
                    "SELECT id, title, assignee, created_at FROM tasks WHERE status = 'blocked'"
                    " AND block_kind = 'needs_input' ORDER BY created_at LIMIT ?", (limit,)).fetchall()
                for r in rows:
                    reason, blocked_at = _blocked_meta(conn, r["id"])
                    out.append(NeedsInput(board=board, task_id=r["id"], title=r["title"] or "",
                                          assignee=r["assignee"] or "", reason=reason,
                                          blocked_at=blocked_at or int(r["created_at"])))
        except sqlite3.Error as exc:
            _log.debug("hq-connector: needs_input read failed on a board: %s", type(exc).__name__)
    out.sort(key=lambda n: (n.blocked_at, n.board, n.task_id))
    return out[:limit]


def review_cards(boards: Optional[list[str]] = None, *, limit: int = 100) -> list[dict]:
    """Cards in ``review`` with their body and the last 20 comments (C3: PRs linked from review
    cards become merge asks, PRD 8.1 row 4). Read-only, like everything above."""
    out: list[dict] = []
    for board in boards if boards is not None else board_slugs():
        try:
            with _ro(board) as conn:
                if conn is None:
                    continue
                rows = conn.execute("SELECT id, title, body, assignee FROM tasks WHERE status = 'review'"
                                    " ORDER BY created_at LIMIT ?", (limit,)).fetchall()
                for r in rows:
                    comments = conn.execute("SELECT body FROM task_comments WHERE task_id = ?"
                                            " ORDER BY id DESC LIMIT 20", (r["id"],)).fetchall()
                    text = "\n".join([r["body"] or ""] + [c["body"] or "" for c in reversed(comments)])
                    out.append({"board": board, "task_id": r["id"], "title": r["title"] or "",
                                "assignee": r["assignee"] or "", "text": text[:200_000]})
        except sqlite3.Error as exc:
            _log.debug("hq-connector: review read failed on a board: %s", type(exc).__name__)
    return out


def post_decision_comment(board: str, task_id: str, body: str) -> bool:
    """Deliver an ask answer to the reviewing worker as a card comment, through Hermes' own Kanban
    API (``kanban_db.add_comment``; never raw SQL). The only board write the connector makes."""
    try:
        from hermes_cli import kanban_db as kb
        from hermes_cli.kanban_db_connect import connect
        conn = connect(board=board or None)
        try:
            kb.add_comment(conn, task_id, "hq", body)
        finally:
            conn.close()
        return True
    except Exception as exc:
        _log.warning("hq-connector: decision comment failed: %s", type(exc).__name__)
        return False


def unblock_task(board: str, task_id: str) -> bool:
    """Resume a parked/blocked card after its question was answered in HQ (1a, spec §4 step 5).

    Through ``kanban_db.unblock_task``, which is what the dispatcher and the CLI use. The connector
    is the only non-human caller allowed to do this: ``answer_question`` is not an agent tool and
    not a CLI verb (A1 condition 3).
    """
    try:
        from hermes_cli import kanban_db as kb
        from hermes_cli.kanban_db_connect import connect
        conn = connect(board=board or None)
        try:
            return bool(kb.unblock_task(conn, task_id))
        finally:
            conn.close()
    except Exception as exc:
        _log.warning("hq-connector: question unblock failed: %s", type(exc).__name__)
        return False
