"""End-to-end (C-V2): a real ``hermes dashboard`` with the plugin and ``hq.visa`` enabled, a static
JWKS file from the LOCAL fake Visa issuer, and the reference client doing what the phone does.

Ayanda (owner) pairs through Visa -> pending -> ops confirm with ``hermes hq devices confirm`` (a
separate process, Q-3a) -> active. Kuda (viewer) pairs -> pending -> ops CANNOT confirm (SR-41) ->
Ayanda's phone approves with its approval key -> Kuda is active and read-only on the connector's
routes. Nothing here reaches Visa: the tenant can't either.
"""
from __future__ import annotations

import json
import shutil

import pytest
from conftest import LIVE_HERMES, ORIGIN, PLUGIN_DIR
from fakevisa import OWNER_SUB, VIEWER_SUB, FakeVisa
from hqclient import DeviceClient
from test_e2e_dashboard import PUBLIC_HOST, _http, dashboard, hermes  # noqa: F401 (fixture reuse)

pytestmark = pytest.mark.e2e


@pytest.fixture(scope="module")
def visa():
    return FakeVisa(origin=ORIGIN)


@pytest.fixture(scope="module")
def e2e_home(tmp_path_factory, visa):
    home = tmp_path_factory.mktemp("e2e-visa") / "home"
    assert LIVE_HERMES not in home.resolve().parents and home.resolve() != LIVE_HERMES
    home.mkdir(parents=True)
    jwks = visa.write_jwks(home / "hq" / "visa-jwks.json")
    (home / "config.yaml").write_text(
        f"hq:\n  public_origin: {ORIGIN}\n  deployment: managed\n" + visa.config_block(jwks)
        + f"voice:\n  client_direct: false\ndashboard:\n  public_url: https://{PUBLIC_HOST}\n"
        + "plugins:\n  enabled: [hq]\n", encoding="utf-8")
    shutil.copytree(PLUGIN_DIR, home / "plugins" / "hq", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    return home


def _post(http):
    return lambda path, headers, body: http.post(path, headers=headers, json=body)


def _sign_in(visa, role, sub, email):
    return lambda nonce: (visa.tenant_token(role, sub=sub), visa.id_token(nonce=nonce, sub=sub, email=email))


def _bearer(c: DeviceClient) -> dict:
    return {"Authorization": f"Bearer {c.device_token()}"}


def test_owner_then_viewer_through_visa_against_a_real_dashboard(e2e_home, dashboard, visa):  # noqa: F811
    http = _http(dashboard)

    # Doctor sees the Visa block and its key file (C-V1), and the tenant holds no Visa secret.
    r = hermes(e2e_home, "hq", "doctor")
    assert r.returncode == 0, r.stdout + r.stderr

    # 1. Ayanda: challenge -> (Visa sign-in, faked) -> /pair/visa -> pending for ops.
    ayanda = DeviceClient(ORIGIN)
    r = ayanda.pair_with_visa(_post(http), _sign_in(visa, "owner", OWNER_SUB, "ayanda@example.test"))
    assert r.status_code == 201, r.text
    assert (r.json()["status"], r.json()["role"], r.json()["approver"]) == ("pending", "owner", "ops")
    assert http.get("/api/plugins/hq/capabilities", headers=_bearer(ayanda)).status_code == 401

    # 2. Ops list it (role column) and confirm after the voice check, from another process.
    r = hermes(e2e_home, "hq", "devices")
    assert ayanda.device_id in r.stdout and "visa:owner (waits for ops)" in r.stdout, r.stdout
    r = hermes(e2e_home, "hq", "devices", "confirm", ayanda.device_id)
    assert r.returncode == 0 and "a\u2026@example.test" in r.stdout, r.stdout + r.stderr
    caps = http.get("/api/plugins/hq/capabilities", headers=_bearer(ayanda)).json()
    assert caps["auth"]["role"] == "owner" and caps["auth"]["visa"]["enabled"] is True

    # 3. Kuda (viewer seat): pending for the OWNER; ops can't confirm it.
    kuda = DeviceClient(ORIGIN)
    r = kuda.pair_with_visa(_post(http), _sign_in(visa, "viewer", VIEWER_SUB, "kuda@example.test"),
                            name="Kuda's phone")
    assert r.status_code == 201 and r.json()["approver"] == "owner", r.text
    r = hermes(e2e_home, "hq", "devices", "confirm", kuda.device_id)
    assert r.returncode != 0 and "owner phone" in r.stdout, r.stdout

    # 4. Ayanda's phone sees the join request and approves with its approval key (SR-41).
    rows = http.get("/api/plugins/hq/devices", headers=_bearer(ayanda)).json()["devices"]
    join = next(d for d in rows if d["id"] == kuda.device_id)["join"]
    assert join["role"] == "viewer" and join["jkt"] == kuda.jkt and join["email"] == "k\u2026@example.test"
    r = http.post(f"/api/plugins/hq/devices/{kuda.device_id}/confirm-by-owner", headers=_bearer(ayanda),
                  json=ayanda.owner_approval(join=join, device_id=kuda.device_id))
    assert r.status_code == 200 and r.json()["status"] == "active", r.text

    # 5. Kuda reads, but the connector's write routes refuse a viewer.
    assert http.get("/api/plugins/hq/inbox", headers=_bearer(kuda)).status_code == 200
    r = http.post("/api/plugins/hq/decisions", headers=_bearer(kuda), json={
        "client_ref": "c-0001-abcdef", "item_kind": "approval", "item_ref": "approval:x",
        "question_snapshot": "q", "options_snapshot": ["once", "deny"], "chosen": "once"})
    assert (r.status_code, r.json()) == (403, {"error": "role"})

    # 6. Audit trail (SR-48) on disk: both registrations, the ops confirm and the owner approval.
    events = [json.loads(x) for x in (e2e_home / "hq" / "audit.log").read_text().splitlines()]
    kinds = [(e["event"], e.get("outcome"), e.get("role")) for e in events
             if e["event"] in ("visa_pair", "device_owner_confirm")]
    assert ("visa_pair", "ok", "owner") in kinds and ("visa_pair", "ok", "viewer") in kinds
    assert ("device_owner_confirm", "ok", "viewer") in kinds
    assert any(e["event"] == "device_confirm" and e.get("device_id") == ayanda.device_id for e in events)
