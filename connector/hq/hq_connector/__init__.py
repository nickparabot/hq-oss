"""hq-connector core package. Loaded under one fixed module name (``hermes_hq_connector``) by
both entry points (the plugin ``register`` and the dashboard ``plugin_api``) so the dashboard
process holds a single copy of its state."""
from __future__ import annotations

import logging
import sys
from typing import Optional

from .constants import CONNECTOR_VERSION, PAIR_REDEEM_PATH, PAIR_VISA_CHALLENGE_PATH, PAIR_VISA_PATH

__version__ = CONNECTOR_VERSION
_log = logging.getLogger("hq_connector")
_state: dict = {"provider": None, "findings": [], "sender": None, "hooks": None, "wall": None,
                "rollup": None}


def get_provider():
    return _state["provider"]


def register(ctx) -> None:
    from . import cli
    from .config import config_findings, has_errors, load_settings

    ctx.register_cli_command(
        "hq", "HQ mobile app: pair devices, list/revoke them, self-check", cli.setup_parser,
        handler_fn=cli.handle,
        description="hq-connector: device pairing and the hq-device auth provider for the HQ app.")

    settings = load_settings()
    findings = config_findings(settings)
    _state["findings"] = findings
    for f in findings:
        (_log.error if f.level == "error" else _log.warning)("hq-connector self-check: %s", f.message)

    # Phase 1a (blocking questions) is plugin-only and must work in a worker profile, which has
    # no pairing config at all: it registers BEFORE the provider gate below, and the guard fails
    # open in a profile that has not enabled the feature (PR #245 §0.5).
    _register_questions(ctx, None)
    # P0 attribution spine: the hook must exist in every process that can run an HQ turn, including
    # a profile with no pairing config of its own (the device table lives in the root home).
    _register_attribution(ctx)

    # FU-B6 (HQ-RS-2/HQ-RS-3): the method-dispatch guard belongs to the process that dispatches the
    # RPC — the dashboard. Only start its install watcher there; in a worker/CLI process
    # ``tui_gateway.server`` is never imported and the watcher would just time out.
    if "hermes_cli.web_server" in sys.modules or "tui_gateway.server" in sys.modules:
        _ensure_method_guard()

    if has_errors(findings):
        _state["provider"] = None
        _log.error("hq-connector: refusing to enable the hq-device provider; run `hermes hq doctor`.")
        return
    provider = _enable(ctx, settings)
    _state["provider"] = provider
    _register_questions(ctx, provider)
    _register_hooks(ctx, provider)
    _register_tools(ctx, provider)
    _register_metering(ctx, provider)


def _store_factory():
    """The connector's hq.db in whichever process this is (worker, CLI, dashboard)."""
    from .store import Store
    provider = _state.get("provider")
    return provider.store if provider is not None else Store()


def _register_questions(ctx, provider) -> None:
    """1a: the questions guard (four hooks) and the ``kanban_ask`` tool.

    Registered twice at most in one process: once unconditionally (worker mode) and once after the
    provider is up. The guard is idempotent per process because the second call replaces the
    state's instance rather than adding a second set of hooks.
    """
    from .questions_guard import QuestionsGuard
    from .tools_questions import register as _register_ask

    if _state.get("questions") is not None:
        return
    guard = QuestionsGuard(_store_factory, wake=_wake_sender)
    try:
        guard.register(ctx)
    except Exception as exc:  # pragma: no cover - pinned Hermes has register_hook
        _log.error("hq-connector: could not register question hooks: %s", type(exc).__name__)
        return
    _state["questions"] = guard
    try:
        _register_ask(ctx, _store_factory)
    except Exception as exc:
        _log.error("hq-connector: could not register kanban_ask: %s", type(exc).__name__)
    try:
        # Offers ride the same toolset rollout as kanban_ask (see tools_offers.py), so a profile
        # that already has hq_questions gets kanban_offer with no config change.
        from .tools_offers import register as _register_offer
        _register_offer(ctx, _store_factory)
    except Exception as exc:
        _log.error("hq-connector: could not register kanban_offer: %s", type(exc).__name__)


def _register_attribution(ctx) -> None:
    """P0: ``on_session_start`` -> one ``session_org`` row (plan: hq-admin-console.md)."""
    from .orgs import Attribution

    if _state.get("attribution") is not None:
        return
    attribution = Attribution(_store_factory)
    try:
        attribution.register(ctx)
    except Exception as exc:  # pragma: no cover - pinned Hermes has register_hook
        _log.error("hq-connector: could not register session attribution: %s", type(exc).__name__)
        return
    _state["attribution"] = attribution


def _ensure_method_guard() -> None:
    """FU-B6: install (or wait for the registry to install) the hq-device method-dispatch guard.

    Never breaks plugin load: a guard that cannot install logs an error here and is caught by the
    install check in ``tests/test_contract_fub6_guard.py`` / ``guard_status()``.
    """
    from .method_guard import ensure_method_guard
    try:
        ensure_method_guard()
    except Exception as exc:  # pragma: no cover - defensive
        _log.error("hq-connector: could not install the FU-B6 method guard: %s", type(exc).__name__)


def _register_tools(ctx, provider) -> None:
    """A8: the ``hq_brief_publish`` agent tool (AC-53)."""
    from .tools import register as _register
    try:
        _register(ctx, provider)
    except Exception as exc:  # never break plugin load over an optional tool
        _log.error("hq-connector: could not register hq_brief_publish: %s", type(exc).__name__)


def _register_hooks(ctx, provider) -> None:
    """C2: observer hooks -> outbox, in EVERY process that loads the plugin (dashboard, gateway,
    Kanban workers, cron, CLI). Only the dashboard process sends (``build_router``)."""
    from .hooks import Hooks
    from .outbox import Outbox

    hooks = Hooks(lambda: Outbox(provider.store), wake=_wake_sender)
    try:
        hooks.register(ctx)
    except Exception as exc:  # pragma: no cover - pinned Hermes has register_hook
        _log.error("hq-connector: could not register push hooks: %s", exc)
        return
    _state["hooks"] = hooks


def _register_metering(ctx, provider) -> None:
    """P2: the allowance wall — an ``llm_request`` middleware (degrade owner seats to the cheaper
    model) and the ws-ticket gate (hard stop for staff seats, ``sockets.install_ticket_limiter``).

    Observer hooks report; middleware is the only plugin seam that changes what actually happens,
    so the model rewrite lives here rather than in a hook nobody can enforce.
    """
    from .metering import wall_from_settings
    from .sockets import mark_metering_unavailable

    try:
        wall = wall_from_settings(provider.store)
    except Exception as exc:
        mark_metering_unavailable("wall_unavailable")
        _log.error("hq-connector: could not build the metering wall: %s", type(exc).__name__)
        return
    _state["wall"] = wall
    try:
        ctx.register_middleware("llm_request", wall.request_model)
    except Exception as exc:  # pragma: no cover - pinned Hermes has register_middleware
        _log.error("hq-connector: could not register metering middleware: %s", type(exc).__name__)
    try:
        from .sockets import install_ticket_limiter
        if install_ticket_limiter(wall):
            _log.info("hq-connector: metering wall active (degrade model %s)", wall.degrade_model)
        else:
            # No ws_tickets module in this process: there is no ticket route to fail open, so
            # nothing to refuse. (A real install failure raises and is marked below.)
            _log.warning("hq-connector: ws-ticket module unavailable; the ticket wall is not active here")
    except Exception as exc:  # pragma: no cover
        mark_metering_unavailable("limiter_install_failed")
        _log.error("hq-connector: could not install the ws-ticket wall: %s", type(exc).__name__)


def get_wall(provider=None):
    """The process's :class:`metering.Wall`; built from ``hq.usage`` on first use when absent.

    ``register`` builds it up front; the lazy path is for a process that mounts the router without
    going through ``register`` (and for tests).
    """
    wall = _state.get("wall")
    if wall is not None:
        return wall
    if provider is None:
        return None
    from .metering import wall_from_settings
    try:
        wall = wall_from_settings(provider.store)
    except Exception as exc:  # pragma: no cover - a broken config must not 500 /capabilities
        _log.error("hq-connector: could not build the metering wall: %s", type(exc).__name__)
        return None
    _state["wall"] = wall
    return wall


def get_rollup():
    """The dashboard process's nightly rollup job, started on first use (``None`` without a provider)."""
    job = _state.get("rollup")
    provider = _state.get("provider")
    if job is None and provider is not None:
        from .metering import NightlyRollup
        job = NightlyRollup(provider.store)
        _state["rollup"] = job
    if job is not None:
        job.ensure_started()
    return job


def _wake_sender() -> None:
    sender = _state.get("sender")
    if sender is not None:
        sender.wake()


def get_sender():
    """The dashboard-process push sender, started on first use (``None`` when disabled)."""
    sender = _state.get("sender")
    provider = _state.get("provider")
    if sender is None and provider is not None:
        from .sender import PushSender
        sender = PushSender(provider.store)
        _state["sender"] = sender
    if sender is not None:
        sender.ensure_started()
    return sender


def push_status() -> dict:
    from .routes_push import relay_backend_id
    provider = _state.get("provider")
    status = provider.store.get_meta("relay_status") if provider is not None else None
    b = relay_backend_id()
    return {"enrolled": b is not None, "backend_id": b, "relay_status": status,
            "sender_running": bool(_state.get("sender") and _state["sender"].running)}


#: The closed set of ``features.rooms.reason`` values. A literal, never an exception message: a
#: SQLite error reads like `unable to open database file: /home/<user>/.hermes/hq/hq.db`, which
#: would hand a filesystem layout to a phone. Anything a future exception happens to contain stays
#: on the box.
ROOMS_REASONS = frozenset({"on", "migration_pending", "not_wired", "connector_disabled",
                           "unreadable"})


def _rooms(needs_you: bool, reason: str) -> dict:
    assert reason in ROOMS_REASONS, f"rooms reason {reason!r} is not in the closed set"
    return {"needs_you": bool(needs_you), "reason": reason}


def rooms_flag(migration_pending: bool, legs_wired: bool) -> dict:
    """Whether room needs-you can reach the queue on this backend, and why not when it can't.

    A room leg that refuses to enqueue is a failure that presents as SILENCE: no row, no badge, and
    a queue that reads "nothing needs you" while something waits on a person. So the state travels
    with the flag and the app renders it where absence would otherwise be mistaken for calm.
    """
    if migration_pending:
        return _rooms(False, "migration_pending")
    if not legs_wired:
        return _rooms(False, "not_wired")
    return _rooms(True, "on")


def rooms_status() -> dict:
    """``features.rooms``: derived from the same state the room legs check, so the surface cannot
    claim a capability the backend does not have — or hide one it does.

    ``legs_wired`` is read from the registered hook names, not from the kinds being declared: a
    declared kind that nothing enqueues would otherwise read as "on".
    """
    from .hooks import HOOK_NAMES
    legs_wired = "on_room_member_activity" in HOOK_NAMES
    provider = _state.get("provider")
    if provider is None:
        return _rooms(False, "connector_disabled")
    try:
        # Both halves of the C-6 precondition: the ref_type CHECK accepts a room row, and the link
        # table exists to carry its room. The second is the one with no symptom — `link_room` swallows
        # its failure, so without this the flag would read "on" while every room wait rendered as a
        # plain session-shaped row.
        pending = (provider.store.push_ref_type_migration_pending()
                   or not provider.store.wait_rooms_present())
    except Exception:  # pragma: no cover - a store that cannot answer is a store that cannot push
        # The literal only. `str(exc)` here would put a database path, or whatever a future
        # exception carries, in a payload that a phone reads (SA-5).
        return _rooms(False, "unreadable")
    return rooms_flag(pending, legs_wired)


def _enable(ctx, settings):
    from .provider import HqDeviceProvider
    from .sockets import install_ticket_limiter

    provider = HqDeviceProvider(settings)
    ctx.register_dashboard_auth_provider(provider)
    try:
        from hermes_cli.dashboard_auth.token_auth import register_token_route
        register_token_route(PAIR_REDEEM_PATH)
        register_token_route(PAIR_VISA_CHALLENGE_PATH)  # D11 C-V2
        register_token_route(PAIR_VISA_PATH)
    except Exception as exc:  # pragma: no cover - pinned Hermes has it
        _log.error("hq-connector: could not register the pair/redeem token route: %s", exc)
    install_ticket_limiter()
    return provider


def build_router():
    """Called once, by the dashboard's plugin API import: this is the dashboard process, so the
    push sender starts here (and is re-ensured on each C2 request, in case the thread died) and the
    FU-B6 method-dispatch guard installs here."""
    _ensure_method_guard()
    from .routes import build_router as _build
    router = _build(get_provider, wake=_wake_sender, ensure_sender=lambda: get_sender() and None,
                    push_status=push_status)
    try:
        get_sender()
    except Exception as exc:  # never break the dashboard mount
        _log.error("hq-connector: push sender did not start: %s", type(exc).__name__)
    try:
        get_rollup()  # P2: the nightly usage rollup (also rolls a missed night on next start)
    except Exception as exc:  # never break the dashboard mount
        _log.error("hq-connector: nightly usage rollup did not start: %s", type(exc).__name__)
    return router


def current_provider() -> Optional[object]:
    return _state["provider"]
