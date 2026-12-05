"""`unreadable` is a value a source returns, and a signal the log carries (Anton's ruling).

The UI renders it quietly — a muted, counted row — so the log must not: a source whose liveness is
*never* readable looks exactly like a queue with some old items in it. One WARNING per distinct
reason per process, hard-capped, because the reason is the input and garbage is what it reports.
"""
from __future__ import annotations

import logging

import pytest

from hermes_hq_connector import liveness
from hermes_hq_connector.liveness import ENDED, UNREADABLE, WAITING, note_unreadable


@pytest.fixture(autouse=True)
def _reset():
    liveness._UNREADABLE_REASONS.clear()
    liveness._UNREADABLE_SUPPRESSED = False
    yield


def test_the_three_answers_are_distinct_values_never_a_bool():
    assert (WAITING, ENDED, UNREADABLE) == ("waiting", "ended", "unreadable")
    assert len({WAITING, ENDED, UNREADABLE}) == 3


def test_one_line_per_distinct_reason(caplog):
    with caplog.at_level(logging.WARNING, logger="hermes_hq_connector.liveness"):
        note_unreadable("board:muchiround")
        note_unreadable("board:muchiround")      # deduped: one line
        note_unreadable("board:other")
    lines = [r.message for r in caplog.records if "liveness unreadable" in r.message]
    assert len(lines) == 2, lines
    assert "board:muchiround" in lines[0] and "board:other" in lines[1]
    # and the row's treatment is stated in the line, because the UI cannot say it
    assert "never resolved" in lines[0]


def test_the_signal_is_capped(caplog):
    with caplog.at_level(logging.WARNING, logger="hermes_hq_connector.liveness"):
        for i in range(liveness._UNREADABLE_CAP + 4):
            note_unreadable(f"reason_{i}")
    lines = [r for r in caplog.records if "liveness unreadable" in r.message]
    suppressed = [r for r in caplog.records if "suppressed" in r.message]
    assert len(lines) == liveness._UNREADABLE_CAP
    assert len(suppressed) == 1
    assert len(liveness._UNREADABLE_REASONS) == liveness._UNREADABLE_CAP


def test_an_unreadable_reason_is_bounded_before_it_is_logged():
    note_unreadable("x" * 500)
    assert len(liveness._UNREADABLE_REASONS.pop()) == 64


def test_the_board_read_reports_unreadable_and_says_why(caplog):
    """The path that once resolved live waits by accident now returns UNREADABLE and is countable."""
    from hermes_hq_connector import board

    assert board.WAITING == WAITING and board.ENDED == ENDED and board.UNREADABLE == UNREADABLE
    with caplog.at_level(logging.WARNING, logger="hermes_hq_connector.liveness"):
        assert board.task_wait_state("no-such-board", "t_1") == UNREADABLE
    assert any("board:no-such-board" in r.message for r in caplog.records)
