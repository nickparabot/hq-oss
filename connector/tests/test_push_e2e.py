"""End-to-end C2 with a real ``hermes dashboard`` and the plugin installed into a throwaway home,
several processes, and the strict fake relay (tests/fakerelay.py) on loopback:

operator CLI enrols the backend with the relay -> phone pairs -> phone hands its FCM token to the
backend -> the dashboard's sender registers it at the relay -> in ANOTHER process, ``hermes kanban``
blocks a card with kind ``needs_input`` -> that process's hook writes the outbox -> the dashboard's
sender pushes ``{e, p}`` to the relay -> the phone fetches ``/events/<e>`` and gets the card.
The relay never sees a title, reason, hostname or profile (R4).
"""
from __future__ import annotations

import os
import re
import time

import pytest
from conftest import ORIGIN, fcm_token
from hqclient import DeviceClient
from test_e2e_dashboard import _bearer, _http, dashboard, e2e_home, hermes  # noqa: F401  (fixtures)

pytestmark = pytest.mark.e2e


@pytest.fixture(scope="module")
def relay():
    import fakerelay
    srv, fake = fakerelay.start()
    yield fake
    srv.shutdown()
    srv.server_close()


def _wait(pred, timeout=20.0, step=0.2):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = pred()
        if value:
            return value
        time.sleep(step)
    return None


def test_kanban_needs_input_in_another_process_reaches_the_relay(e2e_home, dashboard, relay):  # noqa: F811
    http = _http(dashboard)

    # 1. Operator enrols this backend with the relay (CLI process, token from a 0600 file).
    tok = e2e_home / "enrol-token"
    tok.write_text(relay.new_enrol_token())
    os.chmod(tok, 0o600)
    r = hermes(e2e_home, "hq", "relay", "enrol", "--url", relay.url, "--token-file", str(tok))
    assert r.returncode == 0, r.stdout + r.stderr
    (backend_id,) = relay.backends.values()
    assert backend_id in r.stdout and tok.read_text() not in r.stdout + r.stderr

    # 2. Pair a phone (CLI pairing, token-route redeem, CLI confirm).
    r = hermes(e2e_home, "hq", "pair", "--label", "push phone", "--no-wait", "--no-qr")
    assert r.returncode == 0, r.stdout + r.stderr
    pairing_id, a, b = re.search(r"code ([0-9A-Za-z]+-[0-9A-Z]{5}-[0-9A-Z]{5})", r.stdout).group(1).rsplit("-", 2)
    phone = DeviceClient(ORIGIN)
    redeem = http.post("/api/plugins/hq/pair/redeem", headers={
        "Authorization": f"Bearer {phone.pair_token(pairing_id=pairing_id, short_code=f'{a}-{b}')}"})
    assert redeem.status_code == 201, redeem.text
    phone.device_id = redeem.json()["device_id"]
    assert hermes(e2e_home, "hq", "devices", "confirm", phone.device_id).returncode == 0

    # 3. The dashboard process runs the sender.
    caps = http.get("/api/plugins/hq/capabilities", headers=_bearer(phone)).json()
    assert caps["push"]["enrolled"] is True and caps["push"]["backend_id"] == backend_id
    assert caps["push"]["sender_running"] is True, caps["push"]

    # 4. Phone hands its push token to its backend; the sender registers it at the relay.
    r = http.post("/api/plugins/hq/push/registration", headers=_bearer(phone),
                  json={"token": fcm_token(42), "platform": "fcm"})
    assert r.status_code == 200 and r.json()["backend_id"] == backend_id, r.text
    assert _wait(lambda: relay.devices.get(backend_id) == {fcm_token(42): "fcm"}), relay.devices

    # 5. Another process blocks a Kanban card for a human.
    r = hermes(e2e_home, "kanban", "create", "Name the product (SECRET-TITLE)", "--assignee", "meredith")
    assert r.returncode == 0, r.stdout + r.stderr
    task_id = re.search(r"Created (t_[0-9a-z]+)", r.stdout).group(1)
    r = hermes(e2e_home, "kanban", "block", task_id, "Options: A or B (SECRET-REASON)", "--kind", "needs_input")
    assert r.returncode == 0, r.stdout + r.stderr

    # 6. The dashboard's sender pushes it within the AC-45 budget (far less, here).
    t0 = time.monotonic()
    send = _wait(lambda: next((s for s in relay.sends if s["delivered"] == [fcm_token(42)]
                               and s["p"] == 0), None), timeout=30)
    assert send is not None, f"no push reached the relay: {relay.sends} {relay.calls}"
    assert time.monotonic() - t0 < 30
    assert set(send) == {"b", "e", "p", "tokens", "delivered"} and send["b"] == backend_id
    # Nothing but ids and the priority crossed to the relay, in any request body or header.
    seen = repr(relay.headers_seen) + repr(relay.sends) + repr(relay.calls)
    for leak in ("SECRET-TITLE", "SECRET-REASON", "meredith", "ai.test", "hq.test", task_id):
        assert leak not in seen, leak

    # 7. The phone fetches the event over its own authenticated TLS.
    ev = http.get(f"/api/plugins/hq/events/{send['e']}", headers=_bearer(phone))
    assert ev.status_code == 200, ev.text
    body = ev.json()
    assert body["kind"] == "needs_input" and body["state"] == "open" and body["channel"] == "hq.decisions"
    assert body["target"] == {"type": "task", "board": "default", "task_id": task_id}
    inbox = http.get("/api/plugins/hq/inbox", headers=_bearer(phone)).json()
    assert [i["task"]["title"] for i in inbox["items"] if i["kind"] == "needs_input"] == [
        "Name the product (SECRET-TITLE)"]

    # 8. Record the answer before delivering it (AC-26); the CLI lists it.
    d = http.post("/api/plugins/hq/decisions", headers=_bearer(phone), json={
        "client_ref": "e2e-decision-1", "item_kind": "needs_input", "item_ref": f"task:default:{task_id}",
        "profile": "meredith", "question_snapshot": "Options: A or B", "options_snapshot": ["A", "B"],
        "recommended": "A", "chosen": "B"})
    assert d.status_code == 201, d.text
    r = hermes(e2e_home, "hq", "decisions")
    assert r.returncode == 0 and d.json()["decision_id"] in r.stdout, r.stdout + r.stderr

    # 9. Revoke from the CLI: the relay forgets the phone's token.
    assert hermes(e2e_home, "hq", "devices", "revoke", phone.device_id).returncode == 0
    assert _wait(lambda: relay.devices.get(backend_id) == {}), relay.devices
