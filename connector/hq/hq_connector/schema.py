"""SQLite schema for C2 (PRD S7): the push outbox, push registrations and the decision log.

Lives in the same ``<root>/hq/hq.db`` as the device table (WAL, 0600), so a device revoke and
the removal of its push registration are one transaction, and every process that runs a hook
(dashboard, gateway, Kanban workers, cron, CLI) writes the same outbox.

Content rule (R4, SR-14): ``push_events`` holds ids and coordinates only. No prompt, command,
question, task title or reason is ever written here; ``/events/<e>`` reads the live item when the
phone asks for it over device-authenticated TLS.

Decision records (AC-26) are append-only. That is enforced by triggers, so no code path (ours,
a later refactor, or a hand-run ``sqlite3``) can UPDATE or DELETE a record without dropping the
trigger first.
"""
from __future__ import annotations

SCHEMA = """
CREATE TABLE IF NOT EXISTS push_events (
    id                 TEXT PRIMARY KEY,
    kind               TEXT NOT NULL,
    channel            TEXT NOT NULL,
    priority           INTEGER NOT NULL CHECK (priority IN (0, 1)),
    profile            TEXT NOT NULL DEFAULT '',
    ref_type           TEXT NOT NULL CHECK (ref_type IN ('request', 'task', 'device', 'none', 'room')),
    ref_id             TEXT NOT NULL DEFAULT '',
    session_id         TEXT NOT NULL DEFAULT '',
    board              TEXT NOT NULL DEFAULT '',
    dedupe_key         TEXT NOT NULL UNIQUE,
    created_at         INTEGER NOT NULL,
    resolved_at        INTEGER,
    resolution         TEXT NOT NULL DEFAULT '',
    state              TEXT NOT NULL CHECK (state IN
                         ('pending', 'sent', 'no_targets', 'cancelled', 'expired', 'failed')),
    attempts           INTEGER NOT NULL DEFAULT 0,
    next_attempt_at    INTEGER NOT NULL,
    sent_at            INTEGER,
    delivered_priority INTEGER,
    silenced           INTEGER NOT NULL DEFAULT 0,
    rolled_up          INTEGER NOT NULL DEFAULT 0,
    sent_count         INTEGER NOT NULL DEFAULT 0,
    failed_count       INTEGER NOT NULL DEFAULT 0,
    last_error         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS push_events_due ON push_events (state, next_attempt_at);
CREATE INDEX IF NOT EXISTS push_events_sent ON push_events (sent_at);
CREATE INDEX IF NOT EXISTS push_events_ref ON push_events (ref_type, ref_id);

CREATE TABLE IF NOT EXISTS push_registrations (
    device_id   TEXT PRIMARY KEY,
    token       TEXT NOT NULL,
    platform    TEXT NOT NULL CHECK (platform IN ('fcm', 'apns')),
    channels    TEXT NOT NULL,
    state       TEXT NOT NULL CHECK (state IN ('pending', 'registered', 'pruned', 'unavailable', 'rejected')),
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    synced_at   INTEGER,
    last_error  TEXT NOT NULL DEFAULT ''
);
-- Tokens the relay must forget (device revoked, token replaced, push turned off).
CREATE TABLE IF NOT EXISTS push_tombstones (
    token      TEXT PRIMARY KEY,
    queued_at  INTEGER NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS decisions (
    seq               INTEGER PRIMARY KEY AUTOINCREMENT,
    id                TEXT NOT NULL UNIQUE,
    backend_id        TEXT NOT NULL,
    device_id         TEXT NOT NULL,
    owner_label       TEXT NOT NULL,
    client_ref        TEXT NOT NULL,
    item_kind         TEXT NOT NULL,
    item_ref          TEXT NOT NULL,
    profile           TEXT NOT NULL DEFAULT '',
    question_snapshot TEXT NOT NULL,
    options_snapshot  TEXT NOT NULL,
    recommended       TEXT,
    chosen            TEXT NOT NULL,
    free_text         TEXT,
    decided_at        INTEGER NOT NULL,
    surface           TEXT NOT NULL DEFAULT 'hq',
    UNIQUE (device_id, client_ref)
);
CREATE INDEX IF NOT EXISTS decisions_filter ON decisions (profile, item_kind, seq);
CREATE TABLE IF NOT EXISTS decision_deliveries (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    decision_id  TEXT NOT NULL REFERENCES decisions (id),
    result       TEXT NOT NULL CHECK (result IN ('ok', 'superseded', 'expired', 'failed')),
    reason       TEXT NOT NULL DEFAULT '',
    device_id    TEXT NOT NULL,
    recorded_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS decision_deliveries_by_decision ON decision_deliveries (decision_id, seq);
CREATE TRIGGER IF NOT EXISTS decisions_append_only_u BEFORE UPDATE ON decisions
BEGIN SELECT RAISE(ABORT, 'decision records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS decisions_append_only_d BEFORE DELETE ON decisions
BEGIN SELECT RAISE(ABORT, 'decision records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS decision_deliveries_append_only_u BEFORE UPDATE ON decision_deliveries
BEGIN SELECT RAISE(ABORT, 'decision records are append-only'); END;
CREATE TRIGGER IF NOT EXISTS decision_deliveries_append_only_d BEFORE DELETE ON decision_deliveries
BEGIN SELECT RAISE(ABORT, 'decision records are append-only'); END;

-- C3: merge and deploy asks (PRD 8.1 rows 4-5, 8.4). An ask is what an agent wants a human to
-- decide; the answer is a DECISION delivered back to that agent, which runs its own gate (R6).
-- Both tables are append-only: the state of an ask is its last ask_events row.
CREATE TABLE IF NOT EXISTS asks (
    seq            INTEGER PRIMARY KEY AUTOINCREMENT,
    id             TEXT NOT NULL UNIQUE,
    kind           TEXT NOT NULL CHECK (kind IN ('merge', 'deploy')),
    source         TEXT NOT NULL CHECK (source IN ('agent', 'kanban')),
    dedupe_key     TEXT NOT NULL UNIQUE,
    profile        TEXT NOT NULL DEFAULT '',
    board          TEXT NOT NULL DEFAULT '',
    task_id        TEXT NOT NULL DEFAULT '',
    repo           TEXT NOT NULL DEFAULT '',
    pr_number      INTEGER,
    head_sha       TEXT NOT NULL DEFAULT '',
    app            TEXT NOT NULL DEFAULT '',
    environment    TEXT NOT NULL DEFAULT '',
    commit_sha     TEXT NOT NULL DEFAULT '',
    title          TEXT NOT NULL DEFAULT '',
    reason         TEXT NOT NULL DEFAULT '',
    recommended    TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    expires_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ask_events (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    ask_id       TEXT NOT NULL REFERENCES asks (id),
    type         TEXT NOT NULL CHECK (type IN ('answered', 'agent_done', 'agent_declined', 'withdrawn')),
    answer       TEXT NOT NULL DEFAULT '',
    text         TEXT NOT NULL DEFAULT '',
    sha          TEXT NOT NULL DEFAULT '',  -- answered: the head/commit the human had on screen
    decision_id  TEXT NOT NULL DEFAULT '',
    device_id    TEXT NOT NULL DEFAULT '',
    owner_label  TEXT NOT NULL DEFAULT '',
    at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ask_events_by_ask ON ask_events (ask_id, seq);
CREATE INDEX IF NOT EXISTS ask_events_by_decision ON ask_events (decision_id);
CREATE TRIGGER IF NOT EXISTS asks_append_only_u BEFORE UPDATE ON asks
BEGIN SELECT RAISE(ABORT, 'asks are append-only'); END;
CREATE TRIGGER IF NOT EXISTS asks_append_only_d BEFORE DELETE ON asks
BEGIN SELECT RAISE(ABORT, 'asks are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ask_events_append_only_u BEFORE UPDATE ON ask_events
BEGIN SELECT RAISE(ABORT, 'asks are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ask_events_append_only_d BEFORE DELETE ON ask_events
BEGIN SELECT RAISE(ABORT, 'asks are append-only'); END;
-- C-6: the wait->room link. One fact, written by the observer that sees the room, read at render
-- through the row's own ``resolved_at IS NULL`` predicate — so correctness is the join and not a
-- reap: a sweep deleting links cannot change a render, and an orphan link (written before its row
-- exists, the observer and the plain hook being unordered processes) simply never surfaces.
CREATE TABLE IF NOT EXISTS wait_rooms (
    request_id TEXT PRIMARY KEY,
    room_id    TEXT NOT NULL,
    linked_at  INTEGER NOT NULL
);
"""


# ---- ref_type migration (C-6) ---------------------------------------------------------
# SQLite cannot alter a CHECK, so adding a ref_type value means rebuilding the table. The
# rebuild drops the old table and, with it, the `dedupe_key UNIQUE` and the three indexes:
# `enqueue()` is INSERT OR IGNORE on that key, so a rebuild that forgets the UNIQUE leaves
# dedupe silently broken (the same event enqueued repeatedly). Everything dropped is
# recreated here, and the result is asserted before the backup is discarded.

import re as _re
from pathlib import Path as _Path

#: The values this module's DDL accepts. Pinned by a test, so adding one forces the migration
#: trigger to be updated in the same commit rather than hard-failing inside a window.
REF_TYPE_VALUES = frozenset({"request", "task", "device", "none", "room"})
_LEGACY_REF_TYPE_VALUES = frozenset({"request", "task", "device", "none"})
_REF_TYPE_CLAUSE = _re.compile(
    r"ref_type\s+TEXT\s+NOT\s+NULL\s+CHECK\s*\(\s*ref_type\s+IN\s*\(([^)]*)\)\s*\)", _re.IGNORECASE)
_PUSH_INDEXES = (("push_events_due", "(state, next_attempt_at)"),
                 ("push_events_sent", "(sent_at)"),
                 ("push_events_ref", "(ref_type, ref_id)"))


def ref_type_values(ddl: str) -> frozenset:
    """The VALUES of the ``ref_type`` constraint, as a set.

    Parsed from the constraint clause alone — never from a substring of the whole DDL. A comment
    containing ``room``, a ``room_id`` column or a ``'roomy'`` value must not move this, and
    whitespace, line breaks, a reordered list or mixed quotes must not either: only the set of
    accepted values decides whether the migration has already run.
    """
    m = _REF_TYPE_CLAUSE.search(ddl)
    if not m:
        raise ValueError("no ref_type CHECK clause in this DDL; refusing to guess")
    return frozenset(v.strip().strip("'\"").lower() for v in m.group(1).split(",") if v.strip())


def migration_state(ddl: str) -> str:
    """``"old"`` (rebuild needed), ``"new"`` (already migrated) or raise on anything unknown."""
    values = ref_type_values(ddl)
    if values == REF_TYPE_VALUES:
        return "new"
    if values == _LEGACY_REF_TYPE_VALUES:
        return "old"
    raise ValueError(f"unrecognised ref_type values {sorted(values)}; refusing to guess")


def migration_pending(conn) -> bool:
    """True when ``conn`` still has the pre-C-6 ``ref_type`` constraint. Never raises on a
    missing table (a fresh database gets the current DDL and has nothing to migrate)."""
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='push_events'").fetchone()
    if row is None or not row[0]:
        return False
    return migration_state(row[0]) == "old"


def wait_rooms_present(conn) -> bool:
    """Whether the C-6 wait->room link table exists.

    Created by the schema script rather than by either rebuild, so neither DDL clause covers it — and
    its absence has no symptom: ``link_room`` sits inside a ``try`` that logs and returns, so every
    room wait would quietly render as a plain session-shaped row, with no room target, no room label
    and no error anywhere. Reported as state, never inferred from the hook being registered.
    """
    row = conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='wait_rooms'").fetchone()
    return row is not None


def _db_path(conn) -> str:
    """The ``main`` database's file path, for the backup connection."""
    for _seq, name, path in conn.execute("PRAGMA database_list"):
        if name == "main" and path:
            return path
    raise RuntimeError("no main database file on this connection")


def _backup(db_path, backup_dir, label: str = "pre-c6") -> _Path:
    """Consistent copy via ``VACUUM INTO`` on its **own** connection — never ``cp``, which omits the
    WAL tail and restores a database silently missing its newest events (the newest needs-you rows
    and the dedupe keys).

    A separate connection is what keeps the caller's transaction untouched: ``VACUUM INTO`` cannot
    run inside a transaction, and a migration must never commit work it did not open. In WAL mode
    this reads committed state, which is what a pre-migration copy has to be.
    """
    import os
    import sqlite3
    directory = _Path(backup_dir)
    directory.mkdir(parents=True, exist_ok=True)
    os.chmod(directory, 0o700)
    path = directory / f"hq-{label}-{int(__import__('time').time())}.db"
    src = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        src.execute("VACUUM INTO ?", (str(path),))
    finally:
        src.close()
    os.chmod(path, 0o600)
    return path


def _counts(conn) -> dict:
    by_state = dict(conn.execute("SELECT state, COUNT(*) FROM push_events GROUP BY state"))
    by_ref = dict(conn.execute("SELECT ref_type, COUNT(*) FROM push_events GROUP BY ref_type"))
    row = conn.execute("SELECT COUNT(*), COUNT(DISTINCT dedupe_key) FROM push_events").fetchone()
    open_ids = [r[0] for r in conn.execute(
        "SELECT id FROM push_events WHERE ref_type = 'request' AND resolved_at IS NULL ORDER BY id")]
    return {"by_state": by_state, "by_ref": by_ref, "rows": row[0], "keys": row[1],
            "open": open_ids}


def migrate_push_ref_type(conn, backup_dir=None) -> str:
    """Add ``room`` to the ``push_events.ref_type`` CHECK. Returns ``"already"`` or ``"rebuilt"``.

    Transactional: the database holds either the old table or the new one, never a half state. A
    consistent backup is taken first and opened read-only, the rebuild is asserted against it
    (counts per state, per ``ref_type`` and the open-request population), and the backup is only
    discarded once those assertions pass — a copy lives exactly as long as the question it answers.
    """
    row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='push_events'").fetchone()
    if row is None or not row[0]:
        return "already"
    ddl = row[0]
    if migration_state(ddl) == "new":
        return "already"

    before = _counts(conn)
    if conn.in_transaction:
        # Never commit work this migration did not open: that turns a caller's "not decided yet"
        # into "durably done" and makes their rollback a no-op. The rebuild needs its own
        # BEGIN IMMEDIATE, which cannot nest, so an open caller transaction is refused loudly
        # rather than accommodated — the same posture as the trigger's refuse-don't-guess.
        raise RuntimeError(
            "refusing to migrate push_events.ref_type: the caller holds an open transaction "
            "(the rebuild needs its own). Call this at open, or commit first.")
    backup = _backup(_db_path(conn), backup_dir) if backup_dir else None
    if backup is not None:
        import sqlite3
        check = sqlite3.connect(f"file:{backup}?mode=ro", uri=True)
        try:
            if _counts(check) != before:
                raise RuntimeError(f"backup {backup} does not match the live table; refusing")
        finally:
            check.close()

    new_ddl = _REF_TYPE_CLAUSE.sub(
        "ref_type           TEXT NOT NULL CHECK (ref_type IN "
        "('request', 'task', 'device', 'none', 'room'))", ddl, count=1)
    if new_ddl == ddl:
        raise RuntimeError("ref_type clause not rewritten; refusing to rebuild")
    new_ddl = new_ddl.replace("CREATE TABLE push_events", "CREATE TABLE push_events_new", 1)
    cols = [r[1] for r in conn.execute("PRAGMA table_info(push_events)")]
    collist = ", ".join(cols)
    try:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(new_ddl)
        conn.execute(f"INSERT INTO push_events_new ({collist}) SELECT {collist} FROM push_events")
        conn.execute("DROP TABLE push_events")
        conn.execute("ALTER TABLE push_events_new RENAME TO push_events")
        for name, spec in _PUSH_INDEXES:
            conn.execute(f"CREATE INDEX IF NOT EXISTS {name} ON push_events {spec}")
        conn.execute("PRAGMA user_version = 1")
        after = _counts(conn)
        if after != before:
            raise RuntimeError(f"rebuild moved the table: {before} -> {after}")
        if conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError("integrity_check failed after the rebuild")
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    if backup is not None:
        backup.unlink()  # its question is answered by the assertions above
    return "rebuilt"
