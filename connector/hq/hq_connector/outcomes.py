"""What a wait's outcome means, in words — the closed vocabulary the transcript renders.

``push_events.resolution`` holds the RAW outcome token the wait recorded (`outbox.py`, bounded to 32
chars), because that is the fact. This module is how a surface reads it: one table, one fallback, and
a named state for anything unrecognised rather than a server token leaking into Kuda's view.

The token set is enumerated from the pinned Hermes, not guessed — every ``human.outcome =``
assignment in the tree that can reach a surfaced wait (``approval``, ``sudo``, ``clarify``):

======================  ==========================================  ============================
token                   source                                       label
======================  ==========================================  ============================
once / session / always / deny   tools/approval_prompt.py:52         answered — once / this
                                                                     session / always / denied
provided / skipped      tools/terminal_tool_sudo.py:201,236          answered — password
                                                                     provided / not provided
submitted               tools/clarify_tool.py:147 (batch outcome)    answered
timeout                 approval_prompt.py:165 (sudo 233)            expired, never answered
timed_out               clarify batch outcome                        expired, never answered
cancelled               approval_prompt.py:363 (sudo 247)            withdrawn
notify_failed           approval_gateway_wait.py:283                 not delivered
transport_<failure>     approval_prompt.py:251 (dynamic suffix)      not delivered
error                   human_input_hooks.py:72 (unset/exception)    closed, reason not recorded
======================  ==========================================  ============================

Three rules the table encodes, all learned from this thread's failure class:

* ``notify_failed`` and ``transport_error`` mean **the phone was never told**; rendering them as an
  unknown is the failure-rendered-as-empty defect: Kuda did not miss the prompt, we never asked.
* ``transport_stale`` / ``transport_invalid`` / ``transport_timeout`` mean **the phone answered and
  the answer did not count** — a stale or mismatched request digest, a disallowed choice, a decision
  that arrived after the deadline. Collapsing those into "never reached your phone" tells him the
  system never asked, when he answered and we refused it: the opposite remedy, and the one case
  where he would stop trusting his own recollection.
* an outcome the table does not know is a **named state**, never the raw token and never blank — and
  a token that is not even shaped like one (exception text, a message, a path) is not echoed either.
"""
from __future__ import annotations

import logging
import re

#: The fallback: an unrecognised or absent outcome is a NAMED state, never a raw token, never blank.
UNKNOWN_LABEL = "closed, reason not recorded"

#: token -> label. Keep the labels short: they sit in a transcript line, beside a room and a time.
OUTCOME_LABELS: dict[str, str] = {
    # an answer, carrying the scope of the grant (SR-13: the record keeps the option set, not just
    # "approved") — the four cannot collapse into one word without losing what was granted.
    "once": "answered once",
    "session": "answered this session",
    "always": "answered always",
    "deny": "denied",
    "provided": "password provided",
    "skipped": "password not provided",
    "submitted": "answered",
    # the wait ended without an answer
    "timeout": "expired, never answered",
    "timed_out": "expired, never answered",
    "cancelled": "withdrawn",
    "interrupted": "withdrawn",
    # the transport failed: the prompt never got through
    "notify_failed": "not delivered — never reached your phone",
    "transport_error": "not delivered — never reached your phone",
    # the phone answered and the answer did not count
    "transport_timeout": "answer arrived after the deadline",
    "transport_stale": "answer rejected — stale or mismatched request",
    "transport_invalid": "answer rejected — not an accepted choice",
    # Connector-authored (see CONNECTOR_AUTHORED): the wait ended somewhere we could read, and
    # nothing upstream wrote an outcome — the card it was parked on is no longer blocked.
    "orphaned": "ended — nothing is waiting on it",
    "answered": "answered elsewhere",
    "error": UNKNOWN_LABEL,
}

#: Outcomes WE write, not upstream Hermes. Kept visible so the next reader does not go looking for
#: `orphaned` in the Hermes tree: the drift test asserts tree literals ⊆ this table, never the
#: reverse, so a connector-authored token is additive and nothing upstream will ever emit it.
CONNECTOR_AUTHORED = frozenset({"orphaned", "answered"})

#: ``transport_{failure}`` is built from ``_validate_decision``'s closed literal set
#: (`hermes_cli/approval_transport.py:167-185`): timeout, error, invalid, stale. The set is closed,
#: so it is enumerated — a prefix rule collapsed "we never asked" together with "you answered and we
#: refused it", which is the opposite remedy.
TRANSPORT_FAILURES = ("timeout", "error", "invalid", "stale")

#: What a stored token is allowed to look like. Not decoration: `human.outcome = f"transport_{exc}"`
#: would put exception text in a payload a phone reads, and the prefix-matched label would still
#: render correctly — so the shape is asserted where the field is served, not assumed.
#: Digits are allowed because they are safe in a payload and plausible in a token (`transport_2fa`);
#: excluding them would make such a token *unbounded*, so it would render the fallback and — worse —
#: skip the unknown-token diagnostic that exists to report exactly this kind of drift. Nothing that
#: can carry a message (space, punctuation, slash, uppercase) matches.
_BOUNDED_TOKEN = re.compile(r"^[a-z0-9_]{1,32}$")

#: The three families a terminal outcome belongs to. The transcript's WEIGHT follows this, not the
#: wording: an "answered once" row and a "your answer was rejected" row must not render in identical
#: chrome. Nothing here is amber — amber is a live needs-you, and every one of these is finished.
OUTCOME_FAMILIES: dict[str, str] = {
    "applied": "once session always deny provided skipped submitted",
    "no_effect": "timeout timed_out cancelled interrupted transport_timeout transport_stale "
                 "transport_invalid orphaned answered",
    "never_asked": "notify_failed transport_error",
}
#: The fallback's family: an outcome with no recorded reason is not an application of Kuda's input.
FALLBACK_FAMILY = "no_effect"

#: Unknown-token diagnostics: one line per distinct token per process, capped, because garbage is
#: exactly what this reports and a tree emitting many distinct tokens must not become a log flood or
#: unbounded growth. The count is the input, so the cap is the guard.
_UNKNOWN_TOKENS: set[str] = set()
_UNKNOWN_TOKEN_CAP = 24
_UNKNOWN_SUPPRESSED = False
_log = logging.getLogger(__name__)


def _note_unknown_token(token: str) -> None:
    """One diagnostic line per distinct bounded-but-unknown token (D-1's standard, new surface).

    Safe to receive garbage through: the caller runs ``is_bounded_token()`` FIRST, so a token that
    reaches this line is already a plain identifier — reverse that order and the diagnostic becomes
    the leak it exists to report. A log line, not an audit row: version drift is not a security
    event, and the security surface must not fill with it.
    """
    global _UNKNOWN_SUPPRESSED
    if token in _UNKNOWN_TOKENS:
        return
    if len(_UNKNOWN_TOKENS) >= _UNKNOWN_TOKEN_CAP:
        if not _UNKNOWN_SUPPRESSED:
            _UNKNOWN_SUPPRESSED = True
            _log.warning("hq-connector: further unknown outcome tokens suppressed (cap %d)",
                         _UNKNOWN_TOKEN_CAP)
        return
    _UNKNOWN_TOKENS.add(token)
    _log.warning("hq-connector: unknown outcome token %r rendered as the named fallback", token)


def is_bounded_token(token: object) -> bool:
    """True when a stored outcome token is a plain lower-case identifier of at most 32 chars."""
    return bool(_BOUNDED_TOKEN.match(str(token or "")))


def outcome_family(resolution: str | None) -> str:
    """``applied`` / ``no_effect`` / ``never_asked`` — the axis the transcript's weight follows."""
    token = str(resolution or "").strip().lower()
    for family, members in OUTCOME_FAMILIES.items():
        if token and token in members.split():
            return family
    return FALLBACK_FAMILY


def outcome_label(resolution: str | None) -> str:
    """The label a surface renders for a wait's recorded outcome.

    Never returns the raw token and never returns a blank: an outcome this table does not know is
    ``UNKNOWN_LABEL``, because a value nobody has decided the meaning of is a state in its own right.
    A token that is not even shaped like an outcome (exception text, a message with spaces or a
    path) is not echoed either — it is the same named fallback, so nothing unbounded reaches a phone.

    An unknown-but-bounded token is also *recorded* (``_note_unknown_token``), because a fallback
    that renders correctly and leaves no trace is a failure rendered as empty — the first Hermes bump
    that adds an outcome token would otherwise change every surface silently.
    """
    token = str(resolution or "").strip().lower()
    if not token or not is_bounded_token(token):
        return UNKNOWN_LABEL
    label = OUTCOME_LABELS.get(token)
    if label is None:
        _note_unknown_token(token)
        return UNKNOWN_LABEL
    return label


# ---- faults: a closed set of its own, with the same named fallback ------------------------------
# The version-boundary rule, third surface (`reason`, `resolution_label`, now `fault`): a client that
# meets a value it does not know renders a NAMED generic state, never the raw token and never blank.
FAULT_LABELS: dict[str, str] = {
    "no_close_recorded": "no ending recorded — it may still be waiting; the room leg missed it",
}
UNKNOWN_FAULT_LABEL = "a problem we can't name yet"


def fault_label(fault: str | None) -> str:
    """The words for a row's fault mark. Never the raw token, never blank."""
    token = str(fault or "").strip().lower()
    if not token or not is_bounded_token(token):
        return UNKNOWN_FAULT_LABEL
    return FAULT_LABELS.get(token, UNKNOWN_FAULT_LABEL)


def is_known_fault(fault: str | None) -> bool:
    return str(fault or "").strip().lower() in FAULT_LABELS
