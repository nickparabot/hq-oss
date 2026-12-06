"""FU-B6 — method-dispatch guard for ``hq-device`` credentials (HQ-RS-2 / HQ-RS-3, AC-RM5a/b).

Why this exists
---------------
``approval.respond`` in Hermes v0.22.2 has no provider or source check. A phone credential
(``hq-device``) can resolve a hosted room member session's pending approval (``source ==
"bot_room"``) with ``choice: "always"`` and ``all: true``, by ``session_id`` or by ``request_id``
alone, and ``always`` then persists into the profile's permanent ``command_allowlist``
(``tools/approval.py:381-391`` via ``grant()``) — a durable standing grant, not a one-turn effect.
``groups.approve`` already refuses anything but once/deny (``hosted_room_service.py:515-516``), so
``approval.respond`` is the whole bypass. Reproduced live on 0.22.2 ``d923a5eb48``; see
``tests/fub6_live_probe.py`` for the in-process proof this module is tested against.

The seam
--------
There is no plugin API that can veto a gateway RPC method in 0.22.2: registered hooks are
observers (``hermes_cli/plugins.py:130-175``) and the middleware kinds are tool/llm only
(``hermes_cli/middleware.py:24-27``). So this is a patch of the registry, the same pattern
``sockets.py`` already uses for ``ws_tickets.mint_ticket`` — with the same obligations: a
``requires_hermes`` pin, an idempotency marker, and a contract test that fails if the registry
entry stops being ours.

Hermes v0.22.2 seams (pinned by ``requires_hermes``; see ``tests/test_contract_fub6_guard.py``):

* ``tui_gateway.server._methods`` — the ONE registration seam (``server.py:889-892``); dispatch
  looks the handler up by name at call time (``rpc_dispatch.py:22``), so rebinding the dict entry
  is enough.
* ``tui_gateway.transport.current_transport().auth_identity`` — server-stamped from the WS-upgrade
  credential (``transport.py:53``, ``ws.py:98-105``); RPC params can never populate it.
* ``tui_gateway.server._sessions`` (+ ``_sessions_lock``) and
  ``tui_gateway.server._approval_respond_session_fallback`` — the handler's own target resolution
  (``methods_prompt.py:1258-1272, 1423-1449``), reused verbatim so ``T`` is exactly the session the
  unguarded handler would have resolved.

Install timing
--------------
The dashboard imports plugin API routes (``hermes_cli/web_server.py:1085``) *before* the lifespan
imports ``tui_gateway.server`` (``web_server.py:238``), so the registry may not exist yet at plugin
load. :func:`ensure_method_guard` installs immediately when it does, and otherwise starts one
bounded daemon watcher that installs as soon as the module appears — which is still before the app
serves a single request.

Upstream follow-up (not required for B2): a real ``gateway_method`` veto hook in Hermes would make
this a plugin instead of a pin on a private name. Filed in the PR description.

The same registry seam also carries the P0 attribution spine: :func:`_guard_session_create` wraps
``session.create`` so an HQ session gets its one ``session_org`` row while the transport still
names the authenticated device (``sessions.user_id`` is the host owner's subject on v0.23.4).
"""
from __future__ import annotations

import logging
import sys
import threading
import time
from typing import Any, Optional

from .audit import audit
from .constants import PROVIDER_NAME, USER_ID_PREFIX

_log = logging.getLogger("hq_connector")

#: The one approval method that can resolve a room member's pending approval.
APPROVAL_METHOD = "approval.respond"
#: P0 attribution spine: the method that creates a session, where the transport identity is still
#: the device that asked for it (``sessions.user_id`` is the host owner's subject on v0.23.4).
SESSION_CREATE_METHOD = "session.create"
#: HQ-RS-3 / AC-RM5b. ``groups.create`` and ``groups.disband`` are deliberately absent: Q-2 was
#: answered 2a (the phone may create, rename and disband rooms).
BLOCKED_METHODS = (
    "groups.promote",
    "groups.demote",
    "groups.replicate",
    "groups.replica_state",
    "groups.peer.invite",
    "groups.peer.register",
    "groups.peer.revoke",
)
GUARDED_METHODS = (APPROVAL_METHOD,) + BLOCKED_METHODS

#: HQ-RS-1: room approvals are approve-once. ``session``/``always``/``all`` are what the app must
#: never send and what a raw credential must never be able to send either.
ALLOWED_CHOICES = frozenset({"once", "deny"})
#: ``hosted_room_driver.py:26`` — the source every hosted room member session carries.
BOT_ROOM_SOURCE = "bot_room"

#: JSON-RPC error code for every refusal. 4403 is Hermes' own "identity/session/flag denial" code
#: (``methods_browser_control.py:32``), so clients already treat it as "not yours to do".
ERR_REFUSED = 4403
REFUSAL_REASON = "hq_device_scope"

_WATCH_INTERVAL_S = 0.1
_WATCH_TIMEOUT_S = 300.0


# ---- identity ---------------------------------------------------------------------------------


def _identity() -> tuple[Optional[str], Optional[str]]:
    """``(provider, user_id)`` of the transport serving this RPC, or ``(None, None)``.

    Deliberately infallible: a caller we cannot identify is NOT ``hq-device``, and P5 requires
    every non-``hq-device`` caller (Desktop, CLI, stdio) to behave exactly as before. Fail-closed
    applies to the checks *after* the identity is known (see :func:`_guard_approval_respond`).
    """
    try:
        from tui_gateway import transport as _transport

        tr = _transport.current_transport()
    except Exception:  # pragma: no cover - transport module always present on 0.22.x
        return None, None
    identity = getattr(tr, "auth_identity", None)
    if not isinstance(identity, dict):
        return None, None
    provider = identity.get("provider")
    return (provider if isinstance(provider, str) else None,
            identity.get("user_id") if isinstance(identity.get("user_id"), str) else None)


def _device_id(user_id: Optional[str]) -> str:
    """``hq-device:d_123`` -> ``d_123``; anything else passes through as-is (audit only)."""
    if not user_id:
        return ""
    return user_id[len(USER_ID_PREFIX):] if user_id.startswith(USER_ID_PREFIX) else user_id


# ---- refusal ----------------------------------------------------------------------------------


def _error_frame(rid: Any, method: str, field: str) -> dict:
    """The typed JSON-RPC refusal. Built here, not from ``server._err``: one fewer private pin."""
    return {
        "jsonrpc": "2.0",
        "id": rid,
        "error": {
            "code": ERR_REFUSED,
            "message": (f"refused: an {PROVIDER_NAME} credential may not call {method} with "
                        f"{field} set this way"),
            "data": {"refused": field, "method": method, "reason": REFUSAL_REASON},
        },
    }


def _refuse(rid: Any, method: str, field: str, session_id: str, device_id: str) -> dict:
    """One audit row (P4: credential/device id, method, refused field, target session id — never
    command text, a description or room content) + the typed error. Never raises: a refusal that
    failed to audit would otherwise become a pass-through."""
    try:
        audit("gateway_method_refused", device_id=device_id or None, method=method, field=field,
              session_id=session_id or None, outcome=str(ERR_REFUSED))
    except Exception as exc:  # pragma: no cover - audit() swallows OSError already
        _log.warning("hq-connector: could not audit a %s refusal: %s", method, type(exc).__name__)
    return _error_frame(rid, method, field)


# ---- target resolution (mirrors the handler) ---------------------------------------------------


def _live_session(server, session_id: str) -> Optional[dict]:
    sessions = getattr(server, "_sessions", None)
    if not isinstance(sessions, dict) or not session_id:
        return None
    lock = getattr(server, "_sessions_lock", None)
    if lock is not None:
        with lock:
            return sessions.get(session_id)
    return sessions.get(session_id)  # pragma: no cover - 0.22.2 always has the lock


def _target_session(server, params: dict) -> Optional[dict]:
    """``T(request)`` exactly as ``approval.respond`` resolves it: the live ``session_id`` first,
    then the durable-identity fallback (``request_id`` against every live session's pending
    approvals, then ``session_id`` as a stored id). ``None`` means the handler itself would answer
    4001 — nothing can be resolved, so there is nothing to guard."""
    session = _live_session(server, str(params.get("session_id") or ""))
    if session is not None:
        return session
    fallback = getattr(server, "_approval_respond_session_fallback", None)
    if fallback is None:  # seam moved: fail closed rather than guess
        raise RuntimeError("approval.respond target resolver is missing from tui_gateway.server")
    return fallback(params)


def _target_session_id(server, params: dict, session: Optional[dict]) -> str:
    """The id of the session the call would have resolved. The client-supplied ``session_id`` is
    only a hint (the ``request_id`` path passes a deliberately stale one), so prefer the resolved
    record's own key in ``_sessions``."""
    if session is None:
        return str(params.get("session_id") or "")
    sessions = getattr(server, "_sessions", None)
    if isinstance(sessions, dict):
        lock = getattr(server, "_sessions_lock", None)
        if lock is not None:
            with lock:
                items = list(sessions.items())
        else:  # pragma: no cover - 0.22.2 always has the lock
            items = list(sessions.items())
        for sid, live in items:
            if live is session:
                return str(sid)
    return str(session.get("session_key") or params.get("session_id") or "")


# ---- the guards -------------------------------------------------------------------------------


def _guard_approval_respond(server, inner):
    """P1-P4 for ``approval.respond``. The queue is untouched by construction: a refusal returns
    before ``inner`` runs, so the pending entry is still there for the human's real answer."""

    def handler(rid, params):
        provider, user_id = _identity()
        if provider != PROVIDER_NAME:
            return inner(rid, params)  # P5: Desktop / CLI / stdio are byte-identical to today
        device_id = _device_id(user_id)
        p = params if isinstance(params, dict) else {}
        try:
            session = _target_session(server, p)
            target = _target_session_id(server, p, session)
            # P3 first: a room approval is refused whatever the choice, on both lookup paths.
            if session is not None and session.get("source") == BOT_ROOM_SOURCE:
                return _refuse(rid, APPROVAL_METHOD, "source", target, device_id)
            choice = p.get("choice", "deny")
            if choice not in ALLOWED_CHOICES:  # P1
                return _refuse(rid, APPROVAL_METHOD, "choice", target, device_id)
            if p.get("all"):  # P2
                return _refuse(rid, APPROVAL_METHOD, "all", target, device_id)
        except Exception as exc:  # P6: fail closed, never pass through
            _log.error("hq-connector: approval.respond guard failed closed: %s", type(exc).__name__)
            return _refuse(rid, APPROVAL_METHOD, "guard_error",
                           str(p.get("session_id") or ""), device_id)
        return inner(rid, params)

    handler._hq_guarded = True  # type: ignore[attr-defined]
    handler._hq_wrapped = inner  # type: ignore[attr-defined]
    return handler


def _guard_session_create(server, inner):
    """P0 attribution spine: write one ``session_org`` row for an HQ session at creation.

    The device comes from the transport identity the server stamped on the WS upgrade
    (``tui_gateway.transport.current_transport().auth_identity``), never from RPC params, so a
    client cannot name its own org. An observer: the reply is returned unchanged and no failure
    here can break session creation.
    """

    def handler(rid, params):
        out = inner(rid, params)
        try:
            provider, user_id = _identity()
            result = out.get("result") if isinstance(out, dict) else None
            # HQ-ness is the authenticated transport identity, never ``params["source"]``: a client
            # can send any label it likes (``_resolve_session_source`` stores it verbatim), and a
            # phone that says "cli" is still an hq-device. The device login names the org.
            if provider == PROVIDER_NAME and isinstance(result, dict):
                # The row keys on the STORED id: that is the id ``state.db`` and usage join on.
                sid = str(result.get("stored_session_id") or result.get("session_id") or "")
                device_id = _device_id(user_id)
                if sid and device_id:
                    from .orgs import attribute_created_session
                    from .store import Store
                    attribute_created_session(Store(), session_id=sid, device_id=device_id)
        except Exception as exc:  # attribution must never break the caller
            _log.warning("hq-connector: session attribution failed: %s", type(exc).__name__)
        return out

    handler._hq_attributed = True  # type: ignore[attr-defined]
    handler._hq_wrapped = inner  # type: ignore[attr-defined]
    return handler


def _guard_blocked_method(server, name, inner):
    """HQ-RS-3 / AC-RM5b: an authority or peer method is never an hq-device act."""

    def handler(rid, params):
        provider, user_id = _identity()
        if provider != PROVIDER_NAME:
            return inner(rid, params)  # P5
        session_id = ""
        try:
            if isinstance(params, dict):
                session_id = str(params.get("session_id") or "")
        except Exception:  # pragma: no cover - params is a dict by the time we are called
            session_id = ""
        return _refuse(rid, name, "method", session_id, _device_id(user_id))

    handler._hq_guarded = True  # type: ignore[attr-defined]
    handler._hq_wrapped = inner  # type: ignore[attr-defined]
    return handler


# ---- install ----------------------------------------------------------------------------------


def install_method_guard() -> bool:
    """Rebind the guarded registry entries in place. Idempotent (``_hq_guarded`` marker: no double
    wrap, no double audit). Returns True when ``approval.respond`` is guarded in this process."""
    server = sys.modules.get("tui_gateway.server")
    if server is None:
        return False
    methods = getattr(server, "_methods", None)
    if not isinstance(methods, dict):
        return False
    missing = []
    for name in GUARDED_METHODS:
        inner = methods.get(name)
        if inner is None:
            missing.append(name)
            continue
        if getattr(inner, "_hq_guarded", False):
            continue
        methods[name] = (_guard_approval_respond(server, inner) if name == APPROVAL_METHOD
                         else _guard_blocked_method(server, name, inner))
    created = methods.get(SESSION_CREATE_METHOD)
    if created is not None and not getattr(created, "_hq_attributed", False):
        methods[SESSION_CREATE_METHOD] = _guard_session_create(server, created)
    if missing:
        # Not fatal: an older/newer gateway may not register every groups.* method. The approval
        # guard is the security-critical one and is checked below.
        _log.warning("hq-connector: FU-B6 guard: %d method(s) not registered in this gateway: %s",
                     len(missing), ", ".join(missing))
    installed = getattr(methods.get(APPROVAL_METHOD), "_hq_guarded", False) is True
    if installed:
        # WARNING, not INFO (D-1): the live dashboard unit does not route ``hq_connector`` INFO, so an
        # INFO install line appears nowhere on the box and, after a restart, a silently-uninstalled
        # guard is indistinguishable from a working one (the SA-1 shape). WARNING *is* routed (the
        # self-check lines prove it), so this is the positive, greppable signal a post-restart check
        # needs. Keep the message stable -- it is grepped on the box.
        _log.warning("hq-connector: FU-B6 method guard installed (%d methods)",
                     len(GUARDED_METHODS) - len(missing))
    return installed


def guard_status() -> dict:
    """Install check (Anton §4.4 step 1) — the live registry entry must be ours."""
    server = sys.modules.get("tui_gateway.server")
    if server is None:
        return {"installed": False, "reason": "tui_gateway.server is not imported in this process"}
    methods = getattr(server, "_methods", None)
    if not isinstance(methods, dict):
        return {"installed": False, "reason": "tui_gateway.server has no _methods registry"}
    return {
        "installed": getattr(methods.get(APPROVAL_METHOD), "_hq_guarded", False) is True,
        "attributed": getattr(methods.get(SESSION_CREATE_METHOD), "_hq_attributed", False) is True,
        "guarded": [n for n in GUARDED_METHODS if getattr(methods.get(n), "_hq_guarded", False)],
        "missing": [n for n in GUARDED_METHODS if n not in methods],
    }


_watcher_lock = threading.Lock()
_watcher: Optional[threading.Thread] = None


def _watch(timeout_s: float, interval_s: float) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if install_method_guard():
            return
        time.sleep(interval_s)
    _log.error("hq-connector: FU-B6 method guard could not install: tui_gateway.server never "
               "appeared in this process (approval.respond is UNGUARDED here)")


def ensure_method_guard(timeout_s: float = _WATCH_TIMEOUT_S,
                        interval_s: float = _WATCH_INTERVAL_S) -> bool:
    """Install now if the gateway registry exists; otherwise start one bounded watcher thread.
    Call from the dashboard process only (plugin API import / plugin register)."""
    if install_method_guard():
        return True
    global _watcher
    with _watcher_lock:
        if _watcher is not None and _watcher.is_alive():
            return False
        _watcher = threading.Thread(target=_watch, args=(timeout_s, interval_s),
                                    name="hq-method-guard", daemon=True)
        _watcher.start()
    return False
