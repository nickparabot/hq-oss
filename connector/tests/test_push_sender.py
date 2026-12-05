"""The push sender against a strict fake relay (tests/fakerelay.py): registration sync, content-free
events, channel targeting, tombstones, the AC-44 alert cap with roll-up, and every contract error
path (section 7)."""
from __future__ import annotations

import time

import pytest
from conftest import active_device, fcm_token

from hermes_hq_connector.hooks import Hooks
from hermes_hq_connector.outbox import EVENT_TTL_S, Outbox
from hermes_hq_connector.push import TOMBSTONE_MAX_ATTEMPTS, PushRegistry
from hermes_hq_connector.sender import ALERT_CAP, MAX_ATTEMPTS, PushSender


class Clock:
    def __init__(self, t: float = 1_900_000_000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def sender(store, enrolled, clock):
    return PushSender(store, clock=clock, needs_input_open=lambda b, t: True)


def _state(store, event_id):
    with store._conn() as conn:
        return dict(conn.execute("SELECT * FROM push_events WHERE id = ?", (event_id,)).fetchone())


def _device_with_push(store, n=1, channels=None):
    _c, device = active_device(store, f"Phone {n}")
    PushRegistry(store).upsert(device.id, token=fcm_token(n), platform="fcm", channels=channels)
    with store._conn(write=True) as conn:  # drop the device_paired event pairing queued (tested elsewhere)
        conn.execute("DELETE FROM push_events WHERE kind = 'device_paired'")
    return device


def test_not_enrolled_holds_events_then_expires_them(store, clock):
    s = PushSender(store, clock=clock)
    eid = Outbox(store).add("test", dedupe_key="t1", now=int(clock.t))
    assert s.step()["status"] == "not_enrolled"
    assert _state(store, eid)["state"] == "pending"
    clock.t += EVENT_TTL_S + 1
    s.step()
    assert _state(store, eid)["state"] == "expired"


def test_registers_then_sends_exactly_e_and_p(store, sender, fake_relay, enrolled, clock):
    device = _device_with_push(store)
    eid = Outbox(store).add("approval", dedupe_key="hi:r1", ref_id="r1", session_id="s1", now=int(clock.t))
    summary = sender.step()
    assert summary["status"] == "ok" and summary["registered"] == 1 and summary["sent"] == 1, summary
    assert fake_relay.devices[enrolled.backend_id] == {fcm_token(1): "fcm"}
    (send,) = fake_relay.sends
    assert send == {"b": enrolled.backend_id, "e": eid, "p": 1, "tokens": [fcm_token(1)],
                    "delivered": [fcm_token(1)]}
    # The relay would push exactly {v, b, e, p}: the four keys, opaque values (AC-39, SR-14).
    (payload,) = fake_relay.payloads()
    assert payload == {"v": "1", "b": enrolled.backend_id, "e": eid, "p": "1"}
    row = _state(store, eid)
    assert row["state"] == "sent" and row["delivered_priority"] == 1 and row["sent_count"] == 1
    assert row["sent_at"] == int(clock.t)
    assert PushRegistry(store).get(device.id).state == "registered"
    # The key went only in the Authorization header, with our User-Agent.
    assert all(h.get("User-Agent", "").startswith("hq-connector/") for h in fake_relay.headers_seen)


def test_only_devices_that_enabled_the_channel(store, sender, fake_relay, clock):
    _device_with_push(store, 1, channels=["hq.decisions"])
    _device_with_push(store, 2, channels=["hq.board"])
    Outbox(store).add("clarify", dedupe_key="hi:c", ref_id="c", now=int(clock.t))
    Outbox(store).add("device_paired", dedupe_key="sec:x", ref_id="d_x", now=int(clock.t))
    sender.step()
    by_e = {s["e"]: s["tokens"] for s in fake_relay.sends}
    tokens = list(by_e.values())
    assert [fcm_token(1)] in tokens  # clarify -> hq.decisions only
    assert sorted([fcm_token(1), fcm_token(2)]) in [sorted(t) for t in tokens]  # security -> everyone


def test_no_targets_closes_without_calling_send(store, sender, fake_relay, clock):
    eid = Outbox(store).add("test", dedupe_key="t", now=int(clock.t))
    sender.step()
    assert _state(store, eid)["state"] == "no_targets" and fake_relay.sends == []


def test_resolved_or_unblocked_items_are_not_pushed(store, enrolled, fake_relay, clock):
    _device_with_push(store)
    open_cards = {"t_open"}
    s = PushSender(store, clock=clock, needs_input_open=lambda b, t: t in open_cards)
    hooks = Hooks(lambda: Outbox(store), block_reader=lambda b, t: True)
    hooks.on_human_input_request(kind="approval", request_id="r1", session_id="s")
    hooks.on_human_input_resolved(request_id="r1", outcome="denied")
    hooks.kanban_task_blocked(task_id="t_gone", board="default", run_id=3)
    hooks.kanban_task_blocked(task_id="t_open", board="default", run_id=4)
    clock.t = time.time()  # the hooks stamped rows with the real clock
    s.step()
    assert [x["e"] for x in fake_relay.sends] == [e.id for e in Outbox(store).recent() if e.ref_id == "t_open"]
    states = {e.ref_id: (e.state, e.resolution) for e in Outbox(store).recent()}
    assert states["r1"] == ("cancelled", "denied") and states["t_gone"] == ("cancelled", "unblocked")


def test_revoke_tombstones_the_token_at_the_relay(store, sender, fake_relay, enrolled, clock):
    device = _device_with_push(store)
    sender.step()
    assert fcm_token(1) in fake_relay.devices[enrolled.backend_id]
    store.revoke_device(device.id, by="cli")
    sender.step()
    assert fake_relay.devices[enrolled.backend_id] == {}
    assert PushRegistry(store).tombstones() == []
    # The device_revoked event found no device left to tell (the revoked one never hears it).
    assert [s["tokens"] for s in fake_relay.sends] == []


def test_a_revoked_device_is_never_in_the_set_the_relay_is_asked_to_send_to(store, sender, fake_relay,
                                                                          enrolled, clock):
    """The reverse assertion: not "the row was deleted", but "the token is not in the send set".

    The stale row is put back by hand on purpose. That is the worst case — a registration that
    outlived its device (an older binary, a hand-run sqlite3, a revoke path that forgot) — and the
    answer must not depend on the row being absent: `PushRegistry.targets()` joins
    `devices.status = 'active'`, so a revoked device is never a target however the row got there.
    """
    revoked = _device_with_push(store, 1)
    kept = _device_with_push(store, 2)
    sender.step()
    assert sorted(fake_relay.devices[enrolled.backend_id]) == sorted([fcm_token(1), fcm_token(2)])

    store.revoke_device(revoked.id, by="cli")
    with store._conn(write=True) as conn:  # a registration that outlived its device
        conn.execute("INSERT INTO push_registrations (device_id, token, platform, channels, state,"
                     " created_at, updated_at) VALUES (?,?,?,?, 'registered', ?, ?)",
                     (revoked.id, fcm_token(1), "fcm", '["hq.decisions","hq.security"]',
                      int(clock.t), int(clock.t)))
    eid = Outbox(store).add("approval", dedupe_key="hi:after-revoke", ref_id="a", now=int(clock.t))
    sender.step()

    sent = {s["e"]: s["tokens"] for s in fake_relay.sends}
    assert sent[eid] == [fcm_token(2)]
    assert all(fcm_token(1) not in tokens for tokens in sent.values())
    assert [r.device_id for r in PushRegistry(store).targets("hq.security")] == [kept.id]


def test_a_revoke_during_a_relay_outage_converges_when_it_returns(store, sender, fake_relay, enrolled,
                                                                 clock):
    """No inline best-effort path: the prune is immediate, the relay drop is durable and retried.

    The relay refusing the DELETE must leave exactly one thing behind — the queued drop — never the
    registration. A best-effort inline call would have thrown the ask away here and left the relay
    waking a device we revoked.
    """
    device = _device_with_push(store)
    sender.step()
    assert fcm_token(1) in fake_relay.devices[enrolled.backend_id]

    fake_relay.script_path["DELETE /v1/devices"] = [(503, {"error": "unavailable"}, {})]
    store.revoke_device(device.id, by="cli")

    assert PushRegistry(store).get(device.id) is None            # pruned in the revoke transaction
    assert PushRegistry(store).pending_drops() == 1               # the ask is durable

    summary = sender.step()
    assert summary["status"] == "paused:unavailable", summary
    assert fcm_token(1) in fake_relay.devices[enrolled.backend_id]  # the relay has not forgotten it
    assert PushRegistry(store).pending_drops() == 1                 # still queued, attempt counted
    with store._conn() as conn:
        assert conn.execute("SELECT attempts FROM push_tombstones").fetchone()[0] == 1

    sender.step()  # the relay is back: the next pass lands the drop
    assert fake_relay.devices[enrolled.backend_id] == {}
    assert PushRegistry(store).pending_drops() == 0


def test_an_exhausted_relay_drop_is_reported_not_silently_forgotten(store, sender, fake_relay, enrolled,
                                                                   clock, hermes_home):
    """A terminal drop is the operator's signal, not a perpetual retry list and not silence.

    The row leaves the queue at the allowance (so it cannot inflate anything), and the fact that the
    relay may still hold a token for a revoked device is written where an operator reads it — with no
    token in it, because the audit writer's fields are ids, codes and counts only.
    """
    device = _device_with_push(store)
    sender.step()
    store.revoke_device(device.id, by="cli")
    assert PushRegistry(store).pending_drops() == 1  # the ask is durable, not best-effort
    for _attempt in range(TOMBSTONE_MAX_ATTEMPTS):
        # re-scripted each pass: a scripted response is consumed once, and the outage must persist
        fake_relay.script_path["DELETE /v1/devices"] = [(503, {"error": "unavailable"}, {})]
        sender.step()

    assert PushRegistry(store).pending_drops() == 0  # terminal: it left the due scan
    log = (hermes_home / "hq" / "audit.log").read_text(encoding="utf-8")
    assert log.count('"event":"relay_forget_exhausted"') == 1
    assert fcm_token(1) not in log


def test_alert_cap_silences_after_ten_and_rolls_the_count_up(store, sender, fake_relay, clock):
    _device_with_push(store)
    fake_relay.alert_cap = 1000  # the backend's own cap (AC-44), not the relay's backstop
    ids = []
    for i in range(ALERT_CAP + 3):
        ids.append(Outbox(store).add("approval", dedupe_key=f"hi:{i}", ref_id=str(i), now=int(clock.t)))
        sender.step()
        clock.t += 60
    ps = [s["p"] for s in fake_relay.sends]
    assert ps == [1] * ALERT_CAP + [0, 0, 0]
    assert [_state(store, e)["silenced"] for e in ids[-3:]] == [1, 1, 1]
    # An hour after the first alert, the window has room again: the next alert carries the count.
    clock.t += 3600
    nxt = Outbox(store).add("approval", dedupe_key="hi:next", ref_id="n", now=int(clock.t))
    sender.step()
    row = _state(store, nxt)
    assert row["delivered_priority"] == 1 and row["rolled_up"] == 3
    # Non-alerting events are never counted against the cap.
    calm = Outbox(store).add("clarify", dedupe_key="hi:calm", ref_id="c", now=int(clock.t))
    sender.step()
    assert _state(store, calm)["delivered_priority"] == 0 and _state(store, calm)["silenced"] == 0


def test_relay_side_downgrade_is_recorded_as_silenced(store, sender, fake_relay, clock):
    _device_with_push(store)
    fake_relay.alert_cap = 0  # the relay's own backstop (contract section 6)
    eid = Outbox(store).add("approval", dedupe_key="hi:x", ref_id="x", now=int(clock.t))
    sender.step()
    row = _state(store, eid)
    assert row["state"] == "sent" and row["delivered_priority"] == 0 and row["silenced"] == 1


def test_pruned_tokens_are_marked_and_not_targeted_again(store, sender, fake_relay, clock):
    device = _device_with_push(store)
    fake_relay.prune_tokens.add(fcm_token(1))
    Outbox(store).add("test", dedupe_key="a", now=int(clock.t))
    sender.step()
    assert PushRegistry(store).get(device.id).state == "pruned"
    eid = Outbox(store).add("test", dedupe_key="b", now=int(clock.t))
    sender.step()
    assert _state(store, eid)["state"] == "no_targets" and len(fake_relay.sends) == 1


def test_retryable_partial_failure_resends_the_same_e(store, sender, fake_relay, clock):
    _device_with_push(store, 1)
    _device_with_push(store, 2)
    fake_relay.fail_tokens.add(fcm_token(2))
    eid = Outbox(store).add("test", dedupe_key="a", now=int(clock.t))
    sender.step()
    row = _state(store, eid)
    assert row["state"] == "pending" and row["sent_count"] == 1 and row["sent_at"] == int(clock.t)
    fake_relay.fail_tokens.clear()
    clock.t = row["next_attempt_at"]
    sender.step()
    assert [s["e"] for s in fake_relay.sends] == [eid, eid]
    assert _state(store, eid)["state"] == "sent"


@pytest.mark.parametrize("status,body,headers,expect_delay", [
    (429, {"error": "rate_limited", "retry_after": 42}, {"Retry-After": "42"}, 42),
    (503, {"error": "provider_unavailable"}, {}, 30),
    (500, {"error": "internal"}, {}, 30),
])
def test_transient_relay_errors_back_off(store, sender, fake_relay, clock, status, body, headers, expect_delay):
    _device_with_push(store)
    sender.step()  # registration
    eid = Outbox(store).add("test", dedupe_key="a", now=int(clock.t))
    fake_relay.script_path["POST /v1/events"] = [(status, body, headers)]
    summary = sender.step()
    assert summary["status"].startswith("paused:")
    row = _state(store, eid)
    assert row["state"] == "pending" and row["next_attempt_at"] == int(clock.t) + expect_delay
    clock.t += expect_delay
    sender.step()
    assert _state(store, eid)["state"] == "sent"


def test_network_errors_give_up_after_max_attempts(store, enrolled, clock):
    from hermes_hq_connector.relay_client import RelayClient, RelayCredentials

    def dead(method, url, headers, body, timeout):
        raise OSError("connection refused")

    s = PushSender(store, clock=clock, client_factory=lambda c: RelayClient(c.url, c.backend_key, transport=dead))
    _c, device = active_device(store)
    reg = PushRegistry(store)
    reg.upsert(device.id, token=fcm_token(1), platform="fcm", channels=None)
    reg.mark(device.id, fcm_token(1), "registered")
    eid = Outbox(store).add("test", dedupe_key="a", now=int(clock.t))
    for _ in range(MAX_ATTEMPTS + 2):
        s.step()
        clock.t = max(clock.t, _state(store, eid)["next_attempt_at"])
    row = _state(store, eid)
    assert row["state"] == "failed" and row["last_error"] == "network"
    assert isinstance(enrolled, RelayCredentials)


def test_401_pauses_all_sending_until_reenrolment(store, sender, fake_relay, enrolled, clock):
    _device_with_push(store)
    sender.step()
    fake_relay.backends.clear()  # the relay forgot this backend (operator deleted it, key revoked)
    eid = Outbox(store).add("test", dedupe_key="a", now=int(clock.t))
    assert sender.step()["status"] == "unauthorized"
    calls = len(fake_relay.calls)
    assert sender.step()["status"] == "unauthorized" and len(fake_relay.calls) == calls  # no hammering
    assert store.get_meta("relay_status") == "unauthorized"
    # Re-enrol (new backend id): the sender starts fresh and re-registers every device.
    from hermes_hq_connector.relay_client import RelayClient, RelayCredentials, save_credentials
    b, k = RelayClient(fake_relay.url).enrol(fake_relay.new_enrol_token())
    save_credentials(RelayCredentials(fake_relay.url, b, k, 0))
    PushRegistry(store).requeue_all()
    assert sender.step()["status"] == "ok"
    assert _state(store, eid)["state"] == "sent" and fake_relay.sends[-1]["b"] == b


def test_apns_registration_is_parked_as_unavailable(store, sender, fake_relay, clock):
    _c, device = active_device(store)
    PushRegistry(store).upsert(device.id, token="ab" * 32, platform="apns", channels=None)
    sender.step()
    reg = PushRegistry(store).get(device.id)
    assert reg.state == "unavailable" and reg.last_error == "platform_unavailable"


def test_lease_allows_one_sender_per_backend(store, enrolled, clock):
    a = PushSender(store, clock=clock)
    b = PushSender(store, clock=clock)
    assert a.step()["status"] == "ok"
    assert b.step()["status"] == "lease_held"
    clock.t += 60
    assert b.step()["status"] == "ok"


def test_credentials_with_loose_mode_are_never_used(store, enrolled, clock, fake_relay):
    import os

    from hermes_hq_connector.relay_client import credentials_path
    os.chmod(credentials_path(), 0o644)
    _device_with_push(store)
    s = PushSender(store, clock=clock)
    assert s.step()["status"] == "credentials_error"
    assert fake_relay.calls[-1][1] == "/v1/backends"  # only the fixture's enrolment call happened


def test_thread_runs_and_wakes(store, enrolled, fake_relay):
    _device_with_push(store)
    s = PushSender(store, poll_s=30.0, needs_input_open=lambda b, t: True)
    s.ensure_started()
    try:
        time.sleep(0.3)
        Outbox(store).add("test", dedupe_key="woken")
        s.wake()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not fake_relay.sends:
            time.sleep(0.05)
        assert fake_relay.sends, "the woken sender did not send"
        assert s.running
    finally:
        s.stop()
    assert not s.running


def test_latency_stats(store, sender, fake_relay, clock):
    _device_with_push(store)
    for i, delay in enumerate([1, 2, 3, 40]):
        Outbox(store).add("test", dedupe_key=f"l{i}", now=int(clock.t) - delay)
        sender.step()
    stats = Outbox(store).latency_stats(now=int(clock.t))
    assert stats["sent"] == 4 and stats["p50_s"] == 2 and stats["p95_s"] == 40 and stats["max_s"] == 40
