"""The mirror invariant and the decay it needs (Anton's ruling, 2026-11-18).

`unresolved(q:{id})` holds **exactly when** the store row is `open`. The mirror exists to wake a
phone about a wait, so a row that never became a wait must have no unresolved mirror — stated as an
equivalence rather than a case list, so a store state a later version adds cannot inherit a mirror by
omission.

The decay is the other half: an open question whose card stopped waiting on it ended *elsewhere*,
which is the only thing that lets the queue shrink without a clock. Two answers must never be
confused — **not blocked** resolves, **unreadable** does not, because a failed board read returns the
same empty answer as a clean one and treating that as an end resolves waits that are still live.
"""
from __future__ import annotations

import pytest
from hermes_cli import kanban_db as kb
from test_questions_guard import enabled_home, guard  # noqa: F401  (fixtures)

from hermes_hq_connector import board as _board
from hermes_hq_connector import questions_guard as G
from hermes_hq_connector.outbox import Outbox
from hermes_hq_connector.questions import Questions, WorkerIdentity, load_policy


def _question_on(store, *, board="default", task_id, run_id="55", question="Ship it?"):
    """A question parked on a specific card, in the same shape the guard writes."""
    ident = WorkerIdentity(profile="linus", agent="linus", board=board, task_id=task_id,
                           run_id=run_id, session_id="")
    q = Questions(store).create(identity=ident, policy=load_policy(),
                                question=question, options=["go", "hold"], category="prod",
                                checkpoint="cp")
    Questions(store).mark_parked([q.id])
    return q


def _mirror_for(store, q):
    """The mirror the guard's park path writes, by its own dedupe key."""
    return Outbox(store).add("question", dedupe_key=f"q:{q.id}", profile=q.profile,
                             ref_id=q.id, board=q.board)


def _mirror_resolution(store, q):
    ev = [e for e in Outbox(store).recent(limit=100) if e.dedupe_key == f"q:{q.id}"]
    assert len(ev) == 1, ev
    return ev[0].resolution if ev[0].resolved_at else None


def _blocked_card(kanban, title="Waiting on a decision"):
    task_id = kb.create_task(kanban, title=title, assignee="linus")
    assert kb.block_task(kanban, task_id, reason="Options: go or hold", kind="needs_input")
    return task_id


def test_the_tri_state_never_confuses_not_blocked_with_unreadable(kanban):
    task_id = _blocked_card(kanban)
    assert _board.task_wait_state("default", task_id) == _board.WAITING
    kb.unblock_task(kanban, task_id)
    assert _board.task_wait_state("default", task_id) == _board.ENDED      # read cleanly, not waiting
    assert _board.task_wait_state("default", "t_missing") == _board.ENDED  # the card is gone
    assert _board.task_wait_state("nope", task_id) == _board.UNREADABLE    # the BOARD is gone


def test_a_card_that_stopped_waiting_orphans_the_question_and_its_mirror(store, guard, kanban, enabled_home):
    task_id = _blocked_card(kanban)
    q = _question_on(store, task_id=task_id)
    assert _mirror_for(store, q)
    kb.unblock_task(kanban, task_id)

    guard._reconcile()

    assert Questions(store).get(q.id).state == "orphaned"
    assert _mirror_resolution(store, q) == "orphaned"
    assert Outbox(store).unresolved_question_mirrors() == []


def test_a_card_still_waiting_is_left_alone(store, guard, kanban, enabled_home):
    """Unknown liveness is the norm, not the exception: a live wait and a dead run look identical."""
    task_id = _blocked_card(kanban)
    q = _question_on(store, task_id=task_id)
    _mirror_for(store, q)

    guard._reconcile()

    assert Questions(store).get(q.id).state == "open"
    assert _mirror_resolution(store, q) is None                            # still unresolved


def test_an_unreadable_board_may_not_resolve_a_wait(store, guard, enabled_home):
    """The error path must fail toward showing: a failed read looks exactly like a clean end."""
    q = _question_on(store, board="no-such-board", task_id="t_1")
    _mirror_for(store, q)

    guard._reconcile()

    assert Questions(store).get(q.id).state == "open"
    assert _mirror_resolution(store, q) is None
    assert [e.dedupe_key for e in Outbox(store).unresolved_question_mirrors()] == [f"q:{q.id}"]


def test_the_invariant_resolves_a_mirror_whatever_the_store_state_is(store, guard, enabled_home):
    """No case list: answered, cancelled, orphaned, or a row that is gone — all fall out of one rule."""
    answered = _question_on(store, task_id="t_one")
    gone = _question_on(store, task_id="t_two")          # no mirror-less path: mirror written, row kept
    for q in (answered, gone):
        _mirror_for(store, q)
    Questions(store).answer(answered.id, answer="go")
    # a mirror whose question row cannot be read (a store restore, a hand-deleted row)
    import sqlite3
    with store._conn(write=True) as conn:
        conn.execute("DROP TRIGGER IF EXISTS task_questions_no_delete")
        conn.execute("DELETE FROM task_questions WHERE id = ?", (gone.id,))

    guard._reconcile()

    assert _mirror_resolution(store, answered) == "answered"
    assert _mirror_resolution(store, gone) == "orphaned"
    assert Outbox(store).unresolved_question_mirrors() == []


def test_orphan_only_ever_touches_an_open_row(store, enabled_home):
    """An answered row cannot be re-orphaned: `orphan()` is scoped to `state='open'`."""
    q = _question_on(store, task_id="t_three")
    Questions(store).answer(q.id, answer="go")
    assert Questions(store).orphan([q.id]) == 0
    assert Questions(store).get(q.id).state == "answered"


def test_liveness_reads_are_batched_one_query_per_board(store, guard, kanban, enabled_home, monkeypatch):
    """Anton's cost rule: a long queue must not cost one board read per row.

    The queue is permanently long (70 rows on day one), so a per-row liveness read is the shape that
    gets slow exactly when the queue is long. This asserts the COUNT, not the elapsed time: five
    questions on one board must open that board once.
    """
    task_id = _blocked_card(kanban)
    for i in range(5):
        _question_on(store, task_id=task_id, run_id=str(100 + i), question=f"Ship variant {i}?")
    opens = []
    original = _board._ro

    def counting(board):
        opens.append(board)
        return original(board)

    monkeypatch.setattr(_board, "_ro", counting)
    guard._reconcile()

    assert opens == ["default"], opens          # one read for five rows, not five
    assert len(opens) < 5


def test_the_batch_answers_every_id_and_never_omits_one(kanban):
    """Absence must never read as 'nothing is waiting': an unreadable board answers for every id."""
    task_id = _blocked_card(kanban)
    states = _board.wait_states("default", [task_id, "t_missing"])
    assert states == {task_id: _board.WAITING, "t_missing": _board.ENDED}
    unreadable = _board.wait_states("no-such-board", [task_id, "t_missing"])
    assert unreadable == {task_id: _board.UNREADABLE, "t_missing": _board.UNREADABLE}
    assert _board.wait_states("default", []) == {}


def test_the_listed_set_is_one_function_and_the_room_kinds_are_in_it(store):
    """The assertion that would have caught the room rows missing the badge.

    `HUMAN_INPUT_KINDS` is {approval, sudo, clarify} and both readers additionally filtered
    `ref_type='request'`, while room kinds carry `ref_type='room'` — so a room approval woke the
    phone and was absent from the number. The set is now one function; a future kind that is not
    added to it fails here, which is the point.
    """
    from hermes_hq_connector.outbox import (
        HUMAN_INPUT_KINDS, LISTED_KINDS, LISTED_REF_TYPES, ROOM_KINDS, Outbox, listed_sql)

    assert ROOM_KINDS <= LISTED_KINDS and HUMAN_INPUT_KINDS <= LISTED_KINDS
    assert set(LISTED_REF_TYPES) == {"request", "room"}
    where, params = listed_sql()
    assert "ref_type IN (?, ?)" in where and "kind IN (" in where
    assert set(params) >= {"request", "room"} | set(LISTED_KINDS)

    # and a room row is counted and listed, by the same clause
    outbox = Outbox(store)
    event_id = outbox.add("room_approval", dedupe_key="room:r1:t1", profile="linus", ref_id="r1")
    assert event_id
    assert [e.id for e in outbox.open_requests()] == [event_id]
    assert outbox.count_open_requests() == 1


def test_a_room_row_without_a_close_is_a_fault_not_an_aged_row(store, caplog):
    """Joan's and Anton's pair: the gate prevents, and anything through renders as a named fault."""
    import logging
    import time

    from hermes_hq_connector import liveness
    from hermes_hq_connector.outbox import Outbox

    liveness._ROOM_FAULTS.clear()
    liveness._ROOM_FAULT_SUPPRESSED = False
    outbox = Outbox(store)
    fresh = outbox.add("room_approval", dedupe_key="room:r2:t2", profile="linus", ref_id="r2")
    stale = outbox.add("room_approval", dedupe_key="room:r3:t3", profile="linus", ref_id="r3")
    with store._conn(write=True) as conn:      # a room row past the grace, closed by nothing
        conn.execute("UPDATE push_events SET created_at = ? WHERE id = ?",
                     (int(time.time()) - 10 * 3600, stale))

    with caplog.at_level(logging.WARNING, logger="hermes_hq_connector.liveness"):
        faults = outbox.note_room_faults()
        faults_again = outbox.note_room_faults()          # deduped: still one line

    assert faults == {stale} and faults_again == {stale}
    assert fresh not in faults                            # a fresh room wait is not a fault
    lines = [r.message for r in caplog.records if "no close recorded" in r.message]
    assert len(lines) == 1 and stale in lines[0]
    assert "never as an aged row" in lines[0]


def test_membership_carries_no_window_and_the_push_carries_no_identifier():
    """Two structural guards, both against a future tidy-up (Anton's SR-14 boundary and the fold).

    * The membership clause must stay windowless: if the live/aged split ever folds into
      `listed_sql()`, the badge silently drops the aged share — the hiding defect, reintroduced by a
      tidy-up. Asserted on the clause itself, so the fold fails here.
    * The push body is built by hand from `{e, p}` (plus tokens) and never from the Event, so a new
      Event field cannot reach FCM. That is what keeps `dedupe_key` — `q:{question_id}`,
      `room:{id}` — server-side, which is the metadata SR-14 excluded.
    """
    import inspect

    from hermes_hq_connector import relay_client
    from hermes_hq_connector.outbox import listed_sql

    where, _params = listed_sql()
    for banned in ("created_at", "now", "stale", "window", "2049"):
        assert banned not in where, f"membership clause must carry no window: {where}"
    assert where.startswith("resolved_at IS NULL")

    body = inspect.getsource(relay_client.RelayClient.send_event)
    keys = [line.strip() for line in body.splitlines() if "body" in line and "{" in line]
    assert any('{"e": event_id, "p": int(priority)}' in k for k in keys), keys
    assert "asdict" not in body and "event.dedupe_key" not in body
