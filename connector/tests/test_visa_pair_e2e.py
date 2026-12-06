"""End-to-end (C-V2 + SR-43 / PO-1): a real ``hermes dashboard`` with the plugin and ``hq.visa``
enabled, a static JWKS file from the LOCAL fake Visa issuer, and the reference client doing what the
phone does.

The tenant's org MFA is attested (``hq.visa.first_owner_auto_adopt: true`` plus a recorded
``first_owner_mfa_attested_at``), which is the only configuration in which the first owner phone
auto-adopts (Anton's SR-43 verdict, P1):

1. Ayanda (first owner) pairs through Visa -> **201 active in that one call** (``first_owner: true``,
   ``approver: "owner"``, a numeric ``pending_until``) -> her token is accepted on the very next
   request. No pending row, no pending screen, no app release needed.
2. ``hermes hq devices`` shows her active, ``visa:owner``, ``APPROVED BY visa:first-owner``.
3. Kuda (viewer seat) pairs -> **pending**, ``approver: "owner"``, 10 min; ``hermes hq devices
   confirm`` refuses it (SR-41 intact) and Ayanda's phone approves it with its approval key.
4. Both records of the auto-adopt exist: ``first_owner_adopted`` in ``audit.log`` and
   ``device_paired`` in the ``hq.security`` outbox — same timestamp, same device id.
5. Ayanda's phone is revoked -> a new owner registration is **409 owner_recovery_unsupported**
   (PO-6: auto-adopt is a bootstrap, never a way back in).

The no-attestation fallback (first owner -> pending -> ops confirm) is covered by
``test_visa_pair.py::test_first_owner_without_attestation_waits_for_ops`` and
``test_a_stale_attestation_falls_back_to_ops``. Nothing here reaches Visa: the tenant can't either.
"""
from __future__ import annotations

import json
import shutil
import sqlite3
import time

import pytest
from conftest import LIVE_HERMES, ORIGIN, PLUGIN_DIR
from fakevisa import ORG, OWNER_SUB, VIEWER_SUB, FakeVisa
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
    attested = time.strftime("%Y-%m-%d", time.gmtime())
    (home / "config.yaml").write_text(
        f"hq:\n  public_origin: {ORIGIN}\n  deployment: managed\n" + visa.config_block(jwks)
        # SR-43 / PO-1 P1: the ops-attested org MFA state (what `provision.py mfa verify` proves).
        + f"    first_owner_auto_adopt: true\n    first_owner_mfa_attested_at: \"{attested}\"\n"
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


def test_first_owner_auto_adopts_and_sr41_holds_against_a_real_dashboard(e2e_home, dashboard, visa):  # noqa: F811
    http = _http(dashboard)

    # Doctor sees the Visa block and its key file, and no attestation warning (both keys are set).
    r = hermes(e2e_home, "hq", "doctor")
    assert r.returncode == 0, r.stdout + r.stderr
    assert "first_owner" not in r.stdout.lower(), r.stdout

    # 1. Ayanda (first owner): challenge -> (Visa sign-in, faked) -> /pair/visa -> ACTIVE, one call.
    ayanda = DeviceClient(ORIGIN)
    r = ayanda.pair_with_visa(_post(http), _sign_in(visa, "owner", OWNER_SUB, "ayanda@example.test"))
    assert r.status_code == 201, r.text
    body = r.json()
    assert (body["status"], body["role"], body["approver"]) == ("active", "owner", "owner"), body
    assert body["first_owner"] is True
    assert isinstance(body["pending_until"], int)  # the shipped app needs a number here
    # No pending screen: the phone's token works on the very next request.
    caps = http.get("/api/plugins/hq/capabilities", headers=_bearer(ayanda))
    assert caps.status_code == 200, caps.text
    assert caps.json()["auth"]["role"] == "owner" and caps.json()["auth"]["visa"]["enabled"] is True

    # 2. `hermes hq devices`: active, an owner, approved by visa:first-owner — and no pending row.
    rows = json.loads(hermes(e2e_home, "hq", "devices", "--json").stdout)
    assert [d["id"] for d in rows] == [ayanda.device_id], rows
    assert rows[0]["status"] == "active" and rows[0]["confirmed_at"] is not None
    assert rows[0]["approved_by"] == "visa:first-owner"
    assert rows[0]["visa_email"] == "a\u2026@example.test"
    table = hermes(e2e_home, "hq", "devices").stdout
    assert "visa:owner" in table and "visa:first-owner" in table, table
    assert "waits for" not in table, table

    # 3. Kuda (viewer seat): still SR-41 — pending for the OWNER; ops cannot confirm it.
    kuda = DeviceClient(ORIGIN)
    r = kuda.pair_with_visa(_post(http), _sign_in(visa, "viewer", VIEWER_SUB, "kuda@example.test"),
                            name="Kuda's phone")
    assert r.status_code == 201 and r.json()["approver"] == "owner", r.text
    assert r.json()["first_owner"] is False and r.json()["status"] == "pending"
    r = hermes(e2e_home, "hq", "devices", "confirm", kuda.device_id)
    assert r.returncode != 0 and "owner phone" in r.stdout, r.stdout
    assert "waits for an owner phone" in hermes(e2e_home, "hq", "devices").stdout
    # ...and the owner phone approves it with its Class 3 approval key.
    listing = http.get("/api/plugins/hq/devices", headers=_bearer(ayanda)).json()["devices"]
    join = next(d for d in listing if d["id"] == kuda.device_id)["join"]
    assert join["role"] == "viewer" and join["jkt"] == kuda.jkt and join["email"] == "k\u2026@example.test"
    r = http.post(f"/api/plugins/hq/devices/{kuda.device_id}/confirm-by-owner", headers=_bearer(ayanda),
                  json=ayanda.owner_approval(join=join, device_id=kuda.device_id))
    assert r.status_code == 200 and r.json()["status"] == "active", r.text
    assert http.get("/api/plugins/hq/inbox", headers=_bearer(kuda)).status_code == 200
    r = http.post("/api/plugins/hq/decisions", headers=_bearer(kuda), json={
        "client_ref": "c-0001-abcdef", "item_kind": "approval", "item_ref": "approval:x",
        "question_snapshot": "q", "options_snapshot": ["once", "deny"], "chosen": "once"})
    assert (r.status_code, r.json()) == (403, {"error": "role"})

    # 4. The two records of the auto-adopt: audit.log line and the hq.security outbox event.
    events = [json.loads(x) for x in (e2e_home / "hq" / "audit.log").read_text().splitlines()]
    adopted = [e for e in events if e["event"] == "first_owner_adopted"]
    ok = [e for e in events if e["event"] == "visa_pair" and e.get("outcome") == "ok"
          and e.get("role") == "owner"]
    assert len(adopted) == 1 and adopted[0]["device_id"] == ayanda.device_id, events
    assert adopted[0]["org"] == ORG and isinstance(adopted[0]["auth_time"], int)
    assert ok[0]["status"] == "active" and ok[0]["approver"] == "owner"
    conn = sqlite3.connect(e2e_home / "hq" / "hq.db")  # read-only check of the outbox row
    try:
        paired = conn.execute("SELECT kind, created_at FROM push_events WHERE kind = 'device_paired'"
                              " AND ref_id = ?", (ayanda.device_id,)).fetchall()
    finally:
        conn.close()
    # AC-FO-7: the outbox event written in the same transaction carries the audit line's timestamp.
    assert paired == [("device_paired", adopted[0]["ts"])], paired
    assert adopted[0]["ts"] == ok[0]["ts"]
    # Never a secret in the trail (SR-48): no raw email, no token material.
    text = (e2e_home / "hq" / "audit.log").read_text()
    assert "ayanda@example.test" not in text and "eyJ" not in text

    # 5. PO-6 / AC-104: ops break-glass removes the only owner phone; a new owner registration is
    # then a 72 h recovery, never an instant way back in.
    assert hermes(e2e_home, "hq", "devices", "revoke", ayanda.device_id, "--force").returncode == 0
    again = DeviceClient(ORIGIN)
    r = again.pair_with_visa(_post(http), _sign_in(visa, "owner", OWNER_SUB, "ayanda@example.test"),
                             name="Ayanda's new phone")
    assert r.status_code == 201 and r.json()["approver"] == "recovery", r.text


def test_cli_paired_phone_links_to_visa_and_then_approves_the_owners_next_phone(e2e_home, dashboard, visa):  # noqa: F811
    """SR-43's pilot path, end to end against a real dashboard.

    Ayanda pairs her phone by QR/CLI first (D11 3a, shipped), then links that SAME phone to Visa.
    Before the link step this dead-ended on `owner_recovery_unsupported`. After it, the phone is
    an active owner device with a Visa identity, on the row it already had, and it approves the
    owner's next phone with its approval key (SR-41).
    """
    import re
    http = _http(dashboard)

    # 1. QR/CLI pairing from the CLI, as the pilot does it, then the operator confirms it.
    r = hermes(e2e_home, "hq", "pair", "--label", "Ayanda S23", "--no-wait", "--no-qr")
    assert r.returncode == 0, r.stdout + r.stderr
    m = re.search(r"code ([0-9A-Za-z]+-[0-9A-Z]{5}-[0-9A-Z]{5})", r.stdout)
    assert m, r.stdout
    pairing_id, a, b = m.group(1).rsplit("-", 2)
    phone = DeviceClient(ORIGIN)
    r = http.post("/api/plugins/hq/pair/redeem", headers={"Authorization": "Bearer " + phone.pair_token(
        pairing_id=pairing_id, short_code=f"{a}-{b}", name="Ayanda S23")})
    assert r.status_code == 201, r.text
    phone.device_id = r.json()["device_id"]
    r = hermes(e2e_home, "hq", "devices", "confirm", phone.device_id)
    assert r.returncode == 0, r.stdout + r.stderr
    assert http.get("/api/plugins/hq/capabilities", headers=_bearer(phone)).json()["auth"]["role"] == "operator"

    # 2. The phone links its own Visa account: same device id, identity attached in place.
    r = phone.link_with_visa(_post(http), _sign_in(visa, "owner", OWNER_SUB, "ayanda@example.test"))
    assert r.status_code == 201, r.text
    body = r.json()
    assert (body["applied"], body["role"], body["device_id"]) == (True, "owner", phone.device_id)
    caps = http.get("/api/plugins/hq/capabilities", headers=_bearer(phone)).json()
    assert caps["auth"]["role"] == "owner" and caps["auth"]["visa"]["enabled"] is True
    r = hermes(e2e_home, "hq", "devices")
    assert phone.device_id in r.stdout and f"visa:owner" in r.stdout.split(phone.device_id)[1].split("\n")[0], r.stdout

    # 3. The owner's next phone now waits for THIS phone, and this phone approves it.
    second = DeviceClient(ORIGIN)
    r = second.pair_with_visa(_post(http), _sign_in(visa, "owner", OWNER_SUB, "ayanda@example.test"),
                              name="Ayanda's new phone")
    assert r.status_code == 201 and r.json()["approver"] == "owner", r.text
    rows = http.get("/api/plugins/hq/devices", headers=_bearer(phone)).json()["devices"]
    join = next(d for d in rows if d["id"] == second.device_id)["join"]
    r = http.post(f"/api/plugins/hq/devices/{second.device_id}/confirm-by-owner", headers=_bearer(phone),
                  json=phone.owner_approval(join=join, device_id=second.device_id))
    assert r.status_code == 200 and r.json()["status"] == "active", r.text

    # 4. The identity change is on disk with ids and roles only (SR-48).
    events = [json.loads(x) for x in (e2e_home / "hq" / "audit.log").read_text().splitlines()]
    links = [e for e in events if e["event"] == "visa_link_acquired"]
    assert links and links[-1]["outcome"] == "ok" and links[-1]["device_id"] == phone.device_id
    assert links[-1]["role"] == "owner" and links[-1]["sub"] == OWNER_SUB
    assert "ayanda@example.test" not in (e2e_home / "hq" / "audit.log").read_text()


def test_a_phone_that_was_never_paired_cannot_link_and_recovery_stays_closed(e2e_home, dashboard, visa):  # noqa: F811
    import json as _json
    http = _http(dashboard)

    # A sign-in from a key that is on no device row links nothing: it must pair (or register) first.
    stranger = DeviceClient(ORIGIN)
    r = stranger.link_with_visa(_post(http), _sign_in(visa, "owner", OWNER_SUB, "ayanda@example.test"))
    assert (r.status_code, r.json()) == (404, {"error": "unknown_device"}), r.text

    # ...and recovery is unchanged by the link: with every phone revoked, an owner sign-in on a NEW
    # phone is a 72 h recovery (AC-104), never a way back in.
    rows = _json.loads(hermes(e2e_home, "hq", "devices", "--json").stdout)
    assert rows, "the linked phone should be in `hermes hq devices`"
    for row in rows:
        assert hermes(e2e_home, "hq", "devices", "revoke", row["id"], "--force").returncode == 0
    fresh = DeviceClient(ORIGIN)
    r = fresh.pair_with_visa(_post(http), _sign_in(visa, "owner", OWNER_SUB, "ayanda@example.test"))
    assert r.status_code == 201 and r.json()["approver"] == "recovery", r.text
