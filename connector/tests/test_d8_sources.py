"""D8 AC-C10 / AC-C10a (Anton RC-1), connector side: a human-input request raises the same push
whatever started the session. The hooks never read the session's source, so an approval or clarify
from a ``webhook``, an empty, a missing or an unseen source lands in the outbox on the same channel,
priority and ref type as one from an ``hq`` session, with the same content-free row.
"""
from __future__ import annotations

import pytest

from hermes_hq_connector.hooks import Hooks
from hermes_hq_connector.outbox import Outbox

_MISSING = object()
SOURCES = ["hq", "webhook", "", _MISSING, "something_new"]
SAME = ("kind", "channel", "priority", "ref_type", "profile", "state", "attempts")


def _rows(store):
    with store._conn() as conn:
        return [dict(r) for r in conn.execute("SELECT * FROM push_events ORDER BY created_at, rowid").fetchall()]


@pytest.mark.parametrize("kind,channel,priority", [("approval", "hq.decisions.urgent", 1), ("clarify", "hq.decisions", 0)])
def test_every_source_pushes_like_hq(store, hermes_home, kind, channel, priority):
    outbox = Outbox(store)
    hooks = Hooks(lambda: outbox)
    for i, src in enumerate(SOURCES):
        extra = {} if src is _MISSING else {"platform": src, "source": src}
        hooks.on_human_input_request(kind=kind, request_id=f"req-{i}", session_id=f"sess-{i}",
                                     prompt=f"CANARY-{i} secret prompt", **extra)
    rows = _rows(store)
    assert len(rows) == len(SOURCES), "a source dropped a push"
    ref = {k: rows[0][k] for k in SAME}
    assert ref["channel"] == channel and ref["priority"] == priority
    for i, row in enumerate(rows):
        assert {k: row[k] for k in SAME} == ref, SOURCES[i]
        assert row["session_id"] == f"sess-{i}" and row["ref_id"] == f"req-{i}"
    # Content-free for every source: nothing the agent wrote reaches the database.
    blob = b"".join(p.read_bytes() for p in (hermes_home / "hq").glob("hq.db*"))
    assert b"CANARY-" not in blob and b"secret prompt" not in blob
    # And every one is an open request the phone's Needs you reads, in raise order.
    assert [e.session_id for e in outbox.open_requests()] == [f"sess-{i}" for i in range(len(SOURCES))]
