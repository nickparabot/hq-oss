"""End-to-end: a real HQ conversation writes exactly one ``session_org`` row.

The card's first acceptance criterion, proved against a real ``hermes dashboard`` process and the
real agent loop (stub model, no provider key):

    pair + confirm -> the device carries a Visa org -> ws-ticket -> session.create (source=hq)
    -> prompt.submit -> message.complete -> exactly one session_org row naming that org and device

The Visa *pairing* flow itself is covered by ``test_visa_pair_e2e.py``; here the org is written onto
the device row directly, because what this test is about is the spine, not the sign-in.
"""
from __future__ import annotations

import json
import re
import sqlite3
import time

import pytest
from conftest import ORIGIN
from hqclient import DeviceClient
from stub_llm import StubLLM
from test_e2e_dashboard import _bearer, _http, _ws_connect, dashboard, hermes  # noqa: F401

pytestmark = pytest.mark.e2e

ORG = "1j2fcble9vob"


@pytest.fixture(scope="module")
def stub_llm():
    with StubLLM() as srv:
        yield srv


@pytest.fixture(scope="module")
def e2e_home(tmp_path_factory, stub_llm):
    """The dashboard fixture's home, plus a model routed to the stub (same shape as chat e2e)."""
    from hermes_cli.observability.shared_metrics_consent import OFFER_VERSION
    from conftest import LIVE_HERMES, PLUGIN_DIR
    import shutil

    home = tmp_path_factory.mktemp("attribution-e2e") / "home"
    assert LIVE_HERMES not in home.resolve().parents and home.resolve() != LIVE_HERMES
    home.mkdir(parents=True)
    (home / "config.yaml").write_text(f"""\
model:
  provider: custom
  base_url: {stub_llm.base_url}
  default: stub-model
  context_length: 128000
agent:
  api_max_retries: 1
telemetry:
  shared_metrics:
    enabled: false
    send: false
    offer_version: {OFFER_VERSION}
hq:
  public_origin: {ORIGIN}
  deployment: managed
voice:
  client_direct: false
dashboard:
  public_url: https://ai.test
plugins:
  enabled: [hq]
""", encoding="utf-8")
    (home / ".env").write_text("OPENAI_API_KEY=sk-stub-e2e\n", encoding="utf-8")
    shutil.copytree(PLUGIN_DIR, home / "plugins" / "hq", ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    return home


def _rpc(ws, seq: int, method: str, params: dict, *, timeout: float = 60) -> dict:
    ws.send(json.dumps({"jsonrpc": "2.0", "id": seq, "method": method, "params": params}))
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for line in ws.recv(timeout=max(0.1, deadline - time.monotonic())).splitlines():
            obj = json.loads(line)
            if obj.get("id") == seq:
                return obj
    raise AssertionError(f"no reply to {method}")


def _session_org_rows(home) -> list[dict]:
    db = home / "hq" / "hq.db"
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute("SELECT * FROM session_org")]
    finally:
        conn.close()


def test_a_new_hq_conversation_writes_one_session_org_row(e2e_home, dashboard, stub_llm):  # noqa: F811
    http = _http(dashboard)

    # 1. Pair and confirm a phone (the operator path).
    r = hermes(e2e_home, "hq", "pair", "--label", "attribution e2e", "--no-wait", "--no-qr")
    assert r.returncode == 0, r.stdout + r.stderr
    m = re.search(r"code ([0-9A-Za-z]+-[0-9A-Z]{5}-[0-9A-Z]{5})", r.stdout)
    assert m, r.stdout
    pairing_id, a, b = m.group(1).rsplit("-", 2)
    phone = DeviceClient(ORIGIN)
    tok = phone.pair_token(pairing_id=pairing_id, short_code=f"{a}-{b}", name="Attribution Phone")
    r = http.post("/api/plugins/hq/pair/redeem", headers={"Authorization": f"Bearer {tok}"})
    assert r.status_code == 201, r.text
    phone.device_id = r.json()["device_id"]
    r = hermes(e2e_home, "hq", "devices", "confirm", phone.device_id)
    assert r.returncode == 0, r.stdout + r.stderr

    # 2. This phone is a Visa owner of one business (the sign-in flow is another test's job).
    db = e2e_home / "hq" / "hq.db"
    conn = sqlite3.connect(db)
    conn.execute("UPDATE devices SET role = 'owner', visa_sub = 'sub-e2e', visa_org = ? WHERE id = ?",
                 (ORG, phone.device_id))
    conn.commit()
    conn.close()

    # 3. A real conversation: session.create with source=hq, then one prompt through the agent loop.
    r = http.post("/api/auth/ws-ticket", headers=_bearer(phone))
    assert r.status_code == 200, r.text
    ws = _ws_connect(dashboard["port"], r.json()["ticket"])
    try:
        assert "gateway.ready" in ws.recv(timeout=30)
        created = _rpc(ws, 1, "session.create", {"source": "hq"})
        sid = created["result"]["session_id"]
        assert sid
        _rpc(ws, 2, "prompt.submit", {"session_id": sid, "text": "hello from the attribution e2e"})
        # The turn is done when the stub has answered; the row is written at session start, so a
        # short wait is enough, but wait for the turn so the test proves the real path, not a race.
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline and not stub_llm.requests:
            time.sleep(0.2)
        assert stub_llm.requests, "no turn reached the stub model"
    finally:
        ws.close()

    # 4. Exactly one row, naming the right org and the right device.
    rows = _session_org_rows(e2e_home)
    assert len(rows) == 1, rows
    assert rows[0]["org_id"] == ORG
    assert rows[0]["device_id"] == phone.device_id
    assert rows[0]["session_id"]

    # 5. The usage view reports it under the business, and says "unattributed" for nothing here.
    r = hermes(e2e_home, "hq", "usage", "--days", "1")
    assert r.returncode == 0, r.stdout + r.stderr
    assert "UNATTRIBUTED" in r.stdout
    assert "sessions    0" in r.stdout.split("UNATTRIBUTED")[1], r.stdout
