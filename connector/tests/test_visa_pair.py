"""C-V2: ``POST /pair/visa`` (+ challenge) and ``POST /devices/{id}/confirm-by-owner`` over HTTP,
through Hermes' real auth middlewares, against the LOCAL fake Visa issuer (fakevisa.py).

Covers AC-88 (every reject), AC-90 (connector-route roles), AC-91/AC-92 (pending windows and the
approval chain: first owner -> ops; everything else -> an owner phone's Class 3 signature), SR-38
(challenge + ath + nonce binding, both jtis burned), SR-41, SR-42 (pending cap), SR-48 (audit).
"""
from __future__ import annotations

import json
import secrets
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from fakevisa import (
    CLIENT, DROP, OTHER_CLIENT, OTHER_ORG, OWNER_SUB, STAFF_SUB, SUPPORT_SUB, VIEWER_SUB, FakeVisa)
from hqclient import VISA_CHALLENGE_PATH, VISA_PAIR_PATH, DeviceClient

from conftest import ORIGIN, audit_text, write_config
from hermes_cli.dashboard_auth import clear_providers, register_provider
from hermes_cli.dashboard_auth.token_auth import clear_token_routes, register_token_route

OPERATOR_TOKEN = "operator-session-token"


def _cfg(visa: FakeVisa, jwks) -> str:
    return (f"hq:\n  public_origin: {ORIGIN}\n" + visa.config_block(jwks)
            + "voice:\n  client_direct: false\ndashboard:\n  public_url: https://ai.test\n")


@pytest.fixture
def visa(hermes_home):
    v = FakeVisa(origin=ORIGIN)
    jwks = v.write_jwks(hermes_home / "hq" / "visa-jwks.json")
    write_config(hermes_home, _cfg(v, jwks))
    v.jwks_path = jwks
    return v


@pytest.fixture
def vprovider(visa, runtime_state):
    from hermes_hq_connector.config import load_settings
    from hermes_hq_connector.provider import HqDeviceProvider
    from hermes_hq_connector.store import Store
    s = load_settings()
    assert s.visa.usable, s.visa.findings
    return HqDeviceProvider(s, Store(), runtime_probe=lambda: dict(runtime_state), start_watcher=False)


@pytest.fixture
def http(vprovider):
    from test_routes import _Operator

    from hermes_cli.dashboard_auth.middleware import gated_auth_middleware
    from hermes_cli.dashboard_auth.token_auth import token_auth_middleware
    from hermes_hq_connector.constants import PAIR_REDEEM_PATH, PAIR_VISA_CHALLENGE_PATH, PAIR_VISA_PATH
    from hermes_hq_connector.routes import build_router

    clear_providers()
    clear_token_routes()
    for p in (_Operator(), vprovider):
        register_provider(p)
    for path in (PAIR_REDEEM_PATH, PAIR_VISA_CHALLENGE_PATH, PAIR_VISA_PATH):
        register_token_route(path)
    app = FastAPI()
    app.state.auth_required = True
    app.include_router(build_router(lambda: vprovider), prefix="/api/plugins/hq")
    app.middleware("http")(gated_auth_middleware)
    app.middleware("http")(token_auth_middleware)
    with TestClient(app, base_url=ORIGIN) as c:
        yield c
    clear_providers()
    clear_token_routes()


def bearer(t):
    return {"Authorization": f"Bearer {t}"}


def poster(http):
    return lambda path, headers, body: http.post(path, headers=headers, json=body)


def signer(visa, role, sub, **id_over):
    def sign_in(nonce):
        return visa.tenant_token(role, sub=sub), visa.id_token(nonce=nonce, sub=sub, **id_over)
    return sign_in


def pair(http, visa, role="owner", sub=OWNER_SUB, name="Ayanda's phone", **id_over):
    c = DeviceClient(ORIGIN)
    r = c.pair_with_visa(poster(http), signer(visa, role, sub, **id_over), name=name)
    return c, r


def ops_confirm(vprovider, device_id, approve=True):
    return vprovider.store.confirm_device(device_id, approve=approve, by="cli")


def owner(http, visa, vprovider):
    c, r = pair(http, visa)
    assert r.status_code == 201, r.text
    ops_confirm(vprovider, c.device_id)
    return c


def join_of(http, approver: DeviceClient, device_id: str) -> dict:
    rows = http.get("/api/plugins/hq/devices", headers=bearer(approver.device_token())).json()["devices"]
    return next(d for d in rows if d["id"] == device_id)["join"]


def approve(http, approver, device_id, decision="approve", **over):
    body = approver.owner_approval(join=join_of(http, approver, device_id), device_id=device_id, decision=decision)
    body.update(over)
    return http.post(f"/api/plugins/hq/devices/{device_id}/confirm-by-owner",
                     headers=bearer(approver.device_token()), json=body)


# ---- the pilot path: Ayanda (owner, ops confirm), then Kuda (viewer, Ayanda approves) -------------

def test_first_owner_phone_is_pending_until_ops_confirm(http, visa, vprovider, hermes_home):
    c, r = pair(http, visa)
    assert r.status_code == 201, r.text
    body = r.json()
    assert (body["status"], body["role"], body["approver"]) == ("pending", "owner", "ops")
    assert 1790 <= body["pending_until"] - int(time.time()) <= 1800  # Q-3a: 30 min for the voice check
    assert http.get("/api/plugins/hq/capabilities", headers=bearer(c.device_token())).status_code == 401
    d = ops_confirm(vprovider, c.device_id)
    assert d.status == "active" and d.role == "owner" and d.visa_sub == OWNER_SUB and d.approved_by == "cli"
    caps = http.get("/api/plugins/hq/capabilities", headers=bearer(c.device_token())).json()
    assert caps["auth"]["role"] == "owner" and caps["auth"]["scope"] == "operator"
    assert caps["auth"]["role_enforced"] == "connector_routes_only"
    assert caps["features"]["visa_pair"] is True and caps["protocol"]["visa_pair_token"]["typ"] == "hq-visa-pair+jwt"
    # SR-48: who, which org, role, client, auth_time, approver; never an email, name or token.
    lines = [json.loads(x) for x in audit_text(hermes_home).splitlines()]
    ok = [x for x in lines if x["event"] == "visa_pair" and x["outcome"] == "ok"]
    assert len(ok) == 1 and ok[0]["sub"] == OWNER_SUB and ok[0]["role"] == "owner" and ok[0]["approver"] == "ops"
    assert ok[0]["client_id"] == CLIENT and isinstance(ok[0]["auth_time"], int)
    text = audit_text(hermes_home)
    assert "ayanda@example.test" not in text and "Ayanda\"" not in text and "eyJ" not in text


def test_viewer_phone_needs_the_owner_phone_not_ops(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    kuda, r = pair(http, visa, "viewer", VIEWER_SUB, name="Kuda's phone", email="kuda@example.test")
    assert r.status_code == 201, r.text
    assert (r.json()["status"], r.json()["role"], r.json()["approver"]) == ("pending", "viewer", "owner")
    with pytest.raises(ValueError, match="owner phone"):
        ops_confirm(vprovider, kuda.device_id)  # SR-41: ops can't skip the owner
    join = join_of(http, ayanda, kuda.device_id)
    assert join["visa_sub"] == VIEWER_SUB and join["role"] == "viewer" and join["jkt"] == kuda.jkt
    assert join["email"] == "k\u2026@example.test" and join["approver"] == "owner"
    r = approve(http, ayanda, kuda.device_id)
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "active" and r.json()["role"] == "viewer"
    assert vprovider.store.get_device(kuda.device_id).approved_by == ayanda.device_id
    caps = http.get("/api/plugins/hq/capabilities", headers=bearer(kuda.device_token())).json()
    assert caps["auth"]["role"] == "viewer"


def test_support_seat_is_a_viewer_like_any_other(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    sup, r = pair(http, visa, "viewer", SUPPORT_SUB, name="Muchiround Support", email="support@muchiround.test")
    assert r.status_code == 201 and r.json()["approver"] == "owner"
    assert approve(http, ayanda, sup.device_id).json()["role"] == "viewer"


def test_owner_next_phone_is_approved_by_the_old_phone(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    new, r = pair(http, visa, name="Ayanda's new phone")
    assert r.status_code == 201 and r.json()["approver"] == "owner"
    with pytest.raises(ValueError, match="owner phone"):
        ops_confirm(vprovider, new.device_id)
    assert approve(http, ayanda, new.device_id).json()["status"] == "active"


def test_two_racing_first_owner_phones_only_one_via_ops(http, visa, vprovider):
    a, _ = pair(http, visa)
    b, _ = pair(http, visa, name="Second phone")
    ops_confirm(vprovider, a.device_id)
    with pytest.raises(ValueError, match="already active"):
        ops_confirm(vprovider, b.device_id)


def test_owner_denies(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    kuda, _ = pair(http, visa, "viewer", VIEWER_SUB)
    r = approve(http, ayanda, kuda.device_id, decision="deny")
    assert r.status_code == 200 and r.json()["status"] == "revoked"
    assert vprovider.store.get_device(kuda.device_id).revoked_by == ayanda.device_id


# ---- confirm-by-owner rejects ------------------------------------------------------------------

def test_forged_replayed_and_unauthorised_approvals(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    kuda, _ = pair(http, visa, "viewer", VIEWER_SUB)
    url = f"/api/plugins/hq/devices/{kuda.device_id}/confirm-by-owner"
    join = join_of(http, ayanda, kuda.device_id)
    good = ayanda.owner_approval(join=join, device_id=kuda.device_id)
    # Signed by the TRANSPORT key, not the Class 3 approval key.
    forged = dict(good, signature=ayanda.sign(b"x" * 32))
    assert http.post(url, headers=bearer(ayanda.device_token()), json=forged).json()["error"] == "bad_signature"
    # A signature over "approve" can't be replayed as another decision, or for another role.
    deny_with_approve_sig = dict(good, decision="deny")
    assert http.post(url, headers=bearer(ayanda.device_token()), json=deny_with_approve_sig).status_code == 401
    wrong_challenge = dict(good, challenge=secrets.token_urlsafe(32))
    assert http.post(url, headers=bearer(ayanda.device_token()), json=wrong_challenge).json()["error"] == \
        "challenge_mismatch"
    assert http.post(url, headers=bearer(ayanda.device_token()), json={**good, "x": 1}).status_code == 400
    assert http.post(url, headers=bearer(ayanda.device_token()), json=good).status_code == 200
    # Replay of the same approval: the device is no longer pending and its challenge is gone.
    assert http.post(url, headers=bearer(ayanda.device_token()), json=good).json()["error"] == "not_awaiting_owner"


def test_only_an_owner_device_can_approve(http, visa, vprovider):
    from conftest import active_device
    ayanda = owner(http, visa, vprovider)
    kuda, _ = pair(http, visa, "viewer", VIEWER_SUB)
    approve(http, ayanda, kuda.device_id)
    tendai, _ = pair(http, visa, "staff", STAFF_SUB)
    url = f"/api/plugins/hq/devices/{tendai.device_id}/confirm-by-owner"
    body = kuda.owner_approval(join=join_of(http, ayanda, tendai.device_id), device_id=tendai.device_id)
    assert http.post(url, headers=bearer(kuda.device_token()), json=body).json() == {"error": "role"}
    cli, _dev = active_device(vprovider.store)  # CLI-paired: full scope, but never approves phones
    assert http.post(url, headers=bearer(cli.device_token()), json=body).status_code == 403
    op = http.post(url, headers=bearer(OPERATOR_TOKEN), json=body)
    assert op.status_code == 403
    # The owner can't approve herself (nor any device that isn't waiting for an owner).
    r = http.post(f"/api/plugins/hq/devices/{ayanda.device_id}/confirm-by-owner",
                  headers=bearer(ayanda.device_token()), json=body)
    assert r.json() == {"error": "not_awaiting_owner"}


def test_expired_owner_request_cannot_be_approved(http, visa, vprovider):
    from conftest import fcm_token

    from hermes_hq_connector.push import PushRegistry
    ayanda = owner(http, visa, vprovider)
    kuda, _ = pair(http, visa, "viewer", VIEWER_SUB)
    join = join_of(http, ayanda, kuda.device_id)
    body = ayanda.owner_approval(join=join, device_id=kuda.device_id)
    # An owner denial is a revoke too: the registration must not outlive the device (a pending phone
    # cannot register through the route, so the row is written directly — the invariant is the point).
    registry = PushRegistry(vprovider.store)
    registry.upsert(kuda.device_id, token=fcm_token(11), platform="fcm", channels=None)
    d = vprovider.store.get_device(kuda.device_id)
    with pytest.raises(Exception) as ei:
        vprovider.store.confirm_by_owner(
            kuda.device_id, approver_device_id=ayanda.device_id, decision="approve", challenge=body["challenge"],
            signature=body["signature"], origin=ORIGIN, visa_org=d.visa_org, now=d.pending_until + 1)
    assert getattr(ei.value, "code", "") == "request_expired"
    assert vprovider.store.get_device(kuda.device_id).status == "revoked"
    assert registry.get(kuda.device_id) is None
    assert registry.tombstones() == [fcm_token(11)]


def test_ops_window_expiry_denies(http, visa, vprovider):
    a, _ = pair(http, visa)
    d = vprovider.store.get_device(a.device_id)
    out = vprovider.store.confirm_device(a.device_id, approve=True, by="cli", now=d.pending_until)
    assert out.status == "revoked"


# ---- roles on the connector's own routes (AC-90; Hermes routes need SR-8) ------------------------

DECISION = {"client_ref": "c-0001-abcdef", "item_ref": "approval:abc", "question_snapshot": "q",
            "options_snapshot": ["once", "deny"], "chosen": "once", "item_kind": "approval"}


def test_viewer_is_read_only_and_staff_cannot_approve(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    kuda, _ = pair(http, visa, "viewer", VIEWER_SUB)
    approve(http, ayanda, kuda.device_id)
    tendai, _ = pair(http, visa, "staff", STAFF_SUB)
    approve(http, ayanda, tendai.device_id)

    def post(c, path, body):
        return http.post(path, headers=bearer(c.device_token()), json=body)

    assert post(kuda, "/api/plugins/hq/decisions", DECISION).json() == {"error": "role"}
    assert post(kuda, "/api/plugins/hq/decisions", dict(DECISION, item_kind="clarify", chosen="x")).status_code == 403
    assert post(kuda, "/api/plugins/hq/decisions/dec_" + "a" * 22 + "/delivery",
                {"result": "ok"}).json() == {"error": "role"}
    assert post(tendai, "/api/plugins/hq/decisions", DECISION).json() == {"error": "role"}
    assert post(tendai, "/api/plugins/hq/decisions", dict(DECISION, item_kind="needs_input",
                                                          item_ref="task:default:t_abc", chosen="x")).status_code == 403
    clarify = dict(DECISION, client_ref="c-0002-abcdef", item_kind="clarify", item_ref="clarify:r1", chosen="Blue")
    assert post(tendai, "/api/plugins/hq/decisions", clarify).status_code == 201
    assert post(ayanda, "/api/plugins/hq/decisions", dict(DECISION, client_ref="c-0003-abcdef")).status_code == 201
    for c in (kuda, tendai):
        assert post(c, "/api/plugins/hq/asks/ask_" + "a" * 22 + "/answer", {}).json() == {"error": "role"}
    # Devices: staff/viewer see and revoke only their own; no join requests leak to them.
    rows = http.get("/api/plugins/hq/devices", headers=bearer(kuda.device_token())).json()["devices"]
    assert [d["id"] for d in rows] == [kuda.device_id]
    assert http.delete(f"/api/plugins/hq/devices/{ayanda.device_id}",
                       headers=bearer(kuda.device_token())).json() == {"error": "role"}
    all_rows = http.get("/api/plugins/hq/devices", headers=bearer(ayanda.device_token())).json()["devices"]
    assert {d["role"] for d in all_rows} == {"owner", "viewer", "staff"}
    assert http.delete(f"/api/plugins/hq/devices/{tendai.device_id}",
                       headers=bearer(tendai.device_token())).status_code == 200


# ---- AC-88: every reject on /pair/visa -----------------------------------------------------------

def _challenge(http, c: DeviceClient) -> str:
    r = http.post(VISA_CHALLENGE_PATH, headers=bearer(c.visa_challenge_token()))
    assert r.status_code == 201, r.text
    return r.json()["challenge"]


def _register(http, c, ch, at, idt, **kw):
    return http.post(VISA_PAIR_PATH, headers=bearer(c.visa_pair_token(challenge_b64=ch, visa_token=at, **kw)),
                     json={"visa_token": at, "id_token": idt})


@pytest.mark.parametrize("over,reason", [
    ({"aud": "urn:logto:resource:organizations"}, "aud_generic_org_token"),  # F-2
    ({"organization_id": DROP}, "org_missing"),  # F-3
    ({"organization_id": OTHER_ORG}, "org"),
    ({"aud": "https://other-tenant.hq.test"}, "aud"),
    ({"client_id": OTHER_CLIENT}, "client_id"),
    ({"exp": int(time.time()) - 120, "iat": int(time.time()) - 400}, "time"),
    ({"scope": "hq:approve hq:read"}, "scope"),
])
def test_tenant_token_rejects(http, visa, over, reason):
    c = DeviceClient(ORIGIN)
    ch = _challenge(http, c)
    at = visa.tenant_token("owner", **over)
    r = _register(http, c, ch, at, visa.id_token(nonce=c.visa_nonce(ch)))
    assert (r.status_code, r.json()) == (401, {"error": "visa_token", "reason": reason})


def test_id_token_rejects_stale_sign_in_and_nonce_for_another_key(http, visa):
    c = DeviceClient(ORIGIN)
    ch = _challenge(http, c)
    r = _register(http, c, ch, at := visa.tenant_token(), visa.id_token(nonce=c.visa_nonce(ch), auth_age_s=400))
    assert r.json()["reason"] == "auth_stale"
    other = DeviceClient(ORIGIN)
    ch = _challenge(http, c)
    r = _register(http, c, ch, visa.tenant_token(), visa.id_token(nonce=other.visa_nonce(ch)))
    assert r.json()["reason"] == "nonce"
    del at


def test_ath_binds_the_tenant_token(http, visa):
    c = DeviceClient(ORIGIN)
    ch = _challenge(http, c)
    at, at2 = visa.tenant_token(), visa.tenant_token()
    tok = c.visa_pair_token(challenge_b64=ch, visa_token=at)
    r = http.post(VISA_PAIR_PATH, headers=bearer(tok), json={"visa_token": at2,
                                                             "id_token": visa.id_token(nonce=c.visa_nonce(ch))})
    assert (r.status_code, r.json()) == (401, {"error": "visa_token", "reason": "ath"})


def test_challenge_is_single_use_and_key_bound(http, visa):
    c = DeviceClient(ORIGIN)
    ch = _challenge(http, c)
    r = _register(http, c, ch, visa.tenant_token(), visa.id_token(nonce=c.visa_nonce(ch)))
    assert r.status_code == 201
    c2 = DeviceClient(ORIGIN)
    r = _register(http, c2, ch, visa.tenant_token(), visa.id_token(nonce=c2.visa_nonce(ch)))
    assert r.json()["error"] == "challenge_unavailable"
    # A challenge minted for key A, presented by key B: refused and burned.
    a, b = DeviceClient(ORIGIN), DeviceClient(ORIGIN)
    ch = _challenge(http, a)
    assert _register(http, b, ch, visa.tenant_token(), visa.id_token(nonce=b.visa_nonce(ch))).json()["error"] == \
        "challenge_key_mismatch"
    assert _register(http, a, ch, visa.tenant_token(), visa.id_token(nonce=a.visa_nonce(ch))).json()["error"] == \
        "challenge_unavailable"
    unknown = DeviceClient(ORIGIN)
    fake = secrets.token_urlsafe(32)
    assert _register(http, unknown, fake, visa.tenant_token(),
                     visa.id_token(nonce=unknown.visa_nonce(fake))).status_code == 410


def test_visa_jtis_are_burned(http, visa):
    c = DeviceClient(ORIGIN)
    at = visa.tenant_token()
    ch = _challenge(http, c)
    assert _register(http, c, ch, at, visa.id_token(nonce=c.visa_nonce(ch))).status_code == 201
    c2 = DeviceClient(ORIGIN)
    ch = _challenge(http, c2)
    r = _register(http, c2, ch, at, visa.id_token(nonce=c2.visa_nonce(ch)))
    assert r.json() == {"error": "visa_token", "reason": "replay"}


def test_unknown_kid_alerts_ops(http, visa, hermes_home):
    other = FakeVisa(origin=ORIGIN, kid="rotated-kid-0002")
    c = DeviceClient(ORIGIN)
    ch = _challenge(http, c)
    r = _register(http, c, ch, other.tenant_token(), other.id_token(nonce=c.visa_nonce(ch)))
    assert r.json() == {"error": "visa_token", "reason": "kid_unknown"}
    assert '"event":"visa_jwks_unknown_kid"' in audit_text(hermes_home)


def test_pair_jws_rejects(http, visa):
    from hqclient import VISA_PAIR_HEADER
    c = DeviceClient(ORIGIN)
    # A challenge-stage token can't register, and vice versa (both are token routes).
    assert http.post(VISA_PAIR_PATH, headers=bearer(c.visa_challenge_token()),
                     json={"visa_token": "x", "id_token": "y"}).status_code == 401
    ch = _challenge(http, c)
    reg = c.visa_pair_token(challenge_b64=ch, visa_token="x")
    assert http.post(VISA_CHALLENGE_PATH, headers=bearer(reg)).status_code == 401
    # Signed by a key other than the one in `jwk`.
    other = DeviceClient(ORIGIN)
    head, body, _ = c.visa_challenge_token().split(".")
    forged = f"{head}.{body}.{other.sign(f'{head}.{body}'.encode())}"
    assert http.post(VISA_CHALLENGE_PATH, headers=bearer(forged)).status_code == 401
    # Wrong aud, lifetime > 60 s, extra claims, a different header byte string.
    assert http.post(VISA_CHALLENGE_PATH, headers=bearer(c.visa_challenge_token(aud="https://evil.test"))).status_code == 401
    assert http.post(VISA_CHALLENGE_PATH, headers=bearer(c.visa_challenge_token(lifetime=120))).status_code == 401
    assert http.post(VISA_CHALLENGE_PATH, headers=bearer(c.visa_challenge_token(extra={"role": "owner"}))).status_code == 401
    spaced = c.compact(None, {"stage": "challenge"}, header_segment=__import__("hqclient").b64url(
        json.dumps(VISA_PAIR_HEADER).encode()))
    assert http.post(VISA_CHALLENGE_PATH, headers=bearer(spaced)).status_code == 401
    # The same pair JWS twice (jti).
    tok = c.visa_challenge_token()
    assert http.post(VISA_CHALLENGE_PATH, headers=bearer(tok)).status_code == 201
    assert http.post(VISA_CHALLENGE_PATH, headers=bearer(tok)).status_code == 401
    # A device token is not a pair token.
    assert http.post(VISA_CHALLENGE_PATH, headers=bearer(c.device_token(sub="d_x"))).status_code == 401
    # Body shape.
    ch = _challenge(http, c)
    at = visa.tenant_token()
    tok = c.visa_pair_token(challenge_b64=ch, visa_token=at)
    assert http.post(VISA_PAIR_PATH, headers=bearer(tok), json={"visa_token": at}).status_code == 400


def test_payload_fits_the_edge_segment_cap(visa):
    from hermes_hq_connector.constants import VISA_PAIR_PAYLOAD_SEGMENT_MAX
    c = DeviceClient(ORIGIN)
    for name in ("Ä" * 64, "\U0001F600" * 64, "a" * 64):  # json.dumps escapes: the worst case on the wire
        tok = c.visa_pair_token(challenge_b64=secrets.token_urlsafe(32), visa_token=visa.tenant_token(), name=name)
        assert len(tok.split(".")[1]) <= VISA_PAIR_PAYLOAD_SEGMENT_MAX


# ---- tenant-level rules -------------------------------------------------------------------------

def test_staff_or_viewer_before_any_owner_is_refused(http, visa):
    _, r = pair(http, visa, "viewer", VIEWER_SUB)
    assert (r.status_code, r.json()) == (409, {"error": "owner_not_enrolled"})


def test_owner_recovery_is_refused_until_ac104_ships(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    vprovider.store.revoke_device(ayanda.device_id, by="cli", reason="lost")
    _, r = pair(http, visa, name="Replacement")
    assert (r.status_code, r.json()) == (409, {"error": "owner_recovery_unsupported"})


def test_at_most_three_pending_requests(http, visa, vprovider):
    owner(http, visa, vprovider)
    for i in range(3):
        _, r = pair(http, visa, "viewer", f"user0viewer0000000{i:02d}")
        assert r.status_code == 201
    _, r = pair(http, visa, "viewer", "user0viewer000000099")
    assert (r.status_code, r.json()) == (429, {"error": "too_many_pending"})


def test_keys_cannot_be_reused(http, visa, vprovider):
    ayanda = owner(http, visa, vprovider)
    c = DeviceClient(ORIGIN, key=ayanda.key)  # the owner's transport key again
    r = c.pair_with_visa(poster(http), signer(visa, "viewer", VIEWER_SUB))
    assert (r.status_code, r.json()) == (409, {"error": "key_already_registered"})
    c2 = DeviceClient(ORIGIN)
    c2._approval_key = ayanda.approval_key  # someone else's approval key
    r = c2.pair_with_visa(poster(http), signer(visa, "viewer", VIEWER_SUB))
    assert r.json() == {"error": "key_already_registered"}
    c3 = DeviceClient(ORIGIN)
    c3._approval_key = c3.key  # transport key doubling as approval key
    r = c3.pair_with_visa(poster(http), signer(visa, "viewer", VIEWER_SUB))
    assert r.json() == {"error": "approval_key_reused"}


def test_visa_off_answers_404(http, vprovider, hermes_home):
    from hermes_hq_connector.visa import VisaSettings
    vprovider.settings = type(vprovider.settings)(**{**vprovider.settings.__dict__, "visa": VisaSettings()})
    vprovider._visa_verifier = None
    c = DeviceClient(ORIGIN)
    r = http.post(VISA_CHALLENGE_PATH, headers=bearer(c.visa_challenge_token()))
    assert (r.status_code, r.json()) == (404, {"error": "visa_disabled"})


def test_migration_adds_columns_to_a_c1_database(tmp_path):
    import sqlite3

    from hermes_hq_connector.store import Store
    db = tmp_path / "old.db"
    conn = sqlite3.connect(db)
    conn.executescript("""CREATE TABLE devices (id TEXT PRIMARY KEY, label TEXT NOT NULL, reported_name TEXT NOT NULL
        DEFAULT '', profile TEXT NOT NULL DEFAULT '', jwk_x TEXT NOT NULL, jwk_y TEXT NOT NULL, thumbprint TEXT NOT NULL
        UNIQUE, status TEXT NOT NULL, pairing_id TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, confirmed_at
        INTEGER, last_seen INTEGER, revoked_at INTEGER, revoked_by TEXT NOT NULL DEFAULT '', revoke_reason TEXT NOT
        NULL DEFAULT '');
        INSERT INTO devices (id, label, jwk_x, jwk_y, thumbprint, status, created_at) VALUES
        ('d_old', 'Old', 'x', 'y', 't', 'active', 1);""")
    conn.commit()
    conn.close()
    d = Store(db).get_device("d_old")
    assert d.role == "" and not d.via_visa and d.approval_key is None and d.public_dict()["auth"] == "cli"
