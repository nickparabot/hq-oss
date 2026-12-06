from __future__ import annotations

import asyncio
import sys
import threading
import time

import pytest

from hermes_hq_connector import sockets
from hermes_hq_connector.store import Store


class _FakeWs:
    def __init__(self):
        self.closed_with = None

    async def close(self, code=1000, reason=""):
        self.closed_with = (code, reason)


class _FakeTransport:
    def __init__(self, loop, identity):
        self._ws = _FakeWs()
        self._loop = loop
        self.auth_identity = identity


@pytest.fixture
def loop():
    lp = asyncio.new_event_loop()
    t = threading.Thread(target=lp.run_forever, daemon=True)
    t.start()
    yield lp
    lp.call_soon_threadsafe(lp.stop)
    t.join(2)
    lp.close()


@pytest.fixture
def live(loop, monkeypatch):
    """Stand-in for ``tui_gateway.server``'s live-transport registry (same attribute names as
    v0.23.1: ``_live_transports`` + ``_live_transports_lock``). Importing the real module in a
    pytest process takes over stdio, so the real seam is exercised by the e2e dashboard test."""
    import types
    fake = types.ModuleType("tui_gateway.server")
    fake._live_transports = set()
    fake._live_transports_lock = threading.Lock()
    monkeypatch.setitem(sys.modules, "tui_gateway.server", fake)

    def add(identity):
        tr = _FakeTransport(loop, identity)
        fake._live_transports.add(tr)
        return tr

    yield add


def _wait(pred, timeout=3.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.02)
    return False


def test_close_only_the_revoked_devices_sockets(live):
    mine = live({"user_id": "hq-device:d_a", "provider": "hq-device"})
    mine2 = live({"user_id": "hq-device:d_a", "provider": "hq-device"})
    other = live({"user_id": "hq-device:d_b", "provider": "hq-device"})
    spoof = live({"user_id": "hq-device:d_a", "provider": "basic"})  # same id string, other provider
    browser = live(None)
    assert sockets.close_device_sockets("d_a") == 2
    assert _wait(lambda: mine._ws.closed_with and mine2._ws.closed_with)
    assert mine._ws.closed_with == (4403, "device revoked")
    time.sleep(0.1)
    assert other._ws.closed_with is None and spoof._ws.closed_with is None and browser._ws.closed_with is None


def test_watcher_closes_sockets_after_a_revoke_from_another_process(hermes_home, store, live, paired):
    tr = live({"user_id": f"hq-device:{paired.id}", "provider": "hq-device"})
    watcher = sockets.RevocationWatcher(store.revocation_generation, store.revoked_since, interval_s=0.05)
    watcher.ensure_started()
    try:
        time.sleep(0.15)
        Store().revoke_device(paired.id, by="cli")  # the CLI's own connection, as another process would
        assert _wait(lambda: tr._ws.closed_with is not None, 3.0)
    finally:
        watcher.stop()


def test_ticket_limiter_is_idempotent_and_scoped_to_devices(hermes_home):
    from hermes_cli.dashboard_auth import ws_tickets
    assert sockets.install_ticket_limiter()
    wrapped = ws_tickets.mint_ticket
    assert sockets.install_ticket_limiter()
    assert ws_tickets.mint_ticket is wrapped
    sockets.ticket_limiter.reset()
    for _ in range(100):  # other providers are never limited
        ws_tickets.mint_ticket(user_id="kuda", provider="basic")
    from fastapi import HTTPException
    for _ in range(30):
        ws_tickets.mint_ticket(user_id="hq-device:d_x", provider="hq-device")
    with pytest.raises(HTTPException) as e:
        ws_tickets.mint_ticket(user_id="hq-device:d_x", provider="hq-device")
    assert e.value.status_code == 429
    ws_tickets.mint_ticket(user_id="hq-device:d_y", provider="hq-device")  # per device
    ws_tickets._reset_for_tests()
    sockets.ticket_limiter.reset()


def test_tickets_fail_closed_when_the_wall_could_not_be_installed(hermes_home):
    """M-4: an install failure must refuse hq-device tickets, not mint them unchecked."""
    from fastapi import HTTPException

    from hermes_cli.dashboard_auth import ws_tickets

    assert sockets.install_ticket_limiter()
    sockets.mark_metering_unavailable("install_failed")
    try:
        with pytest.raises(HTTPException) as refused:
            ws_tickets.mint_ticket(user_id="hq-device:d_x", provider="hq-device")
        assert refused.value.status_code == 503
        ws_tickets.mint_ticket(user_id="kuda", provider="basic")  # only hq devices are affected
    finally:
        sockets._WALL["unavailable"] = ""


def test_ticket_limiter_forwards_core_kwargs(hermes_home):
    """``POST /api/auth/ws-ticket`` calls ``mint_ticket(..., issuer=...)`` at v0.23.1 and core
    resolves ``mint_ticket`` at call time, so a wrapper that drops the keyword 500s the whole
    route. The wrapper is a rate limit, not a signature: everything else rides through."""
    from hermes_cli.dashboard_auth import ws_tickets
    assert sockets.install_ticket_limiter()
    sockets.ticket_limiter.reset()
    t = ws_tickets.mint_ticket(user_id="hq-device:d_x", provider="hq-device", issuer="visa",
                               extra={"sign_in": "s1"})
    try:
        _exp, info = ws_tickets._tickets[t]
        assert info["issuer"] == "visa" and info["sign_in"] == "s1"
    finally:
        ws_tickets._reset_for_tests()
        sockets.ticket_limiter.reset()


def test_sliding_window():
    from hermes_hq_connector.ratelimit import SlidingWindowLimiter
    now = [0.0]
    lim = SlidingWindowLimiter(2, 60, clock=lambda: now[0])
    assert lim.allow("k") and lim.allow("k") and not lim.allow("k")
    now[0] = 60.0
    assert lim.allow("k")


def test_ticket_wall_is_attached_after_the_wrapper_and_stops_only_staff(hermes_home, store):
    """P2: ``_enable`` installs the wrapper first, then ``_register_metering`` attaches the wall.

    A staff seat over the allowance is refused with an explainable 402 before a socket exists; an
    owner seat over the allowance still gets a ticket (it degrades to the cheaper model instead).
    """
    from fastapi import HTTPException
    from hermes_cli.dashboard_auth import ws_tickets
    from hq.hq_connector import metering

    for device_id, role in (("d_staff", "staff"), ("d_owner", "owner")):
        with store._conn(write=True) as conn:
            conn.execute(
                "INSERT INTO devices (id, label, profile, jwk_x, jwk_y, thumbprint, status, created_at,"
                " role, visa_org) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (device_id, device_id, "default", "x", "y", f"t_{device_id}", "active", int(time.time()),
                 role, "org_acme"))
    with store._conn(write=True) as conn:
        conn.execute("INSERT INTO usage_daily (org_id, day, sessions, messages, input_tokens, output_tokens,"
                     " cache_read_tokens, cost_usd) VALUES ('org_acme', ?, 1, 4, 2_000_000, 0, 0, 3.0)",
                     (metering.utc_day(),))
        metering.set_budget(conn, "org_acme", token_allowance=1_000_000)

    sockets.ticket_limiter.reset()
    sockets._WALL["wall"] = None
    try:
        assert sockets.install_ticket_limiter()                      # wrapping alone changes nothing
        ws_tickets.mint_ticket(user_id="hq-device:d_owner", provider="hq-device")
        ws_tickets._reset_for_tests()

        wall = metering.Wall(store, cache_s=0)
        assert sockets.install_ticket_limiter(wall)                  # attach the wall afterwards
        sockets.ticket_limiter.reset()
        with pytest.raises(HTTPException) as stop:
            ws_tickets.mint_ticket(user_id="hq-device:d_staff", provider="hq-device")
        assert stop.value.status_code == 402
        assert "allowance" in stop.value.detail and "Staff seats are paused" in stop.value.detail
        ws_tickets.mint_ticket(user_id="hq-device:d_owner", provider="hq-device")
    finally:
        sockets._WALL["wall"] = None
        sockets.ticket_limiter.reset()
        ws_tickets._reset_for_tests()
