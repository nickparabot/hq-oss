"""HTTP tests through Hermes' real auth middlewares (token seam outermost, then the gate) and
core's ``/api/auth/*`` + ``/auth/*`` routes, with the connector router at ``/api/plugins/hq``."""
from __future__ import annotations

import time
from typing import Optional

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from hqclient import DeviceClient

from hermes_cli.dashboard_auth import (
    DashboardAuthProvider, LoginStart, Session, TokenPrincipal, clear_providers, register_provider)
from hermes_cli.dashboard_auth import ws_tickets
from hermes_cli.dashboard_auth.token_auth import clear_token_routes, register_token_route
from hermes_hq_connector.constants import PAIR_REDEEM_PATH, REDEEM_ATTEMPTS_PER_MIN, REDEEM_GLOBAL_PER_MIN
from hermes_hq_connector.routes import build_router
from hermes_hq_connector.sockets import install_ticket_limiter

ORIGIN = "https://hq.test"
OPERATOR_TOKEN = "operator-session-token"
FOREIGN_TOKEN = "foreign-service-token-0123456789"


class _Operator(DashboardAuthProvider):
    """Stands in for the dashboard password/OAuth provider: one fixed operator session."""
    name = "stub-operator"
    display_name = "Operator"

    def start_login(self, *, redirect_uri):
        return LoginStart(redirect_url="x", cookie_payload={})

    def complete_login(self, **_):
        raise NotImplementedError

    def verify_session(self, *, access_token) -> Optional[Session]:
        if access_token == OPERATOR_TOKEN:
            return Session("kuda", "", "Kuda", "", self.name, int(time.time()) + 600, access_token, "")
        return None

    def refresh_session(self, *, refresh_token):
        raise NotImplementedError

    def revoke_session(self, *, refresh_token):
        return None


class _ForeignTokenProvider(_Operator):
    """Another token-route provider (like drain): its principal must not pass pair/redeem."""
    name = "foreign-token"
    supports_token = True
    supports_session = False

    def verify_session(self, *, access_token):
        return None

    def verify_token(self, *, token):
        return TokenPrincipal("svc", self.name, ("drain",)) if token == FOREIGN_TOKEN else None


@pytest.fixture
def app(provider):
    from hermes_cli.dashboard_auth.middleware import gated_auth_middleware
    from hermes_cli.dashboard_auth.routes import router as core_auth_router
    from hermes_cli.dashboard_auth.token_auth import token_auth_middleware

    clear_providers()
    clear_token_routes()
    ws_tickets._reset_for_tests()
    for p in (_Operator(), _ForeignTokenProvider(), provider):
        register_provider(p)
    register_token_route(PAIR_REDEEM_PATH)
    install_ticket_limiter()

    app = FastAPI()
    app.state.auth_required = True
    app.include_router(core_auth_router)
    app.include_router(build_router(lambda: provider), prefix="/api/plugins/hq")
    app.middleware("http")(gated_auth_middleware)
    app.middleware("http")(token_auth_middleware)  # outermost, as in web_server.py
    yield app
    clear_providers()
    clear_token_routes()
    ws_tickets._reset_for_tests()


@pytest.fixture
def http(app):
    with TestClient(app, base_url=ORIGIN) as c:
        yield c


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


OP = bearer(OPERATOR_TOKEN)


def _pair_over_http(http, c: DeviceClient, *, confirm=True) -> str:
    r = http.post("/api/plugins/hq/admin/pairings", headers=OP, json={"label": "Kuda S26"})
    assert r.status_code == 201, r.text
    body = r.json()
    secret = body["uri"].split("&s=")[1].split("&")[0]
    r = http.post(PAIR_REDEEM_PATH, headers=bearer(c.pair_token(pairing_id=body["pairing_id"], secret=secret)))
    assert r.status_code == 201, r.text
    device_id = r.json()["device_id"]
    assert r.json()["status"] == "pending"
    if confirm:
        r = http.post(f"/api/plugins/hq/admin/devices/{device_id}/confirm", headers=OP, json={"approve": True})
        assert r.status_code == 200 and r.json()["status"] == "active"
    c.device_id = device_id
    return device_id


def test_full_pairing_and_device_rest(http):
    c = DeviceClient(ORIGIN)
    device_id = _pair_over_http(http, c)
    r = http.get("/api/plugins/hq/capabilities", headers=bearer(c.device_token()))
    assert r.status_code == 200
    caps = r.json()
    assert caps["connector"]["name"] == "hq-connector"
    assert caps["hermes"]["supported_range"] == ">=0.23.4,<0.24"
    assert caps["session"] == {"device_id": device_id, "provider": "hq-device"}
    assert caps["auth"]["public_origin"] == ORIGIN
    r = http.get("/api/plugins/hq/devices", headers=bearer(c.device_token()))
    assert [d["id"] for d in r.json()["devices"] if d["current"]] == [device_id]
    assert "jwk_x" not in r.text and "secret" not in r.text


def test_pending_device_cannot_use_rest_until_confirmed(http):
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c, confirm=False)
    assert http.get("/api/plugins/hq/capabilities", headers=bearer(c.device_token())).status_code == 401


def test_unauthenticated_and_replayed_requests(http):
    c = DeviceClient(ORIGIN)
    _pair_over_http(http, c)
    assert http.get("/api/plugins/hq/capabilities").status_code == 401
    token = c.device_token()
    assert http.get("/api/plugins/hq/devices", headers=bearer(token)).status_code == 200
    assert http.get("/api/plugins/hq/devices", headers=bearer(token)).status_code == 401  # jti replay


def test_redeem_requires_an_hq_pair_principal(http):
    assert http.post(PAIR_REDEEM_PATH).status_code == 401
    # SA-3: token routes are global; another provider's valid token must not authenticate here.
    r = http.post(PAIR_REDEEM_PATH, headers=bearer(FOREIGN_TOKEN))
    assert r.status_code == 401
    # A device session token is not a pairing proof.
    assert http.post(PAIR_REDEEM_PATH, headers=OP).status_code == 401


def test_redeem_errors_over_http(http):
    r = http.post("/api/plugins/hq/admin/pairings", headers=OP, json={})
    pid = r.json()["pairing_id"]
    c = DeviceClient(ORIGIN)
    r = http.post(PAIR_REDEEM_PATH, headers=bearer(c.pair_token(pairing_id=pid, short_code="0000000000")))
    assert (r.status_code, r.json()) == (401, {"error": "bad_mac"})
    r = http.post(PAIR_REDEEM_PATH, headers=bearer(c.pair_token(pairing_id="ZZZZZZZZ", short_code="0000000000")))
    assert (r.status_code, r.json()) == (410, {"error": "pairing_unavailable"})


def test_redeem_rate_limit(http):
    c = DeviceClient(ORIGIN)
    codes = [http.post(PAIR_REDEEM_PATH, headers=bearer(c.pair_token(pairing_id="ZZZZZZZZ", short_code="0")))
             .status_code for _ in range(REDEEM_ATTEMPTS_PER_MIN + 1)]
    assert codes[:REDEEM_ATTEMPTS_PER_MIN] == [410] * REDEEM_ATTEMPTS_PER_MIN
    assert codes[-1] == 429


def test_redeem_cap_is_per_pairing_so_junk_cannot_hold_a_real_pairing(http):
    """N1: self-signed junk aimed at one pairing_id must not lock out a different, real pairing."""
    junk = DeviceClient(ORIGIN)
    for _ in range(REDEEM_ATTEMPTS_PER_MIN + 1):
        http.post(PAIR_REDEEM_PATH, headers=bearer(junk.pair_token(pairing_id="ZZZZZZZZ", short_code="0")))
    c = DeviceClient(ORIGIN)
    assert _pair_over_http(http, c)


def test_redeem_global_cap(http):
    from hermes_hq_connector.routes import redeem_global_limiter
    for _ in range(REDEEM_GLOBAL_PER_MIN):
        assert redeem_global_limiter.allow("*")
    c = DeviceClient(ORIGIN)
    r = http.post(PAIR_REDEEM_PATH, headers=bearer(c.pair_token(pairing_id="ZZZZZZZZ", short_code="0")))
    assert r.status_code == 429 and r.headers["retry-after"] == "60"


def test_password_login_can_never_pair(http):
    for username in ("pair:ABCD2345", "x"):
        r = http.post("/auth/password-login", json={"provider": "hq-device", "username": username, "password": "y"})
        assert r.status_code == 404  # hq-device is not a password provider (SA-3)


def test_admin_routes_refuse_device_sessions(http):
    c = DeviceClient(ORIGIN)
    device_id = _pair_over_http(http, c)
    for method, path, body in [
        ("post", "/api/plugins/hq/admin/pairings", {}),
        ("post", f"/api/plugins/hq/admin/devices/{device_id}/confirm", {"approve": True}),
        ("patch", f"/api/plugins/hq/admin/devices/{device_id}", {"label": "x"}),
        ("delete", f"/api/plugins/hq/admin/devices/{device_id}", None),
    ]:
        kwargs = {"headers": bearer(c.device_token())}
        if body is not None:
            kwargs["json"] = body
        assert getattr(http, method)(path, **kwargs).status_code == 403, path


def test_revoke_from_another_device(http, store):
    a, b = DeviceClient(ORIGIN), DeviceClient(ORIGIN)
    _pair_over_http(http, a)
    b_id = _pair_over_http(http, b)
    r = http.delete(f"/api/plugins/hq/devices/{b_id}", headers=bearer(a.device_token()))
    assert r.status_code == 200 and r.json()["device"]["status"] == "revoked"
    # B1: the response is honest about the sockets a revoke cannot reach.
    assert r.json()["sockets_not_closed"] == ["kanban-events", "audio"]
    assert "restart the dashboard to drop audio/kanban streams" in r.json()["note"]
    assert store.get_device(b_id).revoked_by == f"hq-device:{a.device_id}"
    assert http.get("/api/plugins/hq/capabilities", headers=bearer(b.device_token())).status_code == 401
    assert http.delete("/api/plugins/hq/devices/d_nope", headers=bearer(a.device_token())).status_code == 404


def test_ws_ticket_with_device_bearer_and_rate_limit(http):
    c = DeviceClient(ORIGIN)
    device_id = _pair_over_http(http, c)
    r = http.post("/api/auth/ws-ticket", headers=bearer(c.device_token()))
    assert r.status_code == 200 and r.json()["ttl_seconds"] == 30
    info = ws_tickets.consume_ticket(r.json()["ticket"])
    assert info["user_id"] == f"hq-device:{device_id}" and info["provider"] == "hq-device"
    statuses = [http.post("/api/auth/ws-ticket", headers=bearer(c.device_token())).status_code for _ in range(30)]
    assert statuses[:29] == [200] * 29 and statuses[29] == 429
    # The operator (another provider) is not limited by the device cap.
    assert http.post("/api/auth/ws-ticket", headers=OP).status_code == 200


def test_revoke_purges_unconsumed_tickets(http):
    c = DeviceClient(ORIGIN)
    device_id = _pair_over_http(http, c)
    ticket = http.post("/api/auth/ws-ticket", headers=bearer(c.device_token())).json()["ticket"]
    r = http.delete(f"/api/plugins/hq/admin/devices/{device_id}", headers=OP)
    assert r.status_code == 200 and r.json()["tickets_purged"] == 1
    with pytest.raises(ws_tickets.TicketInvalid):
        ws_tickets.consume_ticket(ticket)


def test_admin_pairing_status_and_rename(http):
    c = DeviceClient(ORIGIN)
    r = http.post("/api/plugins/hq/admin/pairings", headers=OP, json={"label": "S26", "ttl_seconds": 120})
    body = r.json()
    assert r.headers["cache-control"] == "no-store"
    assert len(body["manual_code"]) == 20  # PPPPPPPP-XXXXX-XXXXX
    secret = body["uri"].split("&s=")[1]
    http.post(PAIR_REDEEM_PATH, headers=bearer(c.pair_token(pairing_id=body["pairing_id"], secret=secret)))
    status = http.get(f"/api/plugins/hq/admin/pairings/{body['pairing_id']}", headers=OP).json()
    assert status["state"] == "redeemed" and status["device"]["status"] == "pending"
    r = http.patch(f"/api/plugins/hq/admin/devices/{status['device']['id']}", headers=OP, json={"label": "Kuda"})
    assert r.json()["label"] == "Kuda"


def test_disabled_connector_answers_503(app, provider):
    from fastapi.routing import APIRouter  # noqa: F401
    app2 = FastAPI()
    app2.include_router(build_router(lambda: None), prefix="/api/plugins/hq")

    @app2.middleware("http")
    async def fake_session(request, call_next):
        request.state.session = Session("kuda", "", "K", "", "stub-operator", 0, "t", "")
        return await call_next(request)

    with TestClient(app2) as c:
        assert c.get("/api/plugins/hq/devices").status_code == 503
        caps = c.get("/api/plugins/hq/capabilities").json()
        assert caps["connector"]["enabled"] is False


@pytest.mark.parametrize("label", [" ", "a\u202eb", "a\u200bb", "a\x85b", "Cafe\u0301"])
def test_admin_labels_are_validated(http, label):
    expected = 201 if not label.strip() else 422  # a blank pairing label means "use the reported name"
    assert http.post("/api/plugins/hq/admin/pairings", headers=OP, json={"label": label}).status_code == expected
    c = DeviceClient(ORIGIN)
    device_id = _pair_over_http(http, c)
    assert http.patch(f"/api/plugins/hq/admin/devices/{device_id}", headers=OP,
                      json={"label": label}).status_code == 422


def test_ws_ticket_mint_is_audited(http, hermes_home):
    from conftest import audit_text
    c = DeviceClient(ORIGIN)
    device_id = _pair_over_http(http, c)
    assert http.post("/api/auth/ws-ticket", headers=bearer(c.device_token())).status_code == 200
    assert f'"device_id":"{device_id}","event":"ws_ticket_mint"' in audit_text(hermes_home)


def test_capabilities_say_which_state_the_business_is_in(http, store):
    """P2: the app must be able to show the allowance and the wall before a seat hits it."""
    import hermes_hq_connector as pkg
    from hq.hq_connector import metering

    pkg._state["wall"] = None  # the wall is a process singleton; do not inherit another test's store
    try:
        c = DeviceClient(ORIGIN)
        device_id = _pair_over_http(http, c)
        today = metering.utc_day()
        with store._conn(write=True) as conn:
            conn.execute("UPDATE devices SET visa_org = 'org_acme', role = 'owner' WHERE id = ?", (device_id,))
            conn.execute(
                "INSERT INTO usage_daily (org_id, day, sessions, messages, input_tokens, output_tokens,"
                " cache_read_tokens, cost_usd) VALUES ('org_acme', ?, 2, 11, 900_000, 0, 0, 2.5)", (today,))
            metering.set_budget(conn, "org_acme", token_allowance=1_000_000, soft_pct=80)

        body = http.get("/api/plugins/hq/capabilities", headers=bearer(c.device_token())).json()
        assert body["features"]["metering"] is True
        usage = body["usage"]
        assert usage["org_id"] == "org_acme" and usage["state"] == metering.STATE_SOFT
        assert usage["pct"] == 90 and usage["actions"]["total"] == 11
        assert usage["message"].startswith("This business is at 90% of its monthly allowance (11 actions)")

        # A device with no Visa org sees no metering panel at all — never another business's numbers.
        other = DeviceClient(ORIGIN)
        _pair_over_http(http, other)
        body2 = http.get("/api/plugins/hq/capabilities", headers=bearer(other.device_token())).json()
        assert body2["usage"] is None and body2["features"]["metering"] is False
    finally:
        pkg._state["wall"] = None
