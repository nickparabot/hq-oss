"""The `state` CHECK widening: `orphaned` joins a closed literal set (same shape as `ref_type`).

The decision is read from the constraint **clause** as a value **set**, never from a substring — a
comment containing the word, a reordered list or mixed quotes must not decide whether the migration
has run. And the rebuild is derived from the stored DDL, because this table carries three triggers
that `DROP TABLE` removes: a rebuilt table without `task_questions_first_writer` would silently
accept a second answer.
"""
from __future__ import annotations

import sqlite3

import pytest

from hermes_hq_connector import questions_schema as QS


def _legacy_db(tmp_path) -> sqlite3.Connection:
    """A store with the PRE-orphaned DDL, built by removing the new value from the module's own."""
    legacy = QS.SCHEMA.replace("'cancelled', 'orphaned'", "'cancelled'")
    assert legacy != QS.SCHEMA
    conn = sqlite3.connect(tmp_path / "legacy.db")
    conn.executescript(legacy)
    conn.execute(
        "INSERT INTO task_questions (id, board, task_id, profile, state, created_at, parked_at,"
        " question, options, qtype, category, fingerprint) VALUES ('q1','default','t_1','linus',"
        "'open',1,1,'Ship it?','[\"go\"]','advisory','prod','fp1')")
    conn.commit()
    return conn


def test_the_value_set_decides_not_a_substring():
    sql = ("CREATE TABLE x (state TEXT NOT NULL CHECK (state IN ('pending_park', 'open', "
           "'answered', 'cancelled')) -- orphaned is mentioned in a comment\n)")
    assert QS.state_migration_state(sql) == "old"          # the comment does not move it
    with pytest.raises(ValueError):
        QS.state_migration_state(
            "CREATE TABLE x (state TEXT NOT NULL CHECK (state IN ('pending_park', 'weird')))")


def test_the_legacy_check_rejects_orphaned_and_the_migrated_one_accepts_it(tmp_path):
    conn = _legacy_db(tmp_path)
    assert QS.state_migration_pending(conn)
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute("UPDATE task_questions SET state = 'orphaned' WHERE id = 'q1'")
    conn.rollback()

    assert QS.migrate_state_check(conn, backup_dir=tmp_path / "bak") == "rebuilt"
    conn.execute("UPDATE task_questions SET state = 'orphaned' WHERE id = 'q1'")
    conn.commit()
    assert conn.execute("SELECT state FROM task_questions").fetchone()[0] == "orphaned"
    assert QS.migrate_state_check(conn) == "already"                 # idempotent
    assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    conn.close()


def test_the_rebuild_keeps_the_rows_the_indexes_and_the_triggers(tmp_path):
    conn = _legacy_db(tmp_path)
    before = conn.execute("SELECT COUNT(*) FROM task_questions").fetchone()[0]
    QS.migrate_state_check(conn, backup_dir=tmp_path / "bak")
    assert conn.execute("SELECT COUNT(*) FROM task_questions").fetchone()[0] == before
    names = {r[0] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type IN ('index','trigger') AND tbl_name='task_questions'"
        " AND name NOT LIKE 'sqlite_%'")}
    assert {"task_questions_task", "task_questions_state", "task_questions_finger",
            "task_questions_answered"} <= names
    assert {"task_questions_no_delete", "task_questions_immutable_u",
            "task_questions_first_writer"} <= names
    # the delete guard survived the rebuild, which is the whole reason the triggers are replayed
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute("DELETE FROM task_questions WHERE id = 'q1'")
    conn.rollback()


def test_an_open_caller_transaction_is_refused(tmp_path):
    conn = _legacy_db(tmp_path)
    conn.execute("BEGIN IMMEDIATE")
    with pytest.raises(RuntimeError, match="open transaction"):
        QS.migrate_state_check(conn, backup_dir=tmp_path / "bak")
    conn.rollback()
    conn.close()
