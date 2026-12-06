"""Live-socket kill on revoke (SR-7) and the ws-ticket mint cap (SA-6a).

Hermes v0.23.4 seams used here (pinned by ``requires_hermes`` and covered by the contract tests):

* ``tui_gateway.server._live_transports``: every accepted ``/api/ws`` transport, each with the
  server-stamped ``auth_identity = {user_id, provider}`` and its socket/loop.
* ``hermes_cli.dashboard_auth.ws_tickets``: the in-memory ticket table and ``mint_ticket``, which
  ``POST /api/auth/ws-ticket`` looks up at call time.

The kanban-events and audio WebSockets are not registered as live transports in core, so a
revoke cannot close them; they need a fresh ticket per connection, and revoke purges the
device's unconsumed tickets. Upstream follow-up: register every authenticated WS in core.
"""
from __future__ import annotations

import asyncio
import logging
import sys
import threading
import time
from typing import Callable, Optional

from .constants import PROVIDER_NAME, USER_ID_PREFIX, WS_TICKETS_PER_MIN_PER_DEVICE
from .ratelimit import SlidingWindowLimiter

_log = logging.getLogger("hq_connector")

WS_CLOSE_REVOKED = 4403

ticket_limiter = SlidingWindowLimiter(WS_TICKETS_PER_MIN_PER_DEVICE, 60.0)

# P2: the allowance wall the ws-ticket wrapper consults. A slot rather than a closure because the
# wrapper is installed when the provider is enabled (``_enable``) and the wall is built afterwards
# from ``hq.usage`` (``_register_metering``). ``unavailable`` is set when the wall could not be
# installed at all: minting then refuses (fail closed) instead of handing out an unchecked ticket.
_WALL: dict = {"wall": None, "unavailable": ""}

# B1 / SR-7: what a revoke does NOT do. Core does not track the kanban-events and audio
# WebSockets, so they survive a revoke until they disconnect or the dashboard restarts.
REVOKE_SURVIVORS = ("kanban-events", "audio")
REVOKE_NOTE = ("REST requests refused (401) and chat (/api/ws) sockets closed; restart the dashboard to drop "
               "audio/kanban streams (required if the device is lost or compromised).")


def close_device_sockets(device_id: str) -> int:
    """Close every live ``/api/ws`` connection authenticated as ``device_id``. Returns the number of
    closes scheduled on the sockets' loops (the close itself completes asynchronously). The
    kanban-events and audio sockets are not reachable from here (see ``REVOKE_NOTE``)."""
    server = sys.modules.get("tui_gateway.server")
    if server is None:
        return 0
    user_id = f"{USER_ID_PREFIX}{device_id}"
    lock = getattr(server, "_live_transports_lock", None)
    transports = getattr(server, "_live_transports", None)
    if transports is None:
        return 0
    if lock is not None:
        with lock:
            targets = list(transports)
    else:  # pragma: no cover - defensive
        targets = list(transports)
    closed = 0
    for transport in targets:
        identity = getattr(transport, "auth_identity", None) or {}
        if identity.get("provider") != PROVIDER_NAME or identity.get("user_id") != user_id:
            continue
        ws = getattr(transport, "_ws", None)
        loop = getattr(transport, "_loop", None)
        if ws is None or loop is None:
            continue
        try:
            fut = asyncio.run_coroutine_threadsafe(_close(ws), loop)
            _ = fut  # fire and forget; the gateway's read loop cleans up on disconnect
            closed += 1
        except RuntimeError:  # loop closed
            continue
    return closed


async def _close(ws) -> None:
    try:
        await ws.close(code=WS_CLOSE_REVOKED, reason="device revoked")
    except Exception:  # already closed / half-closed
        pass


def purge_device_tickets(device_id: str) -> int:
    """Drop unconsumed WS tickets minted for ``device_id``."""
    tickets_mod = sys.modules.get("hermes_cli.dashboard_auth.ws_tickets")
    if tickets_mod is None:
        return 0
    user_id = f"{USER_ID_PREFIX}{device_id}"
    lock, table = getattr(tickets_mod, "_lock", None), getattr(tickets_mod, "_tickets", None)
    if lock is None or table is None:
        return 0
    with lock:
        doomed = [t for t, (_exp, info) in table.items() if info.get("user_id") == user_id]
        for t in doomed:
            table.pop(t, None)
    return len(doomed)


def on_revoked(device_id: str) -> dict:
    return {"sockets_closed": close_device_sockets(device_id), "tickets_purged": purge_device_tickets(device_id),
            "sockets_not_closed": list(REVOKE_SURVIVORS), "note": REVOKE_NOTE}


# ---- ws-ticket mint cap --------------------------------------------------------------------

def mark_metering_unavailable(reason: str) -> None:
    """The wall could not be installed in this process: hq-device tickets must be refused.

    ``mint_ticket`` checks this before minting (fail closed). ``reason`` is a short code for the
    audit row, never shown to the app.
    """
    _WALL["unavailable"] = reason or "metering_unavailable"


def install_ticket_limiter(wall=None) -> bool:
    """Wrap ``ws_tickets.mint_ticket`` so an hq-device may mint at most 30 tickets a minute, and a
    staff seat at its business's allowance wall is refused with an explainable 402 (P2, Kuda
    decision 3: hard stop for staff, degrade for the owner). Other providers pass through
    untouched. Idempotent, and the wall may be attached after the wrapper exists: the provider is
    enabled (``_enable``) before the metering wall is built (``_register_metering``).

    The wrapper is transparent: every keyword core's ``mint_ticket`` takes rides through to it
    (``extra``, and ``issuer``, which v0.23.1 added and ``POST /api/auth/ws-ticket`` now passes).
    A dropped keyword here is not a rate-limit bug, it is a 500 on the whole ws-ticket route —
    core resolves ``mint_ticket`` at call time, so this is the function it calls.
    """
    if wall is not None:
        _WALL["wall"] = wall  # later calls only attach the wall; the wrapper is installed once
        _WALL["unavailable"] = ""  # a real wall supersedes an earlier install failure
    try:
        from hermes_cli.dashboard_auth import ws_tickets
    except Exception:  # pragma: no cover - not a dashboard-capable install
        return False
    current = ws_tickets.mint_ticket
    if getattr(current, "_hq_limited", False):
        return True

    def mint_ticket(*, user_id: str, provider: str, **kwargs):
        if provider == PROVIDER_NAME:
            unavailable = str(_WALL.get("unavailable") or "")
            if unavailable:
                # The wall is not installed, so a ticket would be unchecked. Refuse instead:
                # an allowance that silently stops being enforced is worse than a closed door.
                from fastapi import HTTPException

                from .audit import audit
                audit("ws_ticket_refused", device_id=user_id[len(USER_ID_PREFIX):],
                      reason=unavailable, outcome="503")
                raise HTTPException(status_code=503, detail=(
                    "The usage check is unavailable right now, so chat cannot open. "
                    "Nothing was charged; try again in a moment."))
            if not ticket_limiter.allow(user_id):
                from fastapi import HTTPException

                from .audit import audit
                audit("ws_ticket_rate_limited", device_id=user_id[len(USER_ID_PREFIX):], outcome="429")
                raise HTTPException(status_code=429, detail="ws-ticket rate limit")
            # P2: the wall. Refuse before minting so a stopped staff seat cannot open a chat
            # socket; the app shows ``detail`` as-is.
            active_wall = _WALL["wall"]
            if active_wall is not None:
                from fastapi import HTTPException

                try:
                    active_wall.check_ticket(user_id[len(USER_ID_PREFIX):])
                except Exception as exc:
                    message = getattr(exc, "message", "")
                    if not message:
                        raise
                    raise HTTPException(status_code=402, detail=message) from exc
        ticket = current(user_id=user_id, provider=provider, **kwargs)
        if provider == PROVIDER_NAME:  # SR-6: attribute each /api/ws session to a device
            from .audit import audit
            audit("ws_ticket_mint", device_id=user_id[len(USER_ID_PREFIX):], outcome="ok")
        return ticket

    mint_ticket._hq_limited = True  # type: ignore[attr-defined]
    mint_ticket._hq_wrapped = current  # type: ignore[attr-defined]
    ws_tickets.mint_ticket = mint_ticket
    return True


# ---- cross-process revocation watcher ----------------------------------------------------------

class RevocationWatcher:
    """Polls the device table's revocation generation so a revoke made by the CLI (another
    process) still closes this process's sockets within ``interval_s``."""

    def __init__(self, generation: Callable[[], int], revoked_since: Callable[[int], list],
                 interval_s: float = 1.0, on_revoke: Callable[[str], dict] = on_revoked):
        self._generation = generation
        self._revoked_since = revoked_since
        self._interval = interval_s
        self._on_revoke = on_revoke
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self._lock = threading.Lock()

    def ensure_started(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self._run, name="hq-revocation-watcher", daemon=True)
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        try:
            last_gen = self._generation()
        except Exception:
            last_gen = 0
        since = int(time.time()) - 5
        while not self._stop.wait(self._interval):
            try:
                gen = self._generation()
                if gen == last_gen:
                    continue
                now = int(time.time())
                for device_id in self._revoked_since(since):
                    self._on_revoke(device_id)
                last_gen, since = gen, now - 5
            except Exception as exc:  # keep watching
                _log.warning("hq-connector: revocation watcher error: %s", exc)
