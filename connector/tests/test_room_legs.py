"""C-6 room legs: one row under a shared key, and room-ness resolved at read time.

The two writers are unordered processes — the plain human-input hook in the agent process, the room
observer in the gateway (``tui_gateway/hosted_room_member_activity.py``) — and both key on
``hi:{request_id}``. Exactly-once is therefore the UNIQUE constraint's job and not a claim's, and a
wait's room-ness lives in a link read after the fact. That is what makes process order, and the
absence of a reap, unable to change what a phone renders.
"""
from __future__ import annotations

import pytest

from hermes_hq_connector.hooks import Hooks
from hermes_hq_connector.outbox import Outbox, room_kind


@pytest.fixture
def outbox(store):
    return Outbox(store)


def _events(store, **where):
    with store._conn() as conn:
        rows = conn.execute("SELECT * FROM push_events ORDER BY created_at, rowid").fetchall()
    return [dict(r) for r in rows if all(r[k] == v for k, v in where.items())]


#: One real `request.opened` frame's coordinates, as the observer hook receives them.
OBSERVED = dict(kind="request.opened", room_id="room_7", thread_id="th_1", member_id="m_1",
                turn_id="turn_1", task_id="t_1", execution_generation=2,
                payload={"id": "srq-1", "request_id": "req-room-1", "method": "approval"})


@pytest.mark.parametrize("observer_first", [True, False])
def test_the_two_writers_are_one_row_and_one_wake_either_order(store, outbox, observer_first):
    """The race Anton named: the row exists before the claim, so a duplicate arrives by ordering.

    Both writers use the wait's own key, so ``INSERT OR IGNORE`` on ``dedupe_key UNIQUE`` arbitrates
    whoever writes second — the one authority that does not care about process order. No claim, and
    nothing to suppress.
    """
    woke = []
    hooks = Hooks(lambda: outbox, wake=lambda: woke.append(1))

    def observer():
        hooks.on_room_member_activity(**OBSERVED)

    def plain():
        hooks.on_human_input_request(kind="approval", request_id="req-room-1", session_id="sess-1")

    if observer_first:
        observer()
        plain()
    else:
        plain()
        observer()

    rows = _events(store)
    assert len(rows) == 1, "two writers, one wait, one row"
    assert rows[0]["dedupe_key"] == "hi:req-room-1"
    assert woke == [1], "the loser's add() is a no-op, so the phone is not woken twice"
    assert outbox.rooms_for(["req-room-1"]) == {"req-room-1": "room_7"}


def test_resolution_ends_the_link_and_stamps_the_room_on_the_record(store, outbox):
    """Bounded life on the link, permanence on the record (Anton's F1).

    Resolution is the event that ends a link's question, so it is the event that deletes it: the
    table cannot accumulate a permanent mapping of waits to rooms, and a link can only ever die with
    the row that needed it — the listing predicate is that row's own ``resolved_at``, so no render is
    reclassified by the delete. The fact the link carried is stamped on the audit line as it goes,
    so deleting the link cannot make "which room was this approval in" unanswerable.
    """
    from hermes_hq_connector.audit import audit_path

    outbox.link_room("req-9", "room_9")
    outbox.add("approval", dedupe_key="hi:req-9", ref_id="req-9", session_id="s")
    assert [e.ref_id for e in outbox.open_requests()] == ["req-9"]
    assert outbox.count_open_requests() == 1

    outbox.resolve_by_dedupe("hi:req-9", "answered")

    assert outbox.open_requests() == [] and outbox.count_open_requests() == 0
    assert outbox.rooms_for(["req-9"]) == {}, "the link goes with the wait that made it worth reading"
    stamped = audit_path().read_text()
    assert '"room_id":"room_9"' in stamped and '"request_id":"req-9"' in stamped


def test_a_no_op_resolution_does_not_reap_a_live_link(store, outbox):
    """The link dies with the row, not with a call: a resolution that changed nothing reaps nothing."""
    outbox.link_room("req-8", "room_8")
    outbox.add("approval", dedupe_key="hi:req-8", ref_id="req-8", session_id="s")
    assert outbox.resolve_by_dedupe("hi:nope", "answered") is False
    assert outbox.rooms_for(["req-8"]) == {"req-8": "room_8"}
    assert outbox.resolve_ref("request", "req-8", "answered") == 1
    assert outbox.rooms_for(["req-8"]) == {}


def test_a_room_wait_is_listed_and_counted_like_any_other(store, outbox):
    """AC-RM10: the room row is in the listed population, so the badge cannot move alone.

    The observer's own row (kind ``room_approval``, ``ref_type='room'``) and a linked plain row both
    count exactly once: one listed set, read by the list and the count alike.
    """
    outbox.add("room_approval", dedupe_key="hi:r1", ref_id="r1", session_id="s")
    outbox.add("approval", dedupe_key="hi:r2", ref_id="r2", session_id="s")
    outbox.link_room("r2", "room_2")
    assert {e.ref_id for e in outbox.open_requests()} == {"r1", "r2"}
    assert outbox.count_open_requests() == 2


def test_the_link_read_is_one_batched_query(store, outbox):
    """The queue is permanently long: the join must not become a per-row lookup (the N+1 class)."""
    for i in range(50):
        outbox.link_room(f"r{i}", f"room{i}")
    links = outbox.rooms_for([f"r{i}" for i in range(50)] + ["absent"])
    assert len(links) == 50 and links["r49"] == "room49"
    assert outbox.rooms_for([]) == {}


def test_the_room_label_is_derived_not_guessed():
    """A room label comes from the kind map, and an undeclared room kind is left alone."""
    assert room_kind("approval") == "room_approval"
    assert room_kind("clarify") == "room_clarify"
    assert room_kind("room_approval") == "room_approval"
    assert room_kind("sudo") == "sudo", "no declared room sudo: never invent a label"


def test_the_observer_writes_nothing_it_cannot_place(store, outbox):
    """A hook that fires for chrome, or without a request id, is silence — never a row."""
    hooks = Hooks(lambda: outbox)
    hooks.on_room_member_activity(kind="tool.started", room_id="room_7", payload={"name": "bash"})
    hooks.on_room_member_activity(kind="request.opened", room_id="", payload={"request_id": "x"})
    hooks.on_room_member_activity(kind="request.opened", room_id="room_7", payload=None)
    hooks.on_room_member_activity(kind="request.opened", room_id="room_7", payload={"foo": 1})
    hooks.on_room_member_activity(kind="request.opened", room_id="room_7", payload={"request_id": ""})
    assert _events(store) == []
    assert outbox.rooms_for(["x"]) == {}


def test_the_widened_audit_set_stays_closed_and_the_stamp_stays_bounded(store, outbox):
    """Anton's guard on the widened set (C-6 added ``request_id``/``room_id`` to the allowlist).

    The values are opaque ids and the *set* is the thing that has to stay closed, or the next caller
    passes something freer and it lands in the audit unnoticed. So: membership asserted, an unlisted
    field dropped, and the stamped values bounded at the write.
    """
    import json

    from hermes_hq_connector.audit import ALLOWED_FIELDS, audit, audit_path

    assert {"request_id", "room_id"} <= ALLOWED_FIELDS
    audit("room_link_ended", request_id="req-1", room_id="room-1",
          room_name="Standup", member="kuda", prompt="rm -rf /")
    line = audit_path().read_text().strip().splitlines()[-1]
    assert '"room_id":"room-1"' in line and '"request_id":"req-1"' in line
    for forbidden in ("Standup", "kuda", "rm -rf"):
        assert forbidden not in line, "only ids may cross this boundary"

    # `link_room` truncates both ids before they are ever stored, so the stamp inherits the bound.
    long_id = "r" * 400
    key = f"hi:{long_id}"[:256]        # `enqueue` bounds dedupe_key at 256; ref_id and ids at 128
    outbox.link_room(long_id, "m" * 400)
    outbox.add("approval", dedupe_key=key, ref_id=long_id, session_id="s")
    assert outbox.resolve_by_dedupe(key, "answered") is True
    stamped = [ln for ln in audit_path().read_text().splitlines() if "room_link_ended" in ln][-1]
    room_id = json.loads(stamped)["room_id"]
    assert room_id == "m" * 128 and len(room_id) == 128


def test_the_observer_never_raises_on_a_broken_store():
    """An observer must not break a prompt: a store that cannot be opened is a log line, not an error."""
    calls = []

    def boom():
        calls.append(1)
        raise RuntimeError("no store")

    Hooks(boom).on_room_member_activity(**OBSERVED)
    assert calls == [1]
