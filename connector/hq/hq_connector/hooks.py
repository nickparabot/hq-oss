"""Observer hooks that feed the push outbox (feasibility section 4).

Hooks fire in whichever process runs the agent or mutates the board (dashboard, messaging
gateway, Kanban workers, cron, CLI), so nothing here keeps state in memory: each callback is one
short SQLite write to the shared outbox. The sender in the dashboard process does the rest.

Rules every callback follows:

* never raise (an observer must not break a prompt or a board transition);
* never store content: the human-input ``prompt`` (already redacted by core) and the Kanban
  ``reason`` are ignored here; only ids, kind and profile are written (R4);
* dedupe by the hook's own ids, so a hook that fires twice (two call sites) is one event.
"""
from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any, Callable, Optional

from . import board as _board
from .outbox import HUMAN_INPUT_KINDS, Outbox

_log = logging.getLogger("hq_connector")


def current_profile() -> str:
    """Profile of this process: ``<root>/profiles/<name>`` -> name, else ``default``."""
    raw = os.environ.get("HERMES_HOME", "").strip()
    if raw:
        home = Path(os.path.expanduser(raw))
        if home.parent.name == "profiles":
            return home.name
    return "default"


#: The observer hooks this connector registers. ``rooms_status()`` reads this tuple to decide whether
#: the room needs-you legs are wired — a declared outbox kind that nothing enqueues must not read as
#: "on", which is why the room hook is listed here and nowhere else.
HOOK_NAMES = ("on_human_input_request", "on_human_input_resolved", "kanban_task_blocked",
              "kanban_task_completed", "on_room_member_activity")


class Hooks:
    def __init__(self, outbox_factory: Callable[[], Outbox], *, wake: Optional[Callable[[], None]] = None,
                 block_reader: Callable[[str, str], bool] = _board.is_open_needs_input):
        self._outbox_factory = outbox_factory
        self._wake = wake or (lambda: None)
        self._is_needs_input = block_reader

    def _outbox(self) -> Outbox:
        return self._outbox_factory()

    # ---- human input (approval, sudo, clarify) -----------------------------------------------

    def on_human_input_request(self, kind: str = "", request_id: str = "", session_id: str = "",
                               **_: Any) -> None:
        try:
            if kind not in HUMAN_INPUT_KINDS or not request_id:
                return
            event_id = self._outbox().add(kind, dedupe_key=f"hi:{request_id}", profile=current_profile(),
                                          ref_id=str(request_id), session_id=str(session_id or ""))
            if event_id:
                self._wake()
        except Exception as exc:
            _log.warning("hq-connector: outbox write failed (human input): %s", type(exc).__name__)

    def on_human_input_resolved(self, request_id: str = "", outcome: str = "", **_: Any) -> None:
        try:
            if request_id:
                self._outbox().resolve_by_dedupe(f"hi:{request_id}", str(outcome or "resolved"))
        except Exception as exc:
            _log.warning("hq-connector: outbox write failed (resolved): %s", type(exc).__name__)

    # ---- metering (P2) -----------------------------------------------------------------------

    def on_session_start(self, session_id: str = "", **_: Any) -> None:
        """P2: write the business onto an HQ session the moment it starts.

        ``on_session_start`` fires with the session id only, so attribution reads the session's own
        row (``source``, ``user_id`` -> device -> ``visa_org``) from the profile's ``state.db``.
        Best-effort by contract: an unattributed session is reported by the rollup, never guessed.
        """
        if not session_id:
            return
        try:
            from .metering import attribute_now
            attribute_now(self._outbox().store, session_id)
        except Exception as exc:
            _log.warning("hq-connector: metering: attribution failed: %s", type(exc).__name__)

    # ---- hosted rooms (C-6) --------------------------------------------------------------------

    def on_room_member_activity(self, kind: str = "", room_id: str = "", payload: Any = None,
                                **_: Any) -> None:
        """An approval opened inside a hosted room: link the wait to its room and wake the phone
        **under the plain hook's own key**.

        ``request.opened``'s payload is the approval frame's params minus ``session_id``
        (``tui_gateway/hosted_room_member_activity.py``), so the ``request_id`` the plain hook keys
        on is already here — no driver plumbing. Both writers use ``hi:{request_id}``, so
        exactly-once comes from ``dedupe_key UNIQUE`` rather than from process order, and there is
        no claim to coordinate. Which hook inserted the row (and therefore the stored kind) is not a
        user-visible fact: the room target and the room label are resolved at read time from the
        link, so a room approval renders the same whichever writer won.

        One asymmetry is **accepted and recorded** rather than fixed (Anton's F2): this hook runs in
        the gateway process while the plain hook runs in the agent process where the request
        originates, so the plain one usually wins the insert *before* the link exists — a fresh room
        wait renders session-shaped for the milliseconds until ``link_room`` lands, then flips to
        room-shaped while still listed. It is bounded by sub-second, it can only touch the top of a
        just-arrived list, and the alternative is the claim we deleted on purpose.
        """
        try:
            if str(kind or "") != "request.opened" or not room_id:
                return
            fields = payload if isinstance(payload, dict) else {}
            request_id = str(fields.get("request_id") or fields.get("id") or "")
            if not request_id:
                return
            outbox = self._outbox()
            outbox.link_room(request_id, str(room_id))
            event_id = outbox.add("room_approval", dedupe_key=f"hi:{request_id}",
                                  profile=current_profile(), ref_id=str(request_id))
            if event_id:
                self._wake()
        except Exception as exc:
            _log.warning("hq-connector: outbox write failed (room activity): %s", type(exc).__name__)

    # ---- Kanban -------------------------------------------------------------------------------

    def kanban_task_blocked(self, task_id: str = "", board: Optional[str] = None, run_id: Any = None,
                            profile_name: str = "", assignee: Optional[str] = None, **_: Any) -> None:
        if not task_id:
            return
        slug = str(board or "default")
        try:
            if not self._is_needs_input(slug, str(task_id)):
                return  # dependency / capability / transient blocks are not questions for a human
        except Exception as exc:
            _log.warning("hq-connector: needs_input check failed: %s", type(exc).__name__)
            return
        try:
            # One event per block. run_id is None for a breaker-parked card classified in place.
            key = f"ni:{slug}:{task_id}:{run_id if run_id is not None else 'x'}"
            event_id = self._outbox().add("needs_input", dedupe_key=key,
                                          profile=str(assignee or profile_name or current_profile()),
                                          ref_id=str(task_id), board=slug)
            if event_id:
                self._wake()
        except Exception as exc:
            _log.warning("hq-connector: outbox write failed (needs_input): %s", type(exc).__name__)

    def kanban_task_completed(self, task_id: str = "", **_: Any) -> None:
        try:
            if task_id:
                self._outbox().resolve_ref("task", str(task_id), "completed")
        except Exception as exc:
            _log.warning("hq-connector: outbox write failed (completed): %s", type(exc).__name__)

    def register(self, ctx) -> list[str]:
        names = []
        for name in HOOK_NAMES + ("on_session_start",):
            ctx.register_hook(name, getattr(self, name))
            names.append(name)
        return names
