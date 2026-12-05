"""C-6: the room needs-you kinds and the state that says whether they can reach the queue.

Two properties, both about a failure that presents as silence:

* the room kinds carry ``ref_type="room"``, so the phone badges the ROOM row rather than a chat
  row, and they sit in the same classes as their one-to-one counterparts (urgent/T1 for an
  approval, decisions/T0 for a clarify);
* ``features.rooms`` reports whether the room legs are wired and whether the migration has run,
  from the same state the legs check — so "no rows" is never mistaken for "nothing needs you".
  ``DECISION_KINDS`` is pinned as a literal: the moment the room kinds join the queue count, this
  file has to change too, which is what keeps the badge and the count moving together (AC-RM10).
"""
from __future__ import annotations

import sqlite3
import time

import pytest

from hermes_hq_connector import rooms_flag, rooms_status
from hermes_hq_connector.hooks import HOOK_NAMES
from hermes_hq_connector.outbox import (CHANNEL_DECISIONS, CHANNEL_URGENT, DECISION_KINDS, KINDS,
                                         ROOM_KINDS, Outbox)


def test_room_kinds_are_shaped_like_their_counterparts():
    assert ROOM_KINDS == {"room_approval", "room_clarify"}
    approval, clarify = KINDS["room_approval"], KINDS["room_clarify"]
    assert (approval.channel, approval.priority, approval.tier, approval.ref_type) == (
        CHANNEL_URGENT, 1, "T1", "room")          # same class as `approval`
    assert (clarify.channel, clarify.priority, clarify.tier, clarify.ref_type) == (
        CHANNEL_DECISIONS, 0, "T0", "room")       # same class as `clarify`
    # a room event must not badge a chat row: the ref_type is what the phone reads
    assert approval.ref_type == clarify.ref_type == "room"


def test_decision_kinds_is_pinned():
    """The queue literal, extended with the room kinds in the same commit as the count.

    While the room kinds are not in this set they are not counted, so this literal is the guard
    against a badge that moves while the queue count does not (AC-RM10).
    """
    assert DECISION_KINDS == frozenset({"approval", "sudo", "clarify", "needs_input", "question",
                                        "merge_ask", "deploy_ask"})


def test_rooms_flag_reports_the_reason_not_just_no():
    assert rooms_flag(True, True) == {"needs_you": False, "reason": "migration_pending"}
    assert rooms_flag(False, False) == {"needs_you": False, "reason": "not_wired"}
    assert rooms_flag(False, True) == {"needs_you": True, "reason": "on"}


def test_rooms_status_says_wired_once_the_hook_is_registered():
    """C-6: the room leg has a writer, so a declared room kind can now reach the queue.

    The hook being in ``HOOK_NAMES`` is the whole claim: ``rooms_status()`` reads the registered
    names, not the declared kinds, so "on" means something enqueues. ``rooms_flag`` still gates on
    the migration — a store whose ``ref_type`` CHECK has not been widened cannot take a room row.
    """
    assert "on_room_member_activity" in HOOK_NAMES
    assert rooms_flag(False, True) == {"needs_you": True, "reason": "on"}
    assert rooms_flag(True, True) == {"needs_you": False, "reason": "migration_pending"}


def test_rooms_status_reads_the_link_table_not_only_the_hook(store, monkeypatch):
    """Anton's third DDL clause, as state rather than as a checklist item.

    ``link_room`` sits inside a ``try`` that logs and returns, so a missing or un-creatable
    ``wait_rooms`` degrades every room wait to a plain session-shaped row — no room target, no room
    label, no error anywhere. The hook being registered is therefore not enough: the flag reads the
    table's existence too, or it would claim a capability the legs cannot deliver.
    """
    from types import SimpleNamespace

    from hermes_hq_connector import _state, rooms_status

    monkeypatch.setitem(_state, "provider", SimpleNamespace(store=store))
    assert store.wait_rooms_present() is True
    assert rooms_status() == {"needs_you": True, "reason": "on"}
    with store._conn(write=True) as conn:
        conn.execute("DROP TABLE wait_rooms")
    assert store.wait_rooms_present() is False
    assert rooms_status() == {"needs_you": False, "reason": "migration_pending"}


def test_store_migrates_at_open_and_then_reports_false(tmp_path):
    """The flag's input comes from the database, and the store self-heals at open.

    A store open runs the migration, so ``migration_pending`` is true only for a database no store
    has opened yet — which is why the flag is a readable state rather than a routine condition, and
    why the room legs additionally check it per event.
    """
    from hermes_hq_connector.store import Store
    from hermes_hq_connector.outbox import Outbox

    legacy = tmp_path / "hq" / "hq.db"
    legacy.parent.mkdir(parents=True)
    conn = sqlite3.connect(str(legacy))
    conn.executescript(
        "CREATE TABLE push_events (id TEXT PRIMARY KEY, kind TEXT NOT NULL, channel TEXT NOT NULL,"
        " priority INTEGER NOT NULL CHECK (priority IN (0,1)), profile TEXT NOT NULL DEFAULT '',"
        " ref_type TEXT NOT NULL CHECK (ref_type IN ('request','task','device','none')),"
        " ref_id TEXT NOT NULL DEFAULT '', session_id TEXT NOT NULL DEFAULT '',"
        " board TEXT NOT NULL DEFAULT '', dedupe_key TEXT NOT NULL UNIQUE,"
        " created_at INTEGER NOT NULL, resolved_at INTEGER, resolution TEXT NOT NULL DEFAULT '',"
        " state TEXT NOT NULL CHECK (state IN ('pending','sent','no_targets','cancelled',"
        "'expired','failed')), attempts INTEGER NOT NULL DEFAULT 0,"
        " next_attempt_at INTEGER NOT NULL, sent_at INTEGER, delivered_priority INTEGER,"
        " silenced INTEGER NOT NULL DEFAULT 0, rolled_up INTEGER NOT NULL DEFAULT 0,"
        " sent_count INTEGER NOT NULL DEFAULT 0, failed_count INTEGER NOT NULL DEFAULT 0,"
        " last_error TEXT NOT NULL DEFAULT '');")
    conn.commit()
    conn.close()

    store = Store(legacy)          # _init() rebuilds the table at open; nothing else has to
    assert store.push_ref_type_migration_pending() is False
    with store._conn() as c:
        ddl = c.execute("SELECT sql FROM sqlite_master WHERE name='push_events'").fetchone()[0]
    assert "'room'" in ddl
    # and the kind is therefore enqueueable on this backend: `enqueue()` takes ref_type from the
    # Kind spec, so `room_approval` / `room_clarify` write ref_type='room' without a caller choice
    event_id = Outbox(store).add("room_clarify", dedupe_key="k-1", ref_id="room-1")
    assert event_id
    with store._conn() as c:
        row = c.execute("SELECT kind, ref_type, channel, priority FROM push_events WHERE id=?",
                        (event_id,)).fetchone()
    assert (row["kind"], row["ref_type"]) == ("room_clarify", "room")


def test_reason_is_a_closed_literal_set(monkeypatch):
    """Anton's condition 1: the payload carries one of the literals, never an exception message.

    `unreadable` is the value that invites the leak — the natural implementation puts `str(exc)` in
    the payload, and a SQLite error reads like a filesystem layout.
    """
    import json

    import hermes_hq_connector as hq

    class _Boom:
        def push_ref_type_migration_pending(self):
            raise sqlite3.OperationalError(
                "unable to open database file: /home/user/.hermes/hq/hq.db")

    class _Provider:
        store = _Boom()

    monkeypatch.setitem(hq._state, "provider", _Provider())
    payload = hq.rooms_status()
    assert payload == {"needs_you": False, "reason": "unreadable"}
    blob = json.dumps(payload)
    assert "unable to open" not in blob and "/home" not in blob and "hq.db" not in blob
    # and every reason this surface can produce is in the closed set
    assert payload["reason"] in hq.ROOMS_REASONS
    for pending, wired in ((True, True), (True, False), (False, False)):
        assert hq.rooms_flag(pending, wired)["reason"] in hq.ROOMS_REASONS


def test_open_requests_excludes_questions(tmp_path):
    """AC-RM10, the row side: a question is not a second needs-you row.

    `question_items()` reads the canonical `task_questions` store and carries the question itself,
    so an outbox question row in this list would render one pending thing twice — with a different
    target — and the count would disagree with its own list.
    """
    from hermes_hq_connector.store import Store

    store = Store(tmp_path / "hq" / "hq.db")
    ob = Outbox(store)
    assert ob.add("approval", dedupe_key="k-a", ref_id="s1", session_id="s1")
    assert ob.add("question", dedupe_key="k-q", ref_id="s2", session_id="s2")
    assert {e.kind for e in ob.open_requests()} == {"approval"}


def test_inbox_sources_share_no_kinds():
    """The four inbox sources must be disjoint by kind, or one pending thing is counted twice."""
    from hermes_hq_connector.outbox import ASK_KINDS, HUMAN_INPUT_KINDS

    others = ASK_KINDS | {"needs_input", "question"}
    assert HUMAN_INPUT_KINDS == {"approval", "sudo", "clarify"}
    assert not (HUMAN_INPUT_KINDS & others)


def test_membership_follows_the_record_not_a_clock(tmp_path):
    """AC-RM10 clauses 1-3: age changes loudness, never existence.

    An unresolved approval six hours old is still waiting on a human. It used to leave the queue
    after two hours, which is indistinguishable from "answered" — the failure class this thread
    exists to close. It leaves when a resolution arrives (a timeout writes one) or when answered.
    """
    from hermes_hq_connector.store import Store

    store = Store(tmp_path / "hq" / "hq.db")
    ob = Outbox(store)
    old = int(time.time()) - 6 * 3600
    assert ob.add("approval", dedupe_key="hi:old", ref_id="old", session_id="s1", now=old)
    assert ob.add("sudo", dedupe_key="hi:fresh", ref_id="fresh", session_id="s2")
    assert ob.add("question", dedupe_key="k-q", ref_id="q1", session_id="s3", now=old)

    kinds = [e.kind for e in ob.open_requests()]
    assert kinds == ["approval", "sudo"]          # the old one is present, the question is not
    assert ob.count_open_requests() == 2          # true count, uncapped, same population

    # a timeout is a resolution, not a disappearance
    assert ob.resolve_by_dedupe("hi:old", "timeout") is True
    assert [e.kind for e in ob.open_requests()] == ["sudo"]
    assert ob.get([e.id for e in ob.recent() if e.kind == "approval"][0]).resolution == "timeout"


def test_a_timeout_resolves_as_timeout(tmp_path):
    """Clause 1's assertion: the "it died" fact must be recorded as itself.

    Hermes fires `on_human_input_resolved` from a finally block, and `approval_prompt` returns
    'timeout' as a distinct outcome ("distinct from deny: the user never answered"). The connector
    must pass that through unchanged — and must not record `error` for a wait that simply ended
    without an outcome, which is what the upstream `str(outcome or "error")` would otherwise imply.
    """
    from hermes_hq_connector.hooks import Hooks
    from hermes_hq_connector.store import Store

    store = Store(tmp_path / "hq" / "hq.db")
    ob = Outbox(store)
    hooks = Hooks(lambda: Outbox(store))

    assert ob.add("approval", dedupe_key="hi:r1", ref_id="r1", session_id="s1")
    hooks.on_human_input_resolved(request_id="r1", outcome="timeout")
    row = ob.get([e.id for e in ob.recent() if e.kind == "approval"][0])
    assert row.resolution == "timeout"
    assert row.resolved_at is not None

    # a wait that ends with no outcome is recorded as `resolved`, never as `error`
    assert ob.add("approval", dedupe_key="hi:r2", ref_id="r2", session_id="s1")
    hooks.on_human_input_resolved(request_id="r2", outcome="")
    row = ob.get([e.id for e in ob.recent() if e.kind == "approval" and e.ref_id == "r2"][0])
    assert row.resolution == "resolved"
