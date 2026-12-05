"""The outcome vocabulary: one row per REAL value from the pinned tree, plus the fallback.

Nick's point about the test is the point of the module: injecting an unrecognised value proves the
fallback fires, but it cannot catch the four approval answer values silently landing in it — which is
the actual risk, since `once`/`session`/`always`/`deny` are the most common outcomes in the system.
So every token here is enumerated from a `human.outcome =` assignment in the pinned Hermes (the
source is in each case id), and the fallback is asserted in addition, not instead.

If a future token appears, the test that fails is this one — deliberately, because a new value means
someone decided what it means, not that the UI should print it raw.
"""
from __future__ import annotations

import pytest

from hermes_hq_connector.outcomes import OUTCOME_LABELS, UNKNOWN_LABEL, outcome_label

# token, expected label, where the pinned Hermes writes it
REAL_VALUES = [
    ("once", "answered once", "tools/approval_prompt.py:52"),
    ("session", "answered this session", "tools/approval_prompt.py:52"),
    ("always", "answered always", "tools/approval_prompt.py:52"),
    ("deny", "denied", "tools/approval_prompt.py:52"),
    ("provided", "password provided", "tools/terminal_tool_sudo.py:201"),
    ("skipped", "password not provided", "tools/terminal_tool_sudo.py:236"),
    ("submitted", "answered", "tools/clarify_tool.py:147 (batch outcome)"),
    ("timeout", "expired, never answered", "tools/approval_prompt.py:165"),
    ("timed_out", "expired, never answered", "tools/clarify_tool.py:147 (batch outcome)"),
    ("cancelled", "withdrawn", "tools/approval_prompt.py:363"),
    ("notify_failed", "not delivered — never reached your phone",
     "tools/approval_gateway_wait.py:283"),
    ("error", UNKNOWN_LABEL, "tools/human_input_hooks.py:72 (unset outcome, or an exception)"),
]


@pytest.mark.parametrize("token,label,source", REAL_VALUES, ids=[v[0] for v in REAL_VALUES])
def test_every_real_outcome_maps_to_a_label(token, label, source):
    assert outcome_label(token) == label, source
    # and the four approval answers specifically must NOT be the fallback
    assert label != UNKNOWN_LABEL or token == "error", source


def test_the_four_transport_failures_are_enumerated_not_prefix_matched():
    """`_validate_decision` returns one of four literals — and they do NOT mean the same thing.

    A prefix rule labelled all four "never reached your phone". Two of them mean the phone answered
    and the answer was refused, which is the opposite remedy and the case where Kuda would stop
    trusting his own recollection.
    """
    from hermes_hq_connector.outcomes import TRANSPORT_FAILURES

    assert TRANSPORT_FAILURES == ("timeout", "error", "invalid", "stale")
    assert outcome_label("transport_error") == "not delivered — never reached your phone"
    assert outcome_label("transport_timeout") == "answer arrived after the deadline"
    assert outcome_label("transport_stale") == "answer rejected — stale or mismatched request"
    assert outcome_label("transport_invalid") == "answer rejected — not an accepted choice"
    # a failure not in the closed set is the named fallback, not a delivery claim
    assert outcome_label("transport_weird") == UNKNOWN_LABEL


def test_a_stored_token_is_bounded_before_it_is_served():
    """Anton's guard: `f"transport_{exc}"` would put exception text in a payload a phone reads.

    The label table can't catch that — a prefix-matched or unknown suffix still renders as *some*
    label — so the SHAPE of the token is asserted where the field is served.
    """
    from hermes_hq_connector.outcomes import is_bounded_token

    for token in OUTCOME_LABELS:
        assert is_bounded_token(token), token          # what the table declares
    for token in ("timeout", "transport_stale", "notify_failed", "once"):
        assert is_bounded_token(token)
    # anything that is not a plain identifier never renders — and is never echoed back
    # a digit-bearing token is bounded (and therefore still diagnosed), per the pattern's note
    assert is_bounded_token("transport_2fa")
    for bad in ("OSError: [Errno 111] Connection refused",
                "transport_OSError: [Errno 111] Connection refused",
                "/home/user/.hermes/hq/hq.db",
                "a" * 33,
                "Mixed_Case"):
        assert not is_bounded_token(bad), bad
        assert outcome_label(bad) == UNKNOWN_LABEL          # including a case-mixed identifier
        assert "/home" not in outcome_label(bad) and "Errno" not in outcome_label(bad)


def test_unrecognised_and_absent_get_the_named_fallback():
    for value in (None, "", "   ", "some_future_token", "approve_all_v2"):
        assert outcome_label(value) == UNKNOWN_LABEL


def test_the_case_is_normalised_not_the_token_printed():
    assert outcome_label("TIMEOUT") == "expired, never answered"
    assert outcome_label("  Always  ") == "answered always"
    # nothing the table does not know is ever echoed back
    assert outcome_label("weird-mixed_CASE") == UNKNOWN_LABEL


def test_the_vocabulary_is_closed_and_small():
    """Four answer values, three endings, two delivery failures, one named fallback."""
    assert set(OUTCOME_LABELS) == {
        "once", "session", "always", "deny", "provided", "skipped", "submitted",
        "timeout", "timed_out", "cancelled", "interrupted", "notify_failed", "error",
        "transport_timeout", "transport_error", "transport_stale", "transport_invalid",
        "orphaned", "answered"}
    # every label is a short phrase, and none is a raw token from the set
    for token, label in OUTCOME_LABELS.items():
        assert label != token
        assert len(label) <= 46


def test_an_unknown_token_is_recorded_once_per_process(caplog):
    """Nick's ask: the fallback renders correctly and leaves a trace (D-1's standard, new surface).

    A fallback that is silent is a failure rendered as empty — the first Hermes bump that adds a
    token would change every surface with nothing to read.
    """
    import logging

    from hermes_hq_connector import outcomes

    outcomes._UNKNOWN_TOKENS.clear()
    outcomes._UNKNOWN_SUPPRESSED = False
    with caplog.at_level(logging.WARNING, logger="hermes_hq_connector.outcomes"):
        assert outcome_label("brand_new_token") == UNKNOWN_LABEL
        assert outcome_label("brand_new_token") == UNKNOWN_LABEL       # deduped: one line
        assert outcome_label("transport_weird") == UNKNOWN_LABEL
    lines = [r.message for r in caplog.records if "rendered as the named fallback" in r.message]
    assert len(lines) == 2, lines                                       # two distinct tokens
    assert "brand_new_token" in lines[0] and "transport_weird" in lines[1]
    # a bounded token only: the guard runs first, so the diagnostic never echoes exception text
    with caplog.at_level(logging.WARNING, logger="hermes_hq_connector.outcomes"):
        assert outcome_label("OSError: [Errno 111] refused") == UNKNOWN_LABEL
    assert not [r for r in caplog.records if "Errno" in str(r.message)]
    assert not [r for r in caplog.records if "/home" in str(r.message)]


def test_the_unknown_signal_is_capped(caplog):
    """Garbage is what this reports, so it must be safe to receive garbage through."""
    import logging

    from hermes_hq_connector import outcomes

    outcomes._UNKNOWN_TOKENS.clear()
    outcomes._UNKNOWN_SUPPRESSED = False
    from hermes_hq_connector.outcomes import _UNKNOWN_TOKEN_CAP

    junk = [f"tok_{a}{b}" for a in "abc" for b in "abcdefghijkl"][:_UNKNOWN_TOKEN_CAP + 5]
    assert len(junk) == _UNKNOWN_TOKEN_CAP + 5
    with caplog.at_level(logging.WARNING, logger="hermes_hq_connector.outcomes"):
        for token in junk:
            outcome_label(token)
    tokens = [r for r in caplog.records if "rendered as the named fallback" in r.message]
    suppressed = [r for r in caplog.records if "suppressed" in r.message]
    assert len(tokens) == _UNKNOWN_TOKEN_CAP
    assert len(suppressed) == 1                                        # one line, not five
    assert len(outcomes._UNKNOWN_TOKENS) == _UNKNOWN_TOKEN_CAP


def test_the_weight_axis_is_one_family_per_token():
    """Joan's axis, from the table rather than per screen: applied / no_effect / never_asked."""
    from hermes_hq_connector.outcomes import FALLBACK_FAMILY, outcome_family

    for token in ("once", "session", "always", "deny", "provided", "skipped", "submitted"):
        assert outcome_family(token) == "applied", token
    for token in ("timeout", "timed_out", "transport_timeout", "transport_stale", "transport_invalid"):
        assert outcome_family(token) == "no_effect", token
    for token in ("notify_failed", "transport_error"):
        assert outcome_family(token) == "never_asked", token
    # connector-authored endings are no-effect too: nothing is waiting, nothing failed for the human
    for token in ("orphaned", "answered"):
        assert outcome_family(token) == "no_effect", token
    # every token has exactly one family, and the fallback is the no-effect one
    from hermes_hq_connector.outcomes import OUTCOME_FAMILIES
    seen = [t for members in OUTCOME_FAMILIES.values() for t in members.split()]
    assert sorted(seen) == sorted(set(seen))                           # no token in two families
    assert set(seen) | {"error"} == set(OUTCOME_LABELS)                # and none left unassigned
    assert FALLBACK_FAMILY == "no_effect"
    assert outcome_family(None) == "no_effect" and outcome_family("unknown_thing") == "no_effect"


def test_the_fault_vocabulary_is_closed_with_a_named_fallback():
    """Anton's third version-boundary surface: a client renders a NAMED state, never a raw token."""
    from hermes_hq_connector.outcomes import (
        FAULT_LABELS, UNKNOWN_FAULT_LABEL, fault_label, is_known_fault)

    assert set(FAULT_LABELS) == {"no_close_recorded"}
    # the copy leads with what it means for the WAIT, then the fault: he cannot act on our bug
    label = fault_label("no_close_recorded")
    assert label.startswith("no ending recorded")
    assert "may still be waiting" in label
    for unknown in (None, "", "some_future_fault", "OSError: [Errno 111] refused"):
        assert fault_label(unknown) == UNKNOWN_FAULT_LABEL
        assert not is_known_fault(unknown)
    assert is_known_fault("NO_CLOSE_RECORDED")            # normalised, not echoed
    assert fault_label("NO_CLOSE_RECORDED") == label
