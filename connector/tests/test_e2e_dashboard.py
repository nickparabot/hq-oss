"""End-to-end: a real ``hermes dashboard`` process with the plugin installed into a throwaway
HERMES_HOME (never ~/.hermes), driven the way the app and the operator drive it.

pair (CLI, --no-wait) -> redeem (token route) -> pending refused -> confirm (CLI) -> device bearer
on REST -> ws-ticket -> /api/ws with the gateway subprotocol -> gateway.ready -> revoke (CLI, another
process) -> the live socket closes with 4403 -> the bearer gets 401.

The proxy in front of the dashboard forwards ``Host: <dashboard.public_url host>``; the device
token's ``aud`` is ``hq.public_origin`` (addendum-1 1.1).
"""
from __future__ import annotations

import os
import re
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest
from conftest import LIVE_HERMES, PLUGIN_DIR, ORIGIN
from hqclient import DeviceClient

pytestmark = pytest.mark.e2e

PUBLIC_HOST = "ai.test"
AGENT_DIR = Path(os.environ.get("HQ_HERMES_AGENT_DIR", os.path.expanduser("~/.hermes/hermes-agent")))
# The test interpreter: bin/test builds it on the same Python + site-packages the `hermes` launcher runs.
HERMES_PY = Path(sys.executable)
BOOT = Path(__file__).resolve().parent / "e2e_hermes.py"

CONFIG = f"""\
hq:
  public_origin: {ORIGIN}
  deployment: managed
voice:
  client_direct: false
dashboard:
  public_url: https://{PUBLIC_HOST}
plugins:
  enabled: [hq]
"""


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="module")
def e2e_home(tmp_path_factory):
    home = tmp_path_factory.mktemp("e2e") / "home"
    assert LIVE_HERMES not in home.resolve().parents and home.resolve() != LIVE_HERMES
    home.mkdir(parents=True)
    (home / "config.yaml").write_text(CONFIG, encoding="utf-8")
    shutil.copytree(PLUGIN_DIR, home / "plugins" / "hq",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    return home


def _env(home: Path) -> dict:
    # Drop EVERY inherited HERMES_* variable, not just the dashboard/profile ones: when the suite
    # runs inside a Hermes agent (a kanban worker, a `hermes chat` terminal) the caller's
    # HERMES_KANBAN_DB, HERMES_SESSION_*, HERMES_SINGLE_QUERY_SESSION, HERMES_INTERACTIVE ...
    # leak into the throwaway dashboard. Seen in A3c QA: the leaked single-query marker made the
    # gateway BLOCK dangerous commands instead of asking for approval, and HERMES_KANBAN_DB pointed
    # the test dashboard at the live board.
    env = {k: v for k, v in os.environ.items() if not k.startswith("HERMES_")}
    env.update(HERMES_HOME=str(home), PYTHONDONTWRITEBYTECODE="1", NO_COLOR="1")
    return env


def hermes(home: Path, *args: str, timeout: float = 180) -> subprocess.CompletedProcess:
    """Spawn the CLI in another process.

    The bound is **host-load headroom, not slack**: this runs a real CLI boot on a 15 GiB box with no
    swap, and under full-suite load a 60 s bound was exceeded by a subprocess that takes 56 s in
    isolation (measured 2026-11-20, the `devices revoke` step). A bound whose result depends on what
    else is running is not evidence, so it is generous on purpose — a re-run habit would make a genuine
    failure in a load-insensitive test indistinguishable from this one.
    """
    return subprocess.run([str(HERMES_PY), str(BOOT), *args], cwd=str(AGENT_DIR),
                          env=_env(home), capture_output=True, text=True, timeout=timeout)


@pytest.fixture(scope="module")
def dashboard(e2e_home):
    if not (AGENT_DIR / "hermes_cli").is_dir():
        pytest.fail(f"no Hermes checkout at {AGENT_DIR}")
    port = _free_port()
    log = open(e2e_home / "dashboard.log", "w")
    proc = subprocess.Popen(
        [str(HERMES_PY), str(BOOT), "dashboard", "--host", "127.0.0.1", "--port", str(port),
         "--no-open"], cwd=str(AGENT_DIR), env=_env(e2e_home), stdout=log, stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL, start_new_session=True)
    import httpx
    base = f"http://127.0.0.1:{port}"
    deadline = time.monotonic() + 90
    try:
        while True:
            if proc.poll() is not None:
                pytest.fail("dashboard exited early:\n" + (e2e_home / "dashboard.log").read_text()[-4000:])
            try:
                r = httpx.get(base + "/api/plugins/hq/capabilities", headers={"Host": PUBLIC_HOST}, timeout=2)
                if r.status_code in (401, 403, 200):
                    break
            except httpx.HTTPError:
                pass
            if time.monotonic() > deadline:
                pytest.fail("dashboard did not come up:\n" + (e2e_home / "dashboard.log").read_text()[-4000:])
            time.sleep(0.5)
        yield {"port": port, "base": base, "proc": proc}
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, 15)
            try:
                proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, 9)
        log.close()


def _http(dashboard):
    import httpx
    return httpx.Client(base_url=dashboard["base"], headers={"Host": PUBLIC_HOST}, timeout=10)


def _bearer(client: DeviceClient) -> dict:
    return {"Authorization": f"Bearer {client.device_token()}"}


def _ws_connect(port: int, ticket: str):
    from websockets.sync.client import connect
    sock = socket.create_connection(("127.0.0.1", port))
    return connect(f"ws://{PUBLIC_HOST}/api/ws", sock=sock, origin=f"https://{PUBLIC_HOST}",
                   subprotocols=["hermes-gateway-v1", f"hermes-gateway-ticket.{ticket}"],
                   open_timeout=20, close_timeout=5)


def test_pair_confirm_use_revoke_against_a_real_dashboard(e2e_home, dashboard):
    http = _http(dashboard)

    # Gate is on and hq-device is the only way in: no credential -> 401.
    assert http.get("/api/plugins/hq/capabilities").status_code == 401

    # 1. Operator issues a pairing from the CLI (a separate process).
    r = hermes(e2e_home, "hq", "pair", "--label", "e2e phone", "--no-wait", "--no-qr")
    assert r.returncode == 0, r.stdout + r.stderr
    m = re.search(r"code ([0-9A-Za-z]+-[0-9A-Z]{5}-[0-9A-Z]{5})", r.stdout)
    assert m, r.stdout
    pairing_id, a, b = m.group(1).rsplit("-", 2)

    # 2. Phone redeems over the token route.
    phone = DeviceClient(ORIGIN)
    tok = phone.pair_token(pairing_id=pairing_id, short_code=f"{a}-{b}", name="E2E Phone")
    r = http.post("/api/plugins/hq/pair/redeem", headers={"Authorization": f"Bearer {tok}"})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["status"] == "pending" and body["backend_origin"] == ORIGIN
    phone.device_id = body["device_id"]

    # Single use: the same pairing cannot be redeemed again.
    other = DeviceClient(ORIGIN)
    r = http.post("/api/plugins/hq/pair/redeem", headers={
        "Authorization": f"Bearer {other.pair_token(pairing_id=pairing_id, short_code=f'{a}-{b}')}"})
    assert r.status_code in (401, 410), r.text

    # 3. Pending device is refused until the operator confirms (B.2.3 step 4).
    assert http.get("/api/plugins/hq/capabilities", headers=_bearer(phone)).status_code == 401
    r = hermes(e2e_home, "hq", "devices", "confirm", phone.device_id)
    assert r.returncode == 0, r.stdout + r.stderr

    # 4. Device bearer on REST; a replayed token is refused.
    hdr = _bearer(phone)
    r = http.get("/api/plugins/hq/capabilities", headers=hdr)
    assert r.status_code == 200, r.text
    caps = r.json()
    assert caps["session"]["device_id"] == phone.device_id
    assert caps["auth"]["auth_required"] is True and caps["self_check"]["ok"] is True, caps
    assert http.get("/api/plugins/hq/capabilities", headers=hdr).status_code == 401  # jti replay
    # A device session cannot reach the admin routes.
    assert http.post("/api/plugins/hq/admin/pairings", json={}, headers=_bearer(phone)).status_code in (401, 403)

    # 5. ws-ticket via the device bearer, then /api/ws with the gateway subprotocol.
    r = http.post("/api/auth/ws-ticket", headers=_bearer(phone))
    assert r.status_code == 200, r.text
    ws = _ws_connect(dashboard["port"], r.json()["ticket"])
    try:
        assert ws.subprotocol == "hermes-gateway-v1"
        first = ws.recv(timeout=30)
        assert "gateway.ready" in first, first[:500]

        # 6. Revoke from the CLI (another process): the dashboard's watcher closes the socket.
        r = hermes(e2e_home, "hq", "devices", "revoke", phone.device_id)
        assert r.returncode == 0, r.stdout + r.stderr
        from websockets.exceptions import ConnectionClosed
        deadline = time.monotonic() + 15
        code = None
        while time.monotonic() < deadline:
            try:
                ws.recv(timeout=max(0.1, deadline - time.monotonic()))
            except ConnectionClosed as exc:
                code = exc.rcvd.code if exc.rcvd else None
                break
            except TimeoutError:
                break
        assert code == 4403, f"socket not closed by revoke (close code {code})"
    finally:
        ws.close()

    # 7. The device's tokens stop working everywhere.
    assert http.get("/api/plugins/hq/capabilities", headers=_bearer(phone)).status_code == 401
    assert http.post("/api/auth/ws-ticket", headers=_bearer(phone)).status_code == 401

    # The connector's state lives in the throwaway home; no secret reached the audit log (SA-7).
    audit = (e2e_home / "hq" / "audit.log").read_text()
    assert "pair_redeem" in audit and "revoke" in audit
    for secret in (tok, f"{a}{b}", f"{a}-{b}"):
        assert secret not in audit
