"""C2 core: outbox, hooks (real Kanban board), security events, push registrations, decision log."""
from __future__ import annotations

import sqlite3

import pytest
from conftest import active_device, fcm_token

from hermes_hq_connector.decisions import DecisionError, DecisionLog, validate
from hermes_hq_connector.hooks import Hooks
from hermes_hq_connector.outbox import KINDS, Outbox
from hermes_hq_connector.push import PushRegistry, normalise_channels


@pytest.fixture
def outbox(store):
    return Outbox(store)


def _events(store, **where):
    with store._conn() as conn:
        rows = conn.execute("SELECT * FROM push_events ORDER BY created_at, rowid").fetchall()
    return [dict(r) for r in rows if all(r[k] == v for k, v in where.items())]


# ---- outbox + hooks -----------------------------------------------------------------------------

def test_human_input_hook_writes_ids_only_and_dedupes(store, outbox, hermes_home):
    woke = []
    hooks = Hooks(lambda: outbox, wake=lambda: woke.append(1))
    secret_prompt = "rm -rf /srv/prod CANARY-PROMPT-7731"
    for _ in range(2):  # two call sites firing for one wait = one event
        hooks.on_human_input_request(kind="approval", request_id="req-1", session_id="sess-9",
                                     session_key="k", platform="dashboard", prompt=secret_prompt)
    hooks.on_human_input_request(kind="clarify", request_id="req-2", session_id="sess-9", prompt="Which repo?")
    hooks.on_human_input_request(kind="something-else", request_id="req-3", prompt="x")
    rows = _events(store)
    assert [(r["kind"], r["channel"], r["priority"], r["ref_type"]) for r in rows] == [
        ("approval", "hq.decisions.urgent", 1, "request"), ("clarify", "hq.decisions", 0, "request")]
    assert rows[0]["session_id"] == "sess-9" and rows[0]["profile"] == "default"
    assert woke == [1, 1]
    # R4: nothing the human or the agent wrote is stored, anywhere in the database files.
    blob = b"".join(p.read_bytes() for p in (hermes_home / "hq").glob("hq.db*"))
    assert b"CANARY-PROMPT" not in blob and b"Which repo" not in blob and b"rm -rf" not in blob


def test_resolved_before_send_cancels_the_push(store, outbox):
    hooks = Hooks(lambda: outbox)
    hooks.on_human_input_request(kind="approval", request_id="r1", session_id="s")
    assert [e.kind for e in outbox.open_requests()] == ["approval"]
    hooks.on_human_input_resolved(request_id="r1", outcome="approved")
    (row,) = _events(store)
    assert row["state"] == "cancelled" and row["resolution"] == "approved" and row["resolved_at"]
    assert outbox.open_requests() == []


def test_hooks_never_raise(store):
    def broken():
        raise sqlite3.OperationalError("database is locked")
    hooks = Hooks(broken, block_reader=lambda b, t: True)
    hooks.on_human_input_request(kind="approval", request_id="r", session_id="s")
    hooks.on_human_input_resolved(request_id="r", outcome="x")
    hooks.kanban_task_blocked(task_id="t_1", board="default", run_id=1)
    hooks.kanban_task_completed(task_id="t_1")
    Hooks(lambda: Outbox(store), block_reader=lambda b, t: 1 / 0).kanban_task_blocked(task_id="t", board="x")


def test_profile_comes_from_the_profile_home(store, outbox, hermes_home, monkeypatch):
    prof = hermes_home / "profiles" / "linus"
    prof.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(prof))
    Hooks(lambda: outbox).on_human_input_request(kind="sudo", request_id="r9", session_id="s")
    (row,) = _events(store)
    assert row["profile"] == "linus" and row["kind"] == "sudo" and row["priority"] == 1


def test_kanban_needs_input_only_from_a_real_board(store, outbox, kanban):
    from hermes_cli import kanban_db as kb
    hooks = Hooks(lambda: outbox)
    q = kb.create_task(kanban, title="Pick the logo (SECRET-TITLE)", assignee="meredith")
    dep = kb.create_task(kanban, title="Waits on infra", assignee="linus")
    assert kb.block_task(kanban, q, reason="Options: A or B (SECRET-REASON)", kind="needs_input")
    assert kb.block_task(kanban, dep, reason="flaky", kind="transient")
    for tid in (q, dep):
        task = kb.get_task(kanban, tid)
        hooks.kanban_task_blocked(task_id=tid, board="default", run_id=task.current_run_id, assignee=task.assignee,
                                  profile_name="linus", reason="ignored")
    rows = _events(store)
    assert [(r["kind"], r["ref_id"], r["board"], r["profile"]) for r in rows] == [
        ("needs_input", q, "default", "meredith")]
    # Answered and unblocked on the board: the open check reads the live row.
    from hermes_hq_connector import board as _board
    assert _board.is_open_needs_input("default", q)
    assert [n.task_id for n in _board.needs_input()] == [q]
    assert _board.needs_input()[0].reason.startswith("Options: A or B")
    kb.unblock_task(kanban, q)
    assert not _board.is_open_needs_input("default", q) and _board.needs_input() == []
    hooks.kanban_task_completed(task_id=q)
    assert _events(store)[0]["resolution"] == "completed"
    blob = b"".join(p.read_bytes() for p in store.path.parent.glob("hq.db*"))
    assert b"SECRET-TITLE" not in blob and b"SECRET-REASON" not in blob


def test_missing_board_reads_as_empty(hermes_home):
    from hermes_hq_connector import board as _board
    assert _board.needs_input(["nope"]) == []
    assert _board.task_block_kind("nope", "t_1") == (None, None)


def test_event_ids_are_opaque_and_unique(outbox):
    ids = {outbox.add("test", dedupe_key=f"t{i}") for i in range(200)}
    assert len(ids) == 200
    assert all(len(i) == 22 and set(i) <= set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
               for i in ids)


# ---- security events from the device table -------------------------------------------------------

def test_pair_confirm_and_revoke_queue_security_events(store):
    from hqclient import DeviceClient

    from hermes_hq_connector.jws import device_key_from_jwk
    c = DeviceClient("https://hq.test")
    new = store.create_pairing(label="Phone", require_confirm=True)
    device, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(c.jwk), reported_name="P",
                             mac_ok=lambda s, code: True)
    assert _events(store) == []  # pending is not paired yet
    store.confirm_device(device.id, approve=True, by="cli")
    _c2, auto = active_device(store, "Second")  # no confirmation: paired at redeem
    store.revoke_device(device.id, by="cli")
    store.revoke_device(device.id, by="cli")  # idempotent: one event
    rows = _events(store)
    assert [(r["kind"], r["ref_id"], r["channel"], r["priority"]) for r in rows] == [
        ("device_paired", device.id, "hq.security", 1), ("device_paired", auto.id, "hq.security", 1),
        ("device_revoked", device.id, "hq.security", 1)]


def test_revoke_drops_the_push_registration_in_the_same_transaction(store):
    _c, device = active_device(store)
    reg = PushRegistry(store)
    reg.upsert(device.id, token=fcm_token(1), platform="fcm", channels=None)
    store.revoke_device(device.id, by="cli")
    assert reg.get(device.id) is None
    assert reg.tombstones() == [fcm_token(1)]


# ---- push registrations ------------------------------------------------------------------------

def test_channels_default_and_security_is_mandatory():
    assert "hq.board" not in normalise_channels(None)  # PRD 8.2: off by default
    assert "hq.security" in normalise_channels([])
    assert normalise_channels(["hq.board", "nonsense"]) == ["hq.board", "hq.security"]


def test_token_replacement_tombstones_the_old_token(store):
    _c, device = active_device(store)
    reg = PushRegistry(store)
    r1 = reg.upsert(device.id, token=fcm_token(1), platform="fcm", channels=["hq.decisions"])
    assert r1.state == "pending" and r1.channels == ("hq.decisions", "hq.security")
    reg.mark(device.id, fcm_token(1), "registered")
    same = reg.upsert(device.id, token=fcm_token(1), platform="fcm", channels=["hq.alerts"])
    assert same.state == "registered" and same.channels == ("hq.alerts", "hq.security")
    assert reg.tombstones() == []
    moved = reg.upsert(device.id, token=fcm_token(2), platform="fcm", channels=None)
    assert moved.state == "pending" and reg.tombstones() == [fcm_token(1)]
    # The token comes back (FCM can do that): it is no longer tombstoned.
    reg.upsert(device.id, token=fcm_token(1), platform="fcm", channels=None)
    assert reg.tombstones() == [fcm_token(2)]


def test_targets_only_active_devices_with_the_channel(store):
    reg = PushRegistry(store)
    _a, da = active_device(store, "A")
    _b, db = active_device(store, "B")
    reg.upsert(da.id, token=fcm_token(1), platform="fcm", channels=["hq.decisions"])
    reg.upsert(db.id, token=fcm_token(2), platform="fcm", channels=["hq.board"])
    for d, t in ((da, 1), (db, 2)):
        reg.mark(d.id, fcm_token(t), "registered")
    assert [r.device_id for r in reg.targets("hq.decisions")] == [da.id]
    assert [r.device_id for r in reg.targets("hq.board")] == [db.id]
    assert {r.device_id for r in reg.targets("hq.security")} == {da.id, db.id}


# ---- decision log (AC-26) ---------------------------------------------------------------------------

GOOD = {"client_ref": "c-0001-abcdef", "item_kind": "needs_input", "item_ref": "task:default:t_abc",
        "profile": "meredith", "question_snapshot": "Logo?\nOptions:\n- A: red\n- B: blue\nRecommended: A",
        "options_snapshot": ["A: red", "B: blue"], "recommended": "A", "chosen": "B", "free_text": None}


def test_decision_record_is_append_only_even_in_sql(store):
    log = DecisionLog(store)
    d, created = log.record(validate(dict(GOOD)), device_id="d_x", owner_label="Kuda S26", backend_id="inst")
    assert created and d.id.startswith("dec_") and d.delivery_result is None
    again, created2 = log.record(validate(dict(GOOD)), device_id="d_x", owner_label="Kuda S26", backend_id="inst")
    assert not created2 and again.id == d.id
    with pytest.raises(DecisionError) as exc:
        log.record(validate(dict(GOOD, chosen="A")), device_id="d_x", owner_label="K", backend_id="inst")
    assert exc.value.code == "client_ref_reused"
    log.add_delivery(d.id, result="failed", reason="kanban 503", device_id="d_x")
    done = log.add_delivery(d.id, result="ok", reason="", device_id="d_x")
    assert [x.result for x in done.deliveries] == ["failed", "ok"] and done.delivered_at
    assert log.add_delivery(d.id, result="ok", reason="", device_id="d_x").id == d.id  # idempotent
    with pytest.raises(DecisionError) as exc:
        log.add_delivery(d.id, result="superseded", reason="", device_id="d_x")
    assert exc.value.code == "delivery_closed"
    with pytest.raises(DecisionError) as exc:
        log.add_delivery(d.id, result="failed", reason="", device_id="d_other")
    assert exc.value.status == 403
    with store._conn(write=True) as conn:
        for sql in ("UPDATE decisions SET chosen = 'A'", "DELETE FROM decisions",
                    "UPDATE decision_deliveries SET result = 'failed'", "DELETE FROM decision_deliveries"):
            with pytest.raises(sqlite3.IntegrityError, match="append-only"):
                conn.execute(sql)
    assert log.get(d.id).chosen == "B"


@pytest.mark.parametrize("patch,code", [
    ({"item_kind": "approval", "chosen": "session"}, "approval_choice_not_allowed"),
    ({"item_kind": "approval", "chosen": "always"}, "approval_choice_not_allowed"),
    ({"item_kind": "sudo", "chosen": "once"}, "sudo_choice_not_allowed"),
    ({"item_kind": "bogus"}, "bad_item_kind"),
    ({"client_ref": "x"}, "bad_client_ref"),
    ({"profile": "../etc"}, "bad_profile"),
    ({"chosen": "a\x00b"}, "bad_chosen"),
    ({"question_snapshot": "q" * 16001}, "question_snapshot_too_long"),
    ({"options_snapshot": ["o"] * 21}, "bad_options_snapshot"),
    ({"decided_by": "someone else"}, "invalid_request"),
])
def test_decision_validation(patch, code):
    with pytest.raises(DecisionError) as exc:
        validate(dict(GOOD, **patch))
    assert exc.value.code == code


def test_history_filters(store):
    log = DecisionLog(store)
    for i, (kind, prof, chosen) in enumerate([("approval", "linus", "deny"), ("clarify", "linus", "x"),
                                              ("approval", "nick", "once")]):
        log.record(validate(dict(GOOD, client_ref=f"ref-{i:08d}", item_kind=kind, profile=prof, chosen=chosen,
                                 item_ref=f"req:{i}")), device_id="d1", owner_label="K", backend_id="b")
    assert [d.profile for d in log.list(item_kind="approval")] == ["nick", "linus"]
    assert [d.item_kind for d in log.list(profile="linus")] == ["clarify", "approval"]
    page = log.list(limit=2)
    assert [d.seq for d in log.list(before_seq=page[-1].seq)] == [1]


def test_kinds_table_matches_prd_channels():
    from hermes_hq_connector.outbox import CHANNELS
    assert {k.channel for k in KINDS.values()} <= set(CHANNELS)
    assert KINDS["approval"].priority == 1 and KINDS["clarify"].priority == 0
