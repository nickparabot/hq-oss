"""The relay over real HTTP, against the fake FCM endpoint: the contract, end to end."""

from __future__ import annotations

import logging

import pytest

from hq_relay.config import Limits
from hq_relay.providers import Outcome

from .conftest import FakeApns, fcm_token, start_relay

EVENT = "evt_0123456789abcdef"


def test_health_and_routing(relay):
    assert relay.call("GET", "/v1/health")[:2] == (200, {"ok": True})
    assert relay.call("GET", "/v1/nope")[:2] == (404, {"error": "not_found"})
    status, body, headers = relay.call("GET", "/v1/events")
    assert (status, body["error"], headers["Allow"]) == (405, "method_not_allowed", "POST")
    _, _, headers = relay.call("GET", "/v1/health")
    assert headers["Server"].strip() == "hq-relay"  # no Python version
    assert headers["Cache-Control"] == "no-store"
    # Edge headers come from the relay itself, whatever proxy is in front (R-RELAY-1).
    assert headers["Strict-Transport-Security"] == "max-age=31536000"
    assert headers["X-Content-Type-Options"] == "nosniff"
    assert headers["Referrer-Policy"] == "no-referrer"
    for path in ("/", "/v1", "/metrics", "/api/plugins/hq/inbox", "/v1/health/x", "/v1/health/"):
        assert relay.call("GET", path)[0] == 404, path


def test_full_flow_enrol_register_send_unregister(relay):
    b, key = relay.enrol()
    t1, t2 = fcm_token(1), fcm_token(2)
    assert relay.call("PUT", "/v1/devices", {"token": t1, "platform": "fcm"}, key=key)[:2] == (
        201, {"registered": True}
    )
    assert relay.call("PUT", "/v1/devices", {"token": t1, "platform": "fcm"}, key=key)[0] == 200
    assert relay.call("PUT", "/v1/devices", {"token": t2, "platform": "fcm"}, key=key)[0] == 201

    status, body, _ = relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key=key)
    assert status == 200
    assert body == {"sent": 2, "failed": 0, "skipped": 0, "pruned": [], "p": 1, "retryable": False}
    assert sorted(relay.fake.sent_tokens()) == sorted([t1, t2])
    for s in relay.fake.sends:
        msg = s["body"]["message"]
        assert msg["data"] == {"v": "1", "b": b, "e": EVENT, "p": "1"}  # b from auth, exactly 4
        assert set(msg) == {"token", "data", "android"}

    assert relay.call("DELETE", "/v1/devices", {"token": t1}, key=key)[0] == 204
    assert relay.call("DELETE", "/v1/devices", {"token": t1}, key=key)[0] == 204  # idempotent
    relay.fake.sends.clear()
    assert relay.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key=key)[1]["sent"] == 1
    assert relay.fake.sent_tokens() == [t2]
    assert relay.fake.sends[0]["body"]["message"]["android"]["priority"] == "NORMAL"


def test_backend_cannot_reach_another_backends_devices(relay):
    a_id, a_key = relay.enrol()
    b_id, b_key = relay.enrol()
    a_tok, b_tok, shared = fcm_token(1), fcm_token(2), fcm_token(3)
    for key, tok in ((a_key, a_tok), (b_key, b_tok), (a_key, shared), (b_key, shared)):
        assert relay.call("PUT", "/v1/devices", {"token": tok, "platform": "fcm"}, key=key)[0] == 201

    # A sends: only A's devices, and the payload says b = A.
    body = relay.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key=a_key)[1]
    assert body["sent"] == 2
    assert sorted(relay.fake.sent_tokens()) == sorted([a_tok, shared])
    assert {s["body"]["message"]["data"]["b"] for s in relay.fake.sends} == {a_id}

    # A names B's token explicitly: skipped, never sent.
    relay.fake.sends.clear()
    body = relay.call("POST", "/v1/events", {"e": EVENT, "p": 0, "tokens": [b_tok, a_tok]},
                      key=a_key)[1]
    assert (body["sent"], body["skipped"]) == (1, 1)
    assert relay.fake.sent_tokens() == [a_tok]

    # A can't name a backend at all: a backend_id member is rejected, not ignored.
    assert relay.call("POST", "/v1/events", {"e": EVENT, "p": 0, "b": b_id}, key=a_key)[0] == 400

    # A unregistering the shared token leaves B's registration alone.
    relay.call("DELETE", "/v1/devices", {"token": shared}, key=a_key)
    assert sorted(relay.store.devices(b_id)) == sorted([(b_tok, "fcm"), (shared, "fcm")])


def test_dead_tokens_are_pruned_and_reported(relay):
    _, key = relay.enrol()
    live, dead = fcm_token(1), fcm_token(2)
    for t in (live, dead):
        relay.call("PUT", "/v1/devices", {"token": t, "platform": "fcm"}, key=key)
    relay.fake.script[dead] = [relay.fake.fcm_error(404, "UNREGISTERED")]
    body = relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key=key)[1]
    assert (body["sent"], body["failed"], body["pruned"]) == (1, 0, [dead])
    relay.fake.sends.clear()
    relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key=key)
    assert relay.fake.sent_tokens() == [live]


def test_transient_failure_is_retryable(relay):
    _, key = relay.enrol()
    relay.call("PUT", "/v1/devices", {"token": fcm_token(1), "platform": "fcm"}, key=key)
    relay.fake.script[fcm_token(1)] = [relay.fake.fcm_error(503, "UNAVAILABLE")] * 2
    body = relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key=key)[1]
    assert (body["sent"], body["failed"], body["retryable"]) == (0, 1, True)


def test_no_access_token_is_503(relay):
    _, key = relay.enrol()
    relay.call("PUT", "/v1/devices", {"token": fcm_token(1), "platform": "fcm"}, key=key)
    relay.fake.token_status = [500]
    status, body, _ = relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key=key)
    assert (status, body) == (503, {"error": "provider_unavailable"})


def test_no_devices_sends_nothing(relay):
    _, key = relay.enrol()
    body = relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key=key)[1]
    assert body["sent"] == 0 and relay.fake.sends == []


def test_apns_is_refused_until_i3(relay):
    _, key = relay.enrol()
    status, body, _ = relay.call("PUT", "/v1/devices", {"token": "ab" * 32, "platform": "apns"},
                                 key=key)
    assert (status, body) == (422, {"error": "platform_unavailable"})


def test_fake_apns_sender_gets_the_same_payload(tmp_path, account, fake_google):
    """G7: the PushProvider interface carries one payload for both platforms."""
    apns = FakeApns()
    srv, relay = start_relay(tmp_path, account, fake_google, providers_extra={"apns": apns})
    try:
        b, key = relay.enrol()
        relay.call("PUT", "/v1/devices", {"token": "ab" * 32, "platform": "apns"}, key=key)
        relay.call("PUT", "/v1/devices", {"token": fcm_token(1), "platform": "fcm"}, key=key)
        assert relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key=key)[1]["sent"] == 2
        (tok, data, high), = apns.sent
        assert (tok, high) == ("ab" * 32, True)
        assert data == relay.fake.sends[0]["body"]["message"]["data"] == {
            "v": "1", "b": b, "e": EVENT, "p": "1"
        }
    finally:
        srv.shutdown(); srv.server_close(); relay.store.close()


# -- auth -------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"Authorization": "Basic Zm9vOmJhcg=="},
        {"Authorization": "Bearer "},
        {"Authorization": "Bearer hqrk_short"},
        {"Authorization": "Bearer hqrk_" + "A" * 43},
        {"Authorization": "Bearer hqre_" + "A" * 43},
    ],
)
def test_bad_keys_are_401(relay, headers):
    status, body, _ = relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, headers=headers)
    assert (status, body) == (401, {"error": "unauthorized"})


def test_enrolment_needs_a_live_enrolment_token(relay):
    tok = relay.store.create_enrol_token()
    assert relay.call("POST", "/v1/backends", {}, key=tok)[0] == 201
    assert relay.call("POST", "/v1/backends", {}, key=tok)[:2] == (401, {"error": "unauthorized"})
    _, key = relay.enrol()
    assert relay.call("POST", "/v1/backends", {}, key=key)[0] == 401  # a backend key can't enrol
    tok2 = relay.store.create_enrol_token()
    assert relay.call("POST", "/v1/backends", {"name": "agentbox"}, key=tok2)[0] == 400
    assert relay.call("POST", "/v1/backends", {}, key=tok2)[0] == 201  # not spent by the 400


def test_rotate_and_leave(relay):
    b, key = relay.enrol()
    relay.call("PUT", "/v1/devices", {"token": fcm_token(1), "platform": "fcm"}, key=key)
    status, body, _ = relay.call("POST", "/v1/backend/rotate", {}, key=key)
    assert status == 200 and body["backend_id"] == b and body["backend_key"] != key
    new = body["backend_key"]
    assert relay.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key=key)[0] == 401
    assert relay.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key=new)[1]["sent"] == 1
    assert relay.call("DELETE", "/v1/backend", key=new)[0] == 204
    assert relay.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key=new)[0] == 401
    assert relay.store.devices(b) == []


# -- validation ---------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        {"e": EVENT},
        {"e": EVENT, "p": 2},
        {"e": EVENT, "p": True},
        {"e": EVENT, "p": "1"},
        {"e": "short", "p": 1},
        {"e": "has space x", "p": 1},
        {"e": "x" * 65, "p": 1},
        {"e": EVENT, "p": 1, "title": "Approval waiting"},
        {"e": EVENT, "p": 1, "tokens": []},
        {"e": EVENT, "p": 1, "tokens": [fcm_token(1), fcm_token(1)]},
        {"e": EVENT, "p": 1, "tokens": "abc"},
        [EVENT, 1],
    ],
)
def test_event_validation(relay, body):
    _, key = relay.enrol()
    assert relay.call("POST", "/v1/events", body, key=key)[:2] == (400, {"error": "invalid_request"})


@pytest.mark.parametrize(
    "body",
    [
        {"token": fcm_token(1)},
        {"token": fcm_token(1), "platform": "android"},
        {"token": "short", "platform": "fcm"},
        {"token": "bad token with spaces " * 2, "platform": "fcm"},
        {"token": "zz" * 32, "platform": "apns"},
        {"token": fcm_token(1), "platform": "fcm", "device_name": "Kuda's S26"},
    ],
)
def test_register_validation(relay, body):
    _, key = relay.enrol()
    assert relay.call("PUT", "/v1/devices", body, key=key)[0] == 400


def test_transport_limits(relay):
    _, key = relay.enrol()
    big = b'{"e":"' + b"x" * 5000 + b'","p":1}'
    status, body, _ = relay.call("POST", "/v1/events", key=key, raw=big,
                                 headers={"Content-Type": "application/json"})
    assert (status, body) == (413, {"error": "too_large"})
    status, _, _ = relay.call("POST", "/v1/events", key=key, raw=b'{"e":"' + EVENT.encode() + b'","p":1}',
                              headers={"Content-Type": "text/plain"})
    assert status == 415
    status, body, _ = relay.call("POST", "/v1/events", key=key, raw=b"not json",
                                 headers={"Content-Type": "application/json"})
    assert status == 400


def test_chunked_body_is_refused(relay):
    import http.client

    _, key = relay.enrol()
    conn = http.client.HTTPConnection("127.0.0.1", relay.client.port, timeout=10)
    conn.putrequest("POST", "/v1/events")
    conn.putheader("Authorization", f"Bearer {key}")
    conn.putheader("Content-Type", "application/json")
    conn.putheader("Transfer-Encoding", "chunked")
    conn.endheaders()
    conn.send(b"5\r\nhello\r\n0\r\n\r\n")
    resp = conn.getresponse()
    assert resp.status == 411
    conn.close()


# -- rate limits (contract §6) --------------------------------------------------------------------


@pytest.fixture
def tight(tmp_path, account, fake_google):
    limits = Limits(
        events=((3, 60),),
        registrations=((2, 3600),),
        enrolments_per_addr=((2, 3600),),
        rotations=((1, 3600),),
        auth_failures_per_addr=(3, 600),
        alerts=(2, 3600),
        max_devices=2,
    )
    srv, relay = start_relay(tmp_path, account, fake_google, limits=limits)
    yield relay
    srv.shutdown(); srv.server_close(); relay.store.close()


def test_event_rate_limit(tight):
    _, key = tight.enrol()
    for _ in range(3):
        assert tight.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key=key)[0] == 200
    status, body, headers = tight.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key=key)
    assert status == 429 and body["error"] == "rate_limited"
    assert 1 <= body["retry_after"] <= 60 and headers["Retry-After"] == str(body["retry_after"])
    _, other = tight.enrol()  # per backend: another backend is unaffected
    assert tight.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key=other)[0] == 200


def test_alert_cap_downgrades_priority(tight):
    _, key = tight.enrol()
    tight.call("PUT", "/v1/devices", {"token": fcm_token(1), "platform": "fcm"}, key=key)
    ps = [tight.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key=key)[1]["p"] for _ in range(3)]
    assert ps == [1, 1, 0]
    last = tight.fake.sends[-1]["body"]["message"]
    assert last["data"]["p"] == "0" and last["android"]["priority"] == "NORMAL"


def test_registration_limits(tight):
    _, key = tight.enrol()
    assert tight.call("PUT", "/v1/devices", {"token": fcm_token(1), "platform": "fcm"}, key=key)[0] == 201
    assert tight.call("PUT", "/v1/devices", {"token": fcm_token(2), "platform": "fcm"}, key=key)[0] == 201
    assert tight.call("PUT", "/v1/devices", {"token": fcm_token(3), "platform": "fcm"}, key=key)[0] == 429


def test_device_limit_is_409(tmp_path, account, fake_google):
    srv, relay = start_relay(tmp_path, account, fake_google, limits=Limits(max_devices=1))
    try:
        _, key = relay.enrol()
        relay.call("PUT", "/v1/devices", {"token": fcm_token(1), "platform": "fcm"}, key=key)
        status, body, _ = relay.call("PUT", "/v1/devices", {"token": fcm_token(2), "platform": "fcm"},
                                     key=key)
        assert (status, body) == (409, {"error": "device_limit"})
    finally:
        srv.shutdown(); srv.server_close(); relay.store.close()


def test_rotation_limit(tight):
    _, key = tight.enrol()
    status, body, _ = tight.call("POST", "/v1/backend/rotate", {}, key=key)
    assert status == 200
    assert tight.call("POST", "/v1/backend/rotate", {}, key=body["backend_key"])[0] == 429


def test_auth_failures_lock_out_the_address(tight):
    _, key = tight.enrol()
    for _ in range(3):
        assert tight.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key="hqrk_" + "B" * 43)[0] == 401
    # Now even a good key from this address waits.
    assert tight.call("POST", "/v1/events", {"e": EVENT, "p": 0}, key=key)[0] == 429
    assert tight.call("GET", "/v1/health")[0] == 200


def test_enrolment_rate_limit_per_address(tight):
    toks = [tight.store.create_enrol_token() for _ in range(3)]
    assert [tight.call("POST", "/v1/backends", {}, key=t)[0] for t in toks] == [201, 201, 429]


def test_proxy_address_is_used_only_when_trusted():
    from hq_relay.server import client_address

    assert client_address("127.0.0.1", "203.0.113.9", False) == "127.0.0.1"
    assert client_address("127.0.0.1", "198.51.100.1, 203.0.113.9", True) == "203.0.113.9"
    assert client_address("127.0.0.1", None, True) == "127.0.0.1"


# -- logging (SR-16, contract §8) -------------------------------------------------------------------


def test_logs_carry_no_tokens_events_keys_or_payload(relay, caplog):
    caplog.set_level(logging.DEBUG)
    enrol = relay.store.create_enrol_token()
    _, body, _ = relay.call("POST", "/v1/backends", {}, key=enrol)
    b, key = body["backend_id"], body["backend_key"]
    tok = fcm_token(42)
    relay.call("PUT", "/v1/devices", {"token": tok, "platform": "fcm"}, key=key)
    relay.fake.script[tok] = [relay.fake.fcm_error(400, "INVALID_ARGUMENT")]
    relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key=key)
    relay.call("POST", "/v1/events", {"e": EVENT, "p": 1}, key="hqrk_" + "C" * 43)
    relay.call("POST", "/v1/backend/rotate", {}, key=key)
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "POST /v1/events 200" in text and f"b={b}" in text  # ids and counts are fine
    for secret in (tok, tok[:20], EVENT, key, key[5:], enrol, enrol[5:], "ya29.", "APA91b", '"v"'):
        assert secret not in text, secret
    for rec in caplog.records:
        assert not rec.args or all(not isinstance(a, (bytes, dict)) for a in rec.args)


def test_provider_outcome_values_are_stable():
    # C2 and test-push read these names.
    assert [o.value for o in Outcome] == ["ok", "dead", "transient", "failed"]
