"""Liveness is a value a source RETURNS, never something a caller infers.

`waiting` / `ended` / `unreadable`, shared by every source that feeds the queue, so that
"we cannot tell" is a deliberate answer instead of an empty result — the difference that killed the
silent drop in the board read. `unreadable` must never be treated as `ended`: a failed read looks
exactly like a clean end.

And because `unreadable` renders quietly, it shouts in the log: one WARNING per distinct reason per
process, hard-capped, so a read that has silently stopped working cannot masquerade as a queue that
merely has some old items in it. Mute in the UI, shout in the log.
"""
from __future__ import annotations

import logging

WAITING, ENDED, UNREADABLE = "waiting", "ended", "unreadable"

_log = logging.getLogger(__name__)

#: One line per distinct reason, capped: the reason is the input, so the cap is the guard.
_UNREADABLE_REASONS: set[str] = set()
_UNREADABLE_CAP = 16
_UNREADABLE_SUPPRESSED = False


def note_unreadable(reason: str) -> None:
    """Record that a source could not be read. Deduped per reason, capped, never noisy."""
    global _UNREADABLE_SUPPRESSED
    key = str(reason)[:64]
    if key in _UNREADABLE_REASONS:
        return
    if len(_UNREADABLE_REASONS) >= _UNREADABLE_CAP:
        if not _UNREADABLE_SUPPRESSED:
            _UNREADABLE_SUPPRESSED = True
            _log.warning("hq-connector: further unreadable-liveness sources suppressed (cap %d)",
                         _UNREADABLE_CAP)
        return
    _UNREADABLE_REASONS.add(key)
    _log.warning(
        "hq-connector: liveness unreadable for %s — rows stay counted and visible, never resolved",
        key)


#: Room rows past the grace with no close: a fault, not a bucket row. Its own budget, because it is a
#: different claim from an unreadable liveness — and its own cap for the same reason (the row id is
#: the input). A fault that only appears on a phone nobody is looking at is a silent drop one surface
#: over.
_ROOM_FAULTS: set[str] = set()
_ROOM_FAULT_CAP = 16
_ROOM_FAULT_SUPPRESSED = False


def note_room_without_close(event_id: str) -> None:
    """One deduped, capped WARNING per process for a room row that has no close recorded."""
    global _ROOM_FAULT_SUPPRESSED
    key = str(event_id)[:64]
    if key in _ROOM_FAULTS:
        return
    if len(_ROOM_FAULTS) >= _ROOM_FAULT_CAP:
        if not _ROOM_FAULT_SUPPRESSED:
            _ROOM_FAULT_SUPPRESSED = True
            _log.warning("hq-connector: further room rows without a close suppressed (cap %d)",
                         _ROOM_FAULT_CAP)
        return
    _ROOM_FAULTS.add(key)
    _log.warning(
        "hq-connector: room row %s has no close recorded — room leg missed it; the row renders as a "
        "fault and never as an aged row", key)
