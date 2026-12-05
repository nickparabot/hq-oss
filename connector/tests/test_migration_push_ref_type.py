"""C-6 migration tests: ``push_events.ref_type`` gains ``room`` (AC-RM11 lines 15 + the DDL gate).

SQLite cannot alter a CHECK, so the value is added by rebuilding the table — and a rebuild drops
the old table and, with it, ``dedupe_key UNIQUE`` and the three indexes. ``enqueue()`` is INSERT OR
IGNORE on that key, so losing the UNIQUE does not error: it silently stops deduping. These tests
assert the properties the rehearsal proved on the live copy, on fixtures built here:

* the trigger decides on the constraint's VALUE SET, not a substring of the DDL;
* the two mutations that break a substring match (a comment containing ``room``; a reformatted,
  reordered or re-quoted value list) both still migrate;
* an unrecognised value set refuses rather than guessing — and the expected set is pinned, so
  adding a value forces this file to be updated in the same commit;
* a populated table survives with identical counts, identical open-request population, five index
  objects, working dedupe, and a backup that is taken, asserted and then discarded;
* a second run is a no-op, and a fresh database is born with ``room`` in place.
"""
from __future__ import annotations

import sqlite3

import pytest

from hermes_hq_connector import schema as push_schema

#: The pre-C-6 DDL, frozen here on purpose: the migration runs against THIS, not against the
#: current ``schema.SCHEMA`` (which already accepts ``room`` and would prove nothing).
LEGACY_DDL = """
CREATE TABLE push_events (
    id                 TEXT PRIMARY KEY,
    kind               TEXT NOT NULL,
    channel            TEXT NOT NULL,
    priority           INTEGER NOT NULL CHECK (priority IN (0, 1)),
    profile            TEXT NOT NULL DEFAULT '',
    ref_type           TEXT NOT NULL CHECK (ref_type IN ('request', 'task', 'device', 'none')),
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
CREATE INDEX push_events_due ON push_events (state, next_attempt_at);
CREATE INDEX push_events_sent ON push_events (sent_at);
CREATE INDEX push_events_ref ON push_events (ref_type, ref_id);
"""

ROWS = [
    # id, kind, ref_type, ref_id, state, resolved_at
    ("e1", "approval", "request", "r1", "sent", 100),
    ("e2", "question", "request", "r2", "sent", 100),
    ("e3", "needs_input", "request", "r3", "no_targets", None),
    ("e4", "clarify", "request", "r4", "no_targets", None),
    ("e5", "device_paired", "device", "d1", "cancelled", 100),
    ("e6", "device_revoked", "device", "d2", "sent", 100),
    ("e7", "brief", "task", "t1", "sent", 100),
    ("e8", "sudo", "none", "", "sent", 100),
]


def _build(path, ddl=LEGACY_DDL, rows=ROWS):
    conn = sqlite3.connect(str(path))
    conn.executescript(ddl)
    for eid, kind, rtype, rid, state, resolved in rows:
        conn.execute(
            "INSERT INTO push_events (id, kind, channel, priority, ref_type, ref_id, dedupe_key,"
            " created_at, resolved_at, state, next_attempt_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (eid, kind, "hq.decisions", 0, rtype, rid, f"key-{eid}", 1, resolved, state, 2))
    conn.commit()
    return conn


def _counts(conn):
    return push_schema._counts(conn)


def _index_objects(conn):
    return sorted(r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='push_events'"))


def _unique_on_dedupe(conn):
    for row in conn.execute("PRAGMA index_list(push_events)"):
        name, unique = row[1], row[2]
        if unique and [r[2] for r in conn.execute(f"PRAGMA index_info({name})")] == ["dedupe_key"]:
            return name
    return None


def test_expected_value_set_is_pinned():
    """Anton's companion test: adding a ref_type value must force this file to change too.

    Pinned on both sides — the sets in the trigger and the set the DDL accepts — so a new value
    cannot make the migration refuse to run without a red test in the same commit.
    """
    assert push_schema.REF_TYPE_VALUES == frozenset({"request", "task", "device", "none", "room"})
    ddl = push_schema.SCHEMA.split("CREATE TABLE IF NOT EXISTS push_events", 1)[1]
    ddl = "CREATE TABLE push_events" + ddl.split(");", 1)[0] + ");"
    assert push_schema.ref_type_values(ddl) == push_schema.REF_TYPE_VALUES


@pytest.mark.parametrize("name,ddl,expected", [
    ("comment containing room, legacy values",
     LEGACY_DDL.replace("CREATE TABLE push_events",
                        "-- pending: room support (C-6)\nCREATE TABLE push_events"), "old"),
    ("reformatted, reordered, mixed quotes",
     LEGACY_DDL.replace("CHECK (ref_type IN ('request', 'task', 'device', 'none'))",
                        "CHECK (ref_type IN (\n        'none',\n        \"task\",\n"
                        "        'device',\n        'request'\n    ))"), "old"),
    ("unrelated value 'roomy'", LEGACY_DDL.replace("'none')", "'none', 'roomy')"), "REFUSE"),
    ("current values", LEGACY_DDL.replace("'none')", "'none', 'room')"), "new"),
])
def test_trigger_decides_on_the_value_set(tmp_path, name, ddl, expected):
    """The two mutations that break a substring match, plus the refusal and the no-op."""
    path = tmp_path / "m.db"
    path.write_text("")
    conn = _build(path, ddl=ddl, rows=[])
    stored = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='push_events'").fetchone()[0]
    conn.close()
    # A substring trigger would have said "new" for the comment case and refused the reformatted one.
    if expected == "REFUSE":
        with pytest.raises(ValueError):
            push_schema.migration_state(stored)
    else:
        assert push_schema.migration_state(stored) == expected, name


def test_populated_table_survives_the_rebuild(tmp_path):
    """The acceptance that matters: nothing moves that the queue depends on, dedupe still holds."""
    path = tmp_path / "hq.db"
    conn = _build(path)
    before = _counts(conn)
    before_idx = _index_objects(conn)
    assert len(before_idx) == 5
    assert len(before["open"]) == 2
    with pytest.raises(sqlite3.IntegrityError):  # the legacy CHECK is the reason we migrate
        conn.execute("INSERT INTO push_events (id, kind, channel, priority, ref_type, ref_id,"
                     " dedupe_key, created_at, state, next_attempt_at) VALUES"
                     " ('x','room_approval','hq.decisions.urgent',1,'room','r', 'key-x',1,'pending',2)")
    conn.rollback()  # the rejected write leaves its transaction open; the migration refuses those

    backup_dir = tmp_path / "hq-migrations"
    assert push_schema.migrate_push_ref_type(conn, backup_dir=backup_dir) == "rebuilt"

    after = _counts(conn)
    assert after["by_state"] == before["by_state"]
    assert after["by_ref"] == before["by_ref"]
    assert (after["rows"], after["keys"]) == (before["rows"], before["keys"])
    assert after["open"] == before["open"]                    # the anchor population, unchanged
    assert len(_index_objects(conn)) == 5                     # incl. both auto-indexes
    assert _unique_on_dedupe(conn)                            # dedupe_key UNIQUE survived
    assert conn.execute("PRAGMA user_version").fetchone()[0] == 1

    # dedupe still enforces, and the new value now inserts
    n0 = conn.execute("SELECT COUNT(*) FROM push_events").fetchone()[0]
    conn.execute("INSERT OR IGNORE INTO push_events (id, kind, channel, priority, ref_type, ref_id,"
                 " dedupe_key, created_at, state, next_attempt_at) VALUES"
                 " ('dup','brief','hq.alerts',0,'none','', 'key-e1',1,'pending',2)")
    assert conn.execute("SELECT COUNT(*) FROM push_events").fetchone()[0] == n0
    conn.execute("INSERT INTO push_events (id, kind, channel, priority, ref_type, ref_id,"
                 " dedupe_key, created_at, state, next_attempt_at) VALUES"
                 " ('room-1','room_approval','hq.decisions.urgent',1,'room','room-1','key-room-1',"
                 " 1,'pending',2)")
    assert conn.execute("SELECT COUNT(*) FROM push_events WHERE ref_type='room'").fetchone()[0] == 1
    conn.close()

    # the backup answered its question and is gone; a copy lives as long as the question it answers
    assert not backup_dir.exists() or not list(backup_dir.iterdir())

    # second run is a no-op
    conn = sqlite3.connect(str(path))
    assert push_schema.migrate_push_ref_type(conn, backup_dir=backup_dir) == "already"
    conn.close()


def test_open_caller_transaction_is_refused_not_committed(tmp_path):
    """Anton's assertion: a migration never commits work it did not open.

    The rebuild needs its own ``BEGIN IMMEDIATE``, which cannot nest, so an open caller
    transaction is refused loudly — and the caller's transaction, and their uncommitted row,
    are exactly as they were.
    """
    path = tmp_path / "hq.db"
    conn = _build(path)
    conn.execute("INSERT INTO push_events (id, kind, channel, priority, ref_type, ref_id,"
                 " dedupe_key, created_at, state, next_attempt_at) VALUES"
                 " ('unfinished','brief','hq.alerts',0,'none','','key-unfinished',1,'pending',2)")
    assert conn.in_transaction is True

    with pytest.raises(RuntimeError, match="open transaction"):
        push_schema.migrate_push_ref_type(conn, backup_dir=tmp_path / "hq-migrations")

    # nothing was committed, nothing was taken, and the legacy CHECK is still in place
    assert conn.in_transaction is True
    other = sqlite3.connect(str(path))
    assert other.execute("SELECT COUNT(*) FROM push_events WHERE id='unfinished'").fetchone()[0] == 0
    other.close()
    assert push_schema.migration_pending(conn) is True
    assert not (tmp_path / "hq-migrations").exists()

    # the caller's rollback still works, and the migration runs once the transaction is settled
    conn.rollback()
    assert conn.execute("SELECT COUNT(*) FROM push_events WHERE id='unfinished'").fetchone()[0] == 0
    assert push_schema.migrate_push_ref_type(conn, backup_dir=tmp_path / "hq-migrations") == "rebuilt"
    assert conn.in_transaction is False       # the migration opened and closed its own
    conn.close()


def test_fresh_database_needs_no_migration(tmp_path):
    """A database created from the current schema accepts room immediately and is never rebuilt."""
    path = tmp_path / "fresh.db"
    conn = sqlite3.connect(str(path))
    conn.executescript(push_schema.SCHEMA)
    assert push_schema.migration_pending(conn) is False
    assert push_schema.migrate_push_ref_type(conn, backup_dir=tmp_path / "b") == "already"
    conn.execute("INSERT INTO push_events (id, kind, channel, priority, ref_type, ref_id,"
                 " dedupe_key, created_at, state, next_attempt_at) VALUES"
                 " ('room-1','room_clarify','hq.decisions',0,'room','room-1','k',1,'pending',2)")
    conn.commit()
    conn.close()
