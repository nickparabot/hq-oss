"""``task_questions`` in ``hq.db`` (Phase 1a, spec §4; PR #245 §0.2 and §0.3).

A blocking question from a Kanban worker: the card is parked with ``kanban_schedule`` and the
question is answered only by an HQ Inbox tap (A1 condition 3). The table lives in the connector's
own database, next to ``asks`` and (later) ``question_escalations``, so one DB covers every board
and the connector never touches ``kanban.db``'s schema (K1 = NO, PR #248).

Integrity rules, enforced by triggers so no code path and no hand-run ``sqlite3`` can break them:

* a row is never deleted (the reconciliation in ``questions.py`` reads them all);
* the question, its options, its fingerprint and ``created_at`` are immutable;
* an answer, once written, is never overwritten (first writer wins, A1 condition 1/4).

There is deliberately no ``verified`` default of 1: Phase 1a answers are unsigned and every read
path labels them ``answered via HQ (unsigned, pre-1-sec)``.
"""
from __future__ import annotations

SCHEMA = """
CREATE TABLE IF NOT EXISTS task_questions (
    seq                  INTEGER PRIMARY KEY AUTOINCREMENT,
    id                   TEXT NOT NULL UNIQUE,
    board                TEXT NOT NULL,
    task_id              TEXT NOT NULL,
    -- P1-6: identity is set from the worker's own environment, never from tool arguments.
    profile              TEXT NOT NULL DEFAULT '',
    agent                TEXT NOT NULL DEFAULT '',
    session_id           TEXT NOT NULL DEFAULT '',
    run_id               TEXT NOT NULL DEFAULT '',
    category             TEXT NOT NULL,
    qtype                TEXT NOT NULL CHECK (qtype IN ('advisory', 'blocking')),
    category_blocking    INTEGER NOT NULL DEFAULT 1,
    blocking_reason      TEXT NOT NULL DEFAULT '',
    question             TEXT NOT NULL,
    options              TEXT NOT NULL DEFAULT '[]',
    recommended          TEXT,
    allow_fact           INTEGER NOT NULL DEFAULT 1,
    checkpoint           TEXT NOT NULL DEFAULT '',
    checkpoint_sha       TEXT NOT NULL DEFAULT '',
    checkpoint_kind      TEXT NOT NULL DEFAULT 'text',
    brief_json           TEXT NOT NULL DEFAULT '{}',
    fingerprint          TEXT NOT NULL,
    state                TEXT NOT NULL CHECK (state IN ('pending_park', 'open', 'answered', 'cancelled', 'orphaned')),
    created_at           INTEGER NOT NULL,
    parked_at            INTEGER,
    answered_at          INTEGER,
    answer               TEXT,
    answer_kind          TEXT CHECK (answer_kind IN ('option', 'fact', NULL)),
    free_text            TEXT,
    verified             INTEGER NOT NULL DEFAULT 0,
    answer_decision_id   TEXT NOT NULL DEFAULT '',
    answered_by          TEXT NOT NULL DEFAULT '',
    owner_label          TEXT NOT NULL DEFAULT '',
    resumed_run_id       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS task_questions_task ON task_questions (board, task_id, seq);
CREATE INDEX IF NOT EXISTS task_questions_state ON task_questions (state, parked_at);
CREATE INDEX IF NOT EXISTS task_questions_finger ON task_questions (board, task_id, fingerprint, seq);
CREATE INDEX IF NOT EXISTS task_questions_answered ON task_questions (state, answered_at);

CREATE TRIGGER IF NOT EXISTS task_questions_no_delete BEFORE DELETE ON task_questions
BEGIN SELECT RAISE(ABORT, 'task questions are never deleted'); END;

CREATE TRIGGER IF NOT EXISTS task_questions_immutable_u BEFORE UPDATE ON task_questions
WHEN NEW.question IS NOT OLD.question
  OR NEW.options IS NOT OLD.options
  OR NEW.fingerprint IS NOT OLD.fingerprint
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.board IS NOT OLD.board
  OR NEW.task_id IS NOT OLD.task_id
BEGIN SELECT RAISE(ABORT, 'a task question is immutable'); END;

-- First writer wins: an answered row's answer can never change again (A1 condition 1/4).
CREATE TRIGGER IF NOT EXISTS task_questions_first_writer BEFORE UPDATE ON task_questions
WHEN OLD.answer IS NOT NULL
 AND (NEW.answer IS NOT OLD.answer OR NEW.answer_kind IS NOT OLD.answer_kind
      OR NEW.answered_at IS NOT OLD.answered_at OR NEW.answered_by IS NOT OLD.answered_by)
BEGIN SELECT RAISE(ABORT, 'a task question answer is write-once'); END;
"""

# Columns added after the first release. ``CREATE TABLE IF NOT EXISTS`` never alters an existing
# table, so every later column is also listed here and added by ``migrate``.
_ADDED = (
    ("resumed_run_id", "TEXT NOT NULL DEFAULT ''"),
)


def migrate(conn) -> None:
    have = {row[1] for row in conn.execute("PRAGMA table_info(task_questions)")}
    for name, decl in _ADDED:
        if name not in have:
            conn.execute(f"ALTER TABLE task_questions ADD COLUMN {name} {decl}")


# ---- state CHECK migration ----------------------------------------------------------------------
# ``orphaned`` is connector-authored: the wait ended on a board we could read, so nothing upstream
# wrote an outcome. Adding a value to the CHECK widens a closed literal set, which is exactly the
# `push_events.ref_type` migration's shape one table over — and the same rule applies: the decision
# is read from the constraint CLAUSE as a value SET, never from a substring of the DDL, because a
# comment containing the word, a reordered list or mixed quotes must not decide anything.

import re as _re

STATE_VALUES = frozenset({"pending_park", "open", "answered", "cancelled", "orphaned"})
_LEGACY_STATE_VALUES = frozenset({"pending_park", "open", "answered", "cancelled"})
_STATE_CLAUSE = _re.compile(
    r"state\s+TEXT\s+NOT\s+NULL\s+CHECK\s*\(\s*state\s+IN\s*\(([^)]*)\)\s*\)",
    _re.IGNORECASE)
_QUESTIONS_INDEXES = (
    ("task_questions_task", "(board, task_id, seq)"),
    ("task_questions_state", "(state, parked_at)"),
    ("task_questions_finger", "(board, task_id, fingerprint, seq)"),
    ("task_questions_answered", "(state, answered_at)"),
)


def state_values(ddl: str) -> frozenset:
    """The VALUES of the ``state`` constraint, as a set — from the clause alone."""
    m = _STATE_CLAUSE.search(ddl)
    if not m:
        raise ValueError("no state CHECK clause in this DDL; refusing to guess")
    return frozenset(v.strip().strip("'\"").lower() for v in m.group(1).split(",") if v.strip())


def state_migration_state(ddl: str) -> str:
    """``"old"`` (rebuild needed), ``"new"``, or raise on anything unrecognised."""
    values = state_values(ddl)
    if values == STATE_VALUES:
        return "new"
    if values == _LEGACY_STATE_VALUES:
        return "old"
    raise ValueError(f"unrecognised task_questions state values {sorted(values)}; refusing to guess")


def state_migration_pending(conn) -> bool:
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='task_questions'").fetchone()
    if row is None or not row[0]:
        return False
    return state_migration_state(row[0]) == "old"


def _question_counts(conn) -> dict:
    by_state = dict(conn.execute("SELECT state, COUNT(*) FROM task_questions GROUP BY state"))
    rows = conn.execute("SELECT COUNT(*) FROM task_questions").fetchone()[0]
    ids = [r[0] for r in conn.execute("SELECT id FROM task_questions ORDER BY seq")]
    return {"by_state": by_state, "rows": rows, "ids": ids}


def migrate_state_check(conn, backup_dir=None) -> str:
    """Add ``orphaned`` to ``task_questions.state``. Returns ``"already"`` or ``"rebuilt"``.

    The rebuild DDL is derived from the STORED ``sqlite_master`` text, so it cannot miss a column the
    file's own DDL would have to be hand-copied into — and the table's three triggers are replayed
    from the same place, because ``DROP TABLE`` removes them and a rebuilt table without
    ``task_questions_first_writer`` would silently accept a second answer.
    """
    import sqlite3
    from .schema import _backup, _db_path

    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='task_questions'").fetchone()
    if row is None or not row[0]:
        return "already"
    ddl = row[0]
    if state_migration_state(ddl) == "new":
        return "already"

    before = _question_counts(conn)
    if conn.in_transaction:
        raise RuntimeError(
            "refusing to migrate task_questions.state: the caller holds an open transaction "
            "(the rebuild needs its own). Call this at open, or commit first.")
    # Filter on the value in Python, never with `AND sql` in SQL: SQLite converts a TEXT value in a
    # boolean context numerically, and a CREATE TRIGGER string has no leading digits, so `AND sql`
    # is silently FALSE and every trigger is dropped by the rebuild.
    triggers = [r[0] for r in conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='trigger' AND tbl_name='task_questions'")
        if r[0]]
    backup = _backup(_db_path(conn), backup_dir, label="pre-orphaned") if backup_dir else None
    if backup is not None:
        check = sqlite3.connect(f"file:{backup}?mode=ro", uri=True)
        try:
            if _question_counts(check) != before:
                raise RuntimeError(f"backup {backup} does not match the live table; refusing")
        finally:
            check.close()

    new_ddl = _STATE_CLAUSE.sub(
        "state                TEXT NOT NULL CHECK (state IN "
        "('pending_park', 'open', 'answered', 'cancelled', 'orphaned'))", ddl, count=1)
    if new_ddl == ddl:
        raise RuntimeError("state clause not rewritten; refusing to rebuild")
    new_ddl = new_ddl.replace("CREATE TABLE task_questions", "CREATE TABLE task_questions_new", 1)
    cols = [r[1] for r in conn.execute("PRAGMA table_info(task_questions)")]
    collist = ", ".join(cols)
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(new_ddl)
        conn.execute(
            f"INSERT INTO task_questions_new ({collist}) SELECT {collist} FROM task_questions")
        conn.execute("DROP TABLE task_questions")
        conn.execute("ALTER TABLE task_questions_new RENAME TO task_questions")
        for name, spec in _QUESTIONS_INDEXES:
            conn.execute(f"CREATE INDEX IF NOT EXISTS {name} ON task_questions {spec}")
        for trigger in triggers:
            conn.execute(trigger)
        after = _question_counts(conn)
        if after != before:
            raise RuntimeError(f"rebuild moved the table: {before} -> {after}")
        if conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError("integrity_check failed after the rebuild")
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    if backup is not None:
        backup.unlink()
    return "rebuilt"
