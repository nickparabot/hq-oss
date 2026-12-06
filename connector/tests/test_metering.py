"""P2 metering: rollup, allowances, the wall, alerts.

Everything here runs against throwaway ``hq.db`` and ``state.db`` files under ``tmp_path``; no
live database is ever opened (same rule as the rest of the suite).
"""
from __future__ import annotations

import sqlite3
import time
from datetime import date, timedelta

import pytest

from hq.hq_connector import metering
from hq.hq_connector.store import Store

ORG = "org_kuda_dogfood"
STAFF_ORG = "org_second_business"

STATE_SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, model TEXT,
    started_at REAL NOT NULL, message_count INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS session_model_usage (
    session_id TEXT NOT NULL, model TEXT NOT NULL, billing_provider TEXT NOT NULL DEFAULT '',
    billing_base_url TEXT NOT NULL DEFAULT '', billing_mode TEXT NOT NULL DEFAULT '',
    task TEXT NOT NULL DEFAULT '', api_call_count INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    reasoning_tokens INTEGER NOT NULL DEFAULT 0, estimated_cost_usd REAL NOT NULL DEFAULT 0,
    actual_cost_usd REAL NOT NULL DEFAULT 0, cost_status TEXT, cost_source TEXT,
    first_seen REAL, last_seen REAL,
    PRIMARY KEY (session_id, model, billing_provider, billing_base_url, billing_mode, task)
);
"""


def _day(offset: int = 0) -> str:
    return (date.today() - timedelta(days=offset)).isoformat()


def _ts(day: str, hour: int = 12) -> float:
    import datetime as _dt
    d = _dt.datetime.strptime(day, "%Y-%m-%d").replace(hour=hour, tzinfo=_dt.timezone.utc)
    return d.timestamp()


@pytest.fixture
def store(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    s = Store(tmp_path / "hq.db")
    with s._conn(write=True) as conn:
        for device_id, org, role in (("d_owner", ORG, "owner"), ("d_staff", ORG, "staff"),
                                     ("d_other", STAFF_ORG, "owner")):
            conn.execute(
                "INSERT INTO devices (id, label, profile, jwk_x, jwk_y, thumbprint, status, created_at,"
                " role, visa_org) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (device_id, device_id, "default", "x", "y", f"t_{device_id}", "active", int(time.time()),
                 role, org))
    return s


def _write_session(home, *, session_id, user_id, day, messages=1, input_tokens=100,
                   output_tokens=10, cache=0, cost=0.01, source="hq"):
    home.mkdir(parents=True, exist_ok=True)
    db = home / "state.db"
    conn = sqlite3.connect(db)
    conn.executescript(STATE_SCHEMA)
    conn.execute("INSERT INTO sessions (id, source, user_id, model, started_at, message_count)"
                 " VALUES (?,?,?,?,?,?)",
                 (session_id, source, user_id, "deepseek/deepseek-v4.1-flash-1017", _ts(day), messages))
    conn.execute("INSERT INTO session_model_usage (session_id, model, api_call_count, input_tokens,"
                 " output_tokens, cache_read_tokens, estimated_cost_usd) VALUES (?,?,?,?,?,?,?)",
                 (session_id, "deepseek/deepseek-v4.1-flash-1017", 2, input_tokens, output_tokens,
                  cache, cost))
    conn.commit()
    conn.close()


def test_rollup_is_idempotent_and_attributes_from_the_device(store, tmp_path):
    home = tmp_path / "home"
    day = _day(1)
    _write_session(home, session_id="s1", user_id="hq-device:hq-device:d_owner", day=day,
                   messages=4, input_tokens=1000, output_tokens=100, cache=500, cost=0.25)
    _write_session(home, session_id="s2", user_id="hq-device:d_staff", day=day, messages=2,
                   input_tokens=500, output_tokens=50, cost=0.10)

    first = metering.rollup(store, day)
    second = metering.rollup(store, day)

    assert first["orgs"] == second["orgs"], "a re-run must not add to the day"
    assert first["attributed_now"] == 2 and second["attributed_now"] == 0
    row = first["orgs"][ORG]
    assert row["sessions"] == 2 and row["messages"] == 6
    assert row["input_tokens"] == 1500 and row["output_tokens"] == 150
    assert row["cache_read_tokens"] == 500
    with store._conn() as conn:
        n = conn.execute("SELECT COUNT(*) AS n FROM usage_daily WHERE day = ?", (day,)).fetchone()["n"]
        org = conn.execute("SELECT org_id FROM session_org WHERE session_id = 's1'").fetchone()["org_id"]
    assert n == 1 and org == ORG


def test_unattributed_sessions_are_reported_never_folded_in(store, tmp_path):
    home = tmp_path / "home"
    day = _day(1)
    _write_session(home, session_id="s_orphan", user_id="hq-device:d_unknown", day=day)
    _write_session(home, session_id="s_cli", user_id=None, day=day)
    rep = metering.rollup(store, day)
    assert rep["unattributed"] == 2
    assert rep["orgs"] == {}
    out = metering.report(store, days=3)
    assert out["unattributed"]["sessions"] == 2
    assert out["orgs"] == []


def test_budget_state_counts_actions_and_projects_the_burn(store):
    day = _day(0)
    with store._conn(write=True) as conn:
        conn.execute("INSERT INTO usage_daily (org_id, day, sessions, messages, input_tokens,"
                     " output_tokens, cache_read_tokens, cost_usd) VALUES (?,?,?,?,?,?,?,?)",
                     (ORG, day, 3, 30, 400_000, 40_000, 1_000_000, 1.5))
        conn.execute("INSERT INTO decisions (id, backend_id, device_id, owner_label, client_ref,"
                     " item_kind, item_ref, question_snapshot, options_snapshot, chosen, decided_at)"
                     " VALUES ('dec1','b','d_staff','Kuda','r1','approval','x','q','[]','allow',?)",
                     (int(time.time()),))
        metering.set_budget(conn, ORG, period="month", token_allowance=1_000_000, soft_pct=80)
        st = metering.budget_state(conn, ORG)
    assert st["actions"] == {"messages": 30, "decisions": 1, "total": 31}
    # 400k + 40k + 1M/10 = 540k of a 1M allowance.
    assert st["tokens_used"] == 540_000
    assert st["pct"] == 54 and st["state"] == metering.STATE_OK
    assert st["projection"]["per_day"] > 0

    with store._conn(write=True) as conn:
        metering.set_budget(conn, ORG, period="month", token_allowance=600_000)
        st = metering.budget_state(conn, ORG)
        assert st["state"] == metering.STATE_SOFT and st["pct"] == 90
        metering.set_budget(conn, ORG, period="month", token_allowance=100_000)
        st = metering.budget_state(conn, ORG)
    assert st["state"] == metering.STATE_STOPPED
    assert "allowance" in st["message"] and str(st["actions"]["total"]) in st["message"]


def test_seat_state_is_the_rule_kuda_settled(store):
    assert metering.seat_state(metering.STATE_STOPPED, "owner") == metering.STATE_DEGRADED
    assert metering.seat_state(metering.STATE_STOPPED, "staff") == metering.STATE_STOPPED
    assert metering.seat_state(metering.STATE_STOPPED, "staff", hard_stop=False) == metering.STATE_DEGRADED
    assert metering.seat_state(metering.STATE_SOFT, "staff") == metering.STATE_SOFT


def test_wall_degrades_an_owner_and_stops_staff(store):
    day = _day(0)
    wall = metering.Wall(store, degrade_model="deepseek/deepseek-v4-flash", cache_s=0)
    with store._conn(write=True) as conn:
        conn.execute("INSERT INTO usage_daily (org_id, day, sessions, messages, input_tokens,"
                     " output_tokens, cache_read_tokens, cost_usd) VALUES (?,?,?,?,?,?,?,?)",
                     (ORG, day, 1, 5, 900_000, 90_000, 0, 1.0))
        metering.set_budget(conn, ORG, token_allowance=500_000)
        metering.attribute(conn, "s_owner", org_id=ORG, device_id="d_owner")
        metering.attribute(conn, "s_staff", org_id=ORG, device_id="d_staff")

    request = {"model": "deepseek/deepseek-v4.1-flash-1017", "messages": []}
    owner = wall.request_model(dict(request), session_id="s_owner")
    assert owner is not None and owner["request"]["model"] == "deepseek/deepseek-v4-flash"
    assert owner["reason"] == "allowance_degraded"
    # A staff seat at the wall is stopped: the ticket gate refuses new sockets, and an open one
    # is closed from the llm_request seam while the in-flight request is capped at the cheaper
    # model (the middleware contract can rewrite a request but cannot refuse one).
    closed = []
    original_close = metering._close_device_sockets
    metering._close_device_sockets = lambda device_id: closed.append(device_id) or 1
    try:
        staff = wall.request_model(dict(request), session_id="s_staff")
    finally:
        metering._close_device_sockets = original_close
    assert staff is not None and staff["request"]["model"] == "deepseek/deepseek-v4-flash"
    assert closed == ["d_staff"], "the open staff socket is closed, not left running"

    with pytest.raises(metering.WallStopped) as stop:
        wall.check_ticket("d_staff")
    assert "allowance" in stop.value.message
    owner_wall = metering.Wall(store, cache_s=0)
    owner_wall.check_ticket("d_owner")  # an owner is never locked out of their own business


def test_wall_sees_today_live_without_a_rollup(store, tmp_path):
    """M-1: today is counted from state.db, so the wall cannot engage a day late."""
    home = tmp_path / "home"
    _write_session(home, session_id="s_today", user_id="hq-device:hq-device:d_staff", day=_day(0),
                   input_tokens=1_000_000)
    with store._conn(write=True) as conn:
        metering.set_budget(conn, ORG, token_allowance=100_000)
        st = metering.budget_state(conn, ORG)
    assert st["tokens_used"] >= 1_000_000
    assert st["state"] == metering.STATE_STOPPED


def test_attribute_now_uses_the_device_login_not_the_source(store, tmp_path):
    """M-3: a phone that sends source=cli is still attributed from its device."""
    home = tmp_path / "home"
    _write_session(home, session_id="s_cli", user_id="hq-device:hq-device:d_staff", day=_day(0),
                   source="cli")
    assert metering.attribute_now(store, "s_cli") == ORG


def test_budget_zero_or_absent_means_no_wall(store):
    wall = metering.Wall(store, cache_s=0)
    with store._conn(write=True) as conn:
        metering.attribute(conn, "s1", org_id=ORG, device_id="d_staff")
    assert wall.request_model({"model": "m"}, session_id="s1") is None
    wall.check_ticket("d_staff")  # no budget row -> passes


def test_alerts_fire_once_per_threshold_with_a_projection(store, tmp_path):
    home = tmp_path / "home"
    day = _day(1)
    _write_session(home, session_id="s1", user_id="hq-device:d_owner", day=day, messages=10,
                   input_tokens=90_000, output_tokens=5_000, cost=0.5)
    with store._conn(write=True) as conn:
        metering.set_budget(conn, ORG, token_allowance=100_000)
    first = metering.rollup(store, day)
    assert [a["threshold"] for a in first["alerts"]] == [80]
    assert "Thursday" in first["alerts"][0]["detail"] or "ends" in first["alerts"][0]["detail"]
    second = metering.rollup(store, day)
    assert second["alerts"] == [], "the same wall is never announced twice"
    with store._conn() as conn:
        kinds = [r["kind"] for r in conn.execute("SELECT kind FROM push_events")]
    assert kinds.count("usage_alert") == 1


def test_top_up_moves_the_wall_back(store):
    day = _day(0)
    with store._conn(write=True) as conn:
        conn.execute("INSERT INTO usage_daily (org_id, day, sessions, messages, input_tokens,"
                     " output_tokens, cache_read_tokens, cost_usd) VALUES (?,?,?,?,?,?,?,?)",
                     (ORG, day, 1, 1, 120_000, 0, 0, 1.0))
        metering.set_budget(conn, ORG, token_allowance=100_000)
        assert metering.budget_state(conn, ORG)["state"] == metering.STATE_STOPPED
        metering.add_top_up(conn, ORG, 50_000, note="goodwill")
        st = metering.budget_state(conn, ORG)
    # Consumption is not rewound; the ceiling is what moved: 120k used of 100k + 50k = 80%, soft.
    assert st["tokens_used"] == 120_000 and st["token_allowance"] == 150_000
    assert st["pct"] == 80 and st["state"] == metering.STATE_SOFT
    assert st["token_allowance_base"] == 100_000 and st["top_up_tokens"] == 50_000


def test_period_bounds_are_utc_calendar_periods():
    assert metering.period_bounds("month", "2026-11-11") == ("2026-11-01", "2026-11-11")
    assert metering.period_bounds("week", "2026-11-11") == ("2026-11-09", "2026-11-11")  # Monday
    assert metering.period_bounds("day", "2026-11-11") == ("2026-11-11", "2026-11-11")
    assert metering.period_key("month", "2026-11-11") == "month:2026-11-01"


def test_nightly_rolls_each_completed_day_once_and_repairs_a_missed_night(store, tmp_path):
    home = tmp_path / "home"
    day = _day(1)
    _write_session(home, session_id="s1", user_id="hq-device:d_owner", day=day, messages=3,
                   input_tokens=1_000, output_tokens=100, cost=0.2)

    first = metering.nightly(store, backfill_days=3)
    assert [r["day"] for r in first][-1] == day
    assert metering.rolled(store, day)
    assert first[-1]["orgs"][ORG]["messages"] == 3
    # The same tick a minute later: nothing left to do, so no second charge for the day.
    assert metering.nightly(store, backfill_days=3) == []
    with store._conn() as conn:
        rows = conn.execute("SELECT COUNT(*) AS n FROM usage_daily WHERE day = ?", (day,)).fetchone()["n"]
    assert rows == 1

    # A dashboard that was down for the night: the next tick rolls the day it missed.
    with store._conn(write=True) as conn:
        conn.execute("DELETE FROM meta WHERE key = ?", (metering._marker(day),))
    assert [r["day"] for r in metering.nightly(store, backfill_days=3)] == [day]


def test_nightly_rollup_job_tick_is_the_same_job(store):
    job = metering.NightlyRollup(store, interval_s=0.05, backfill_days=1)
    assert metering.nightly(store, backfill_days=1) != []       # the day is still unrolled
    assert job.tick() == []                                     # tick() rolls nothing twice


def test_cli_metering_is_reachable_and_wired(store, tmp_path):
    """`hermes hq metering ...` goes through cli.handle to cli_usage.handle (no second CLI)."""
    import argparse
    import io

    from hq.hq_connector.cli_usage import handle, setup

    day = _day(1)
    _write_session(tmp_path / "home", session_id="s1", user_id="hq-device:d_owner", day=day, messages=7)

    parser = argparse.ArgumentParser()
    setup(parser.add_subparsers(dest="hq_command"))
    out = io.StringIO()
    args = parser.parse_args(["metering", "rollup", "--day", day])
    assert handle(args, out, store) == 0
    assert f"{day}: 1 sessions, 1 businesses, 0 unattributed, 0 alerts" in out.getvalue()

    with store._conn(write=True) as conn:
        metering.set_budget(conn, ORG, token_allowance=100_000)
    out = io.StringIO()
    assert handle(parser.parse_args(["metering", "show", ORG, "--json"]), out, store) == 0
    assert '"state": "ok"' in out.getvalue()

    out = io.StringIO()
    assert handle(parser.parse_args(["metering", "top-up", ORG, "--tokens", "5000", "--note", "x"]),
                  out, store) == 0
    assert "now ok" in out.getvalue()
    assert handle(parser.parse_args(["metering"]), out, store) == 2
