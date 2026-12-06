"""Usage metering: per-session usage rolled up per business, allowances, and the wall.

Four pieces, one spine (docs/plans/hq-admin-console.md, P2; Kuda's decisions of 2026-11-11):

* ``session_org`` attributes a Hermes session id to the business (Logto org) whose device created
  it. Written at attribution time — the first LLM request, the ``on_session_start`` hook, or the
  nightly rollup — and backfilled for every ``source='hq'`` session already on the box.
* ``usage_daily`` is the rollup: one row per (org, UTC day), recomputed from
  ``session_model_usage`` joined to ``session_org``. A re-run of the same day deletes and rewrites
  that day in one transaction, so it cannot double count.
* ``budgets`` / ``top_ups`` carry the internal token allowance. The owner-facing number is
  **actions** (messages + decisions), per Kuda decision 2.
* The wall (decision 3): **hard stop for staff seats, degrade to the cheaper model for owner
  seats**. :class:`Wall` answers "which state is this business in" and enforces it at the two
  seams a plugin owns — the ``llm_request`` middleware (degrade) and the ws-ticket mint (stop).

Attribution rules that matter:

* A session whose device has no ``visa_org`` stays **unattributed**: the rollup reports it in
  ``unattributed`` and never folds it into another business. A silent gap would make the numbers
  lie exactly when someone is over budget (plan, "Risks").
* Usage is attributed to the UTC day the **session started**, because ``session_model_usage`` is
  cumulative per (session, model, …) and carries no per-day split. One session, one day, whole.
"""
from __future__ import annotations

import logging
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Iterable, Optional

_log = logging.getLogger("hq_connector")

DAY_S = 86400
DEFAULT_PERIOD = "month"
DEFAULT_SOFT_PCT = 80
DEFAULT_DEGRADE_MODEL = "deepseek/deepseek-v4-flash"
PERIODS = ("day", "week", "month")

STATE_OK = "ok"            # under the soft threshold
STATE_SOFT = "soft"        # at/over soft_pct, under the allowance
STATE_DEGRADED = "degraded"  # over the allowance; owner seats continue on the cheaper model
STATE_STOPPED = "stopped"  # over the allowance; staff seats are refused

# What each seat sees at the wall. Plain words, no internal token numbers in the staff copy:
# the owner-facing unit is actions (Kuda decision 2), and a support ticket is what an
# unexplained "error" turns into.
STOP_MESSAGE = (
    "This business has used its monthly allowance ({actions} actions, {used} of {allowance} units of "
    "assistant capacity). Staff seats are paused until Muchiround tops the allowance up — ask the "
    "business owner to request a top-up. The rest of the app still works."
)
DEGRADE_MESSAGE = (
    "This business has reached its monthly allowance ({actions} actions). The owner's chats continue "
    "on the lower-cost model until Muchiround tops the allowance up."
)
SOFT_MESSAGE = (
    "This business is at {pct}% of its monthly allowance ({actions} actions). At this rate the "
    "allowance {ends}."
)

SCHEMA = """
-- session_org is owned by orgs_schema (the attribution spine), not here: one table, one DDL.

-- One row per (business, UTC day). Recomputable from state.db at any time; see metering.rollup.
CREATE TABLE IF NOT EXISTS usage_daily (
    org_id           TEXT NOT NULL,
    day              TEXT NOT NULL,
    sessions         INTEGER NOT NULL DEFAULT 0,
    messages         INTEGER NOT NULL DEFAULT 0,
    input_tokens     INTEGER NOT NULL DEFAULT 0,
    output_tokens    INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd         REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (org_id, day)
);

CREATE TABLE IF NOT EXISTS budgets (
    org_id          TEXT PRIMARY KEY,
    period          TEXT NOT NULL DEFAULT 'month',
    token_allowance INTEGER NOT NULL DEFAULT 0,
    tokens_used     INTEGER NOT NULL DEFAULT 0,
    soft_pct        INTEGER NOT NULL DEFAULT 80,
    hard_stop       INTEGER NOT NULL DEFAULT 1,
    updated_at      INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS top_ups (
    id         TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL,
    tokens     INTEGER NOT NULL,
    note       TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS top_ups_org ON top_ups (org_id, created_at);

-- One row per (business, period, threshold): "Muchiround was told" is a fact you can read back,
-- and the nightly re-run cannot tell us twice about the same wall.
CREATE TABLE IF NOT EXISTS usage_alerts (
    org_id     TEXT NOT NULL,
    period_key TEXT NOT NULL,
    threshold  INTEGER NOT NULL,
    state      TEXT NOT NULL DEFAULT '',
    pct        INTEGER NOT NULL DEFAULT 0,
    detail     TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (org_id, period_key, threshold)
);

-- Sessions the rollup could not attribute to a business. Kept as a number so the console can say
-- "unattributed" out loud instead of quietly folding it into a business (plan, "Risks").
CREATE TABLE IF NOT EXISTS usage_unattributed (
    day               TEXT PRIMARY KEY,
    sessions          INTEGER NOT NULL DEFAULT 0,
    messages          INTEGER NOT NULL DEFAULT 0,
    input_tokens      INTEGER NOT NULL DEFAULT 0,
    output_tokens     INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd          REAL NOT NULL DEFAULT 0,
    updated_at        INTEGER NOT NULL DEFAULT 0
);
"""


# ---- time -----------------------------------------------------------------------------------

def utc_day(ts: Optional[float] = None) -> str:
    return datetime.fromtimestamp(ts if ts is not None else time.time(), timezone.utc).strftime("%Y-%m-%d")


def _day_date(day: str) -> date:
    return datetime.strptime(day, "%Y-%m-%d").date()


def period_bounds(period: str, today: Optional[str] = None) -> tuple[str, str]:
    """``(first_day, last_day)`` inclusive, UTC. Unknown periods fall back to ``month``."""
    d = _day_date(today or utc_day())
    if period == "day":
        return d.isoformat(), d.isoformat()
    if period == "week":
        start = d - timedelta(days=d.weekday())
        return start.isoformat(), d.isoformat()
    start = d.replace(day=1)
    return start.isoformat(), d.isoformat()


def period_key(period: str, today: Optional[str] = None) -> str:
    first, _ = period_bounds(period, today)
    return f"{period}:{first}"


# ---- attribution ---------------------------------------------------------------------------

def device_id_of_user_id(user_id: Optional[str]) -> str:
    """The device id inside ``hq-device:<id>`` (accepting a doubly-prefixed legacy value)."""
    raw = str(user_id or "")
    if not raw:
        return ""
    parts = [p for p in raw.split(":") if p]
    return parts[-1] if parts else ""


def session_org(conn: sqlite3.Connection, session_id: str) -> Optional[dict]:
    row = conn.execute("SELECT * FROM session_org WHERE session_id = ?", (session_id,)).fetchone()
    return dict(row) if row is not None else None


def attribute(conn: sqlite3.Connection, session_id: str, *, org_id: str, device_id: str = "",
              started_at: int = 0) -> bool:
    """Insert the attribution if absent. Never moves a session between businesses."""
    if not session_id or not org_id:
        return False
    cur = conn.execute(
        "INSERT OR IGNORE INTO session_org (session_id, org_id, device_id, started_at) VALUES (?,?,?,?)",
        (session_id, org_id, device_id, int(started_at or 0)))
    return cur.rowcount == 1


def _devices(conn: sqlite3.Connection) -> dict[str, dict]:
    """``device id -> {org, role, label}`` for every device that has a Visa org."""
    out: dict[str, dict] = {}
    for row in conn.execute("SELECT id, label, role, visa_org FROM devices WHERE visa_org != ''"):
        out[row["id"]] = {"org": row["visa_org"], "role": row["role"] or "", "label": row["label"] or ""}
    return out


def org_for_user_id(devices: dict[str, dict], user_id: Optional[str]) -> Optional[dict]:
    device_id = device_id_of_user_id(user_id)
    hit = devices.get(device_id)
    if hit is None:
        return None
    return {"org_id": hit["org"], "device_id": device_id, "role": hit["role"]}


# ---- state.db reads (read-only, bound parameters, module constants only) ---------------------

def attribute_now(store, session_id: str, *, profile: Optional[str] = None) -> Optional[str]:
    """Attribute ``session_id`` from its own ``state.db`` row right now; return the org or None.

    Used at the two moments a session first exists for us: the ``on_session_start`` hook and the
    first LLM request of a session that predates this release.
    """
    if not session_id:
        return None
    media = _state_db_modules()
    if profile is None:
        from .hooks import current_profile
        profile = current_profile()
    db = media.state_db(profile)
    if db is None:
        return None
    try:
        with media._ro_connect(db) as conn:  # type: ignore[attr-defined]
            row = conn.execute("SELECT user_id, started_at FROM sessions WHERE id = ?",
                               (session_id,)).fetchone()
    except sqlite3.Error as exc:
        _log.warning("hq-connector: metering: state.db unreadable: %s", type(exc).__name__)
        return None
    if row is None:
        return None
    # The client-written ``source`` decides nothing here: a phone can send ``source: "cli"`` and
    # the login it stamped on the row still names its device (same rule as orgs.attribute_from_state).
    with store._conn(write=True) as conn:
        hit = org_for_user_id(_devices(conn), row["user_id"])
        if hit is None:
            return None
        attribute(conn, session_id, org_id=hit["org_id"], device_id=hit["device_id"],
                  started_at=int(row["started_at"] or 0))
    return hit["org_id"]


def _state_db_modules():
    from . import media  # one implementation of profile -> state.db, read-only connect
    return media


def iter_state_dbs() -> list[tuple[str, Any]]:
    """``[(profile, path)]`` for the root home and every real profile, both with a state.db."""
    media = _state_db_modules()
    from .store import hermes_root
    names = ["default"]
    pdir = hermes_root() / "profiles"
    if pdir.is_dir():
        names += [c.name for c in sorted(pdir.iterdir()) if c.is_dir() and not c.name.startswith(".")]
    out: list[tuple[str, Any]] = []
    for name in names:
        db = media.state_db(name)
        if db is not None:
            out.append((name, db))
    return out


def _sessions_on(db_path, day: str) -> list[dict]:
    """HQ sessions whose UTC start day is ``day`` (plus their per-session usage totals)."""
    media = _state_db_modules()
    start = int(datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())
    with media._ro_connect(db_path) as conn:  # type: ignore[attr-defined]
        rows = conn.execute(
            "SELECT id, started_at, message_count, user_id FROM sessions"
            " WHERE (source = 'hq' OR user_id LIKE 'hq-device:%')"
            " AND started_at >= ? AND started_at < ?", (start, start + DAY_S)).fetchall()
        if not rows:
            return []
        ids = [r["id"] for r in rows]
        marks = ",".join("?" for _ in ids)
        usage = {u["session_id"]: dict(u) for u in conn.execute(
            "SELECT session_id, api_call_count, input_tokens, output_tokens, cache_read_tokens,"
            " estimated_cost_usd, actual_cost_usd FROM ("
            "  SELECT session_id, SUM(api_call_count) AS api_call_count, SUM(input_tokens) AS input_tokens,"
            "         SUM(output_tokens) AS output_tokens, SUM(cache_read_tokens) AS cache_read_tokens,"
            "         SUM(estimated_cost_usd) AS estimated_cost_usd,"
            "         SUM(actual_cost_usd) AS actual_cost_usd"
            f"    FROM session_model_usage WHERE session_id IN ({marks}) GROUP BY session_id)", ids).fetchall()}
    out = []
    for r in rows:
        u = usage.get(r["id"]) or {}
        # Actual cost wins when the provider told us; the estimate is the fallback (see
        # session_model_usage.cost_source).
        cost = float(u.get("actual_cost_usd") or 0.0) or float(u.get("estimated_cost_usd") or 0.0)
        out.append({
            "session_id": r["id"], "started_at": int(r["started_at"] or 0),
            "messages": int(r["message_count"] or 0), "user_id": r["user_id"],
            "calls": int(u.get("api_call_count") or 0),
            "input_tokens": int(u.get("input_tokens") or 0),
            "output_tokens": int(u.get("output_tokens") or 0),
            "cache_read_tokens": int(u.get("cache_read_tokens") or 0),
            "cost_usd": cost,
        })
    return out


# ---- rollup ---------------------------------------------------------------------------------

def rollup(store, day: Optional[str] = None, *, now: Optional[int] = None) -> dict:
    """Recompute ``usage_daily`` for one UTC day (default: yesterday). Idempotent.

    Sources: every profile's ``state.db`` (read-only) and the connector's own ``hq.db``. The day
    is deleted and rewritten inside one ``BEGIN IMMEDIATE`` transaction, so a crash leaves the
    previous rollup intact and a re-run produces byte-identical rows.
    """
    today = utc_day(now)
    target = day or (date.fromisoformat(today) - timedelta(days=1)).isoformat()
    report: dict[str, Any] = {"day": target, "orgs": {}, "sessions": 0, "unattributed": 0,
                              "attributed_now": 0, "profiles": [], "alerts": []}
    # 1. read state.db first (outside the write transaction: it can be slow and must not hold
    #    hq.db's write lock).
    sessions: list[dict] = []
    for profile, db in iter_state_dbs():
        report["profiles"].append(profile)
        try:
            sessions.extend(_sessions_on(db, target))
        except sqlite3.Error as exc:
            _log.warning("hq-connector: metering: %s state.db unreadable: %s", profile, type(exc).__name__)
    report["sessions"] = len(sessions)

    with store._conn(write=True) as conn:
        devices = _devices(conn)
        existing = {r["session_id"]: r["org_id"] for r in conn.execute(
            "SELECT session_id, org_id FROM session_org")}
        buckets: dict[str, dict] = {}
        unattr = {"sessions": 0, "messages": 0, "input_tokens": 0, "output_tokens": 0,
                  "cache_read_tokens": 0, "cost_usd": 0.0}
        for s in sessions:
            org_id = existing.get(s["session_id"])
            if not org_id:
                hit = org_for_user_id(devices, s["user_id"])
                if hit is not None and attribute(conn, s["session_id"], org_id=hit["org_id"],
                                                 device_id=hit["device_id"], started_at=s["started_at"]):
                    org_id = hit["org_id"]
                    report["attributed_now"] += 1
            if not org_id:
                report["unattributed"] += 1
                for key in unattr:
                    if key != "sessions":
                        unattr[key] += s[key]
                unattr["sessions"] += 1
                continue
            b = buckets.setdefault(org_id, {"sessions": 0, "messages": 0, "input_tokens": 0,
                                            "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0})
            b["sessions"] += 1
            b["messages"] += s["messages"]
            b["input_tokens"] += s["input_tokens"]
            b["output_tokens"] += s["output_tokens"]
            b["cache_read_tokens"] += s["cache_read_tokens"]
            b["cost_usd"] += s["cost_usd"]
        conn.execute("DELETE FROM usage_daily WHERE day = ?", (target,))
        for org_id, b in buckets.items():
            conn.execute(
                "INSERT INTO usage_daily (org_id, day, sessions, messages, input_tokens, output_tokens,"
                " cache_read_tokens, cost_usd) VALUES (?,?,?,?,?,?,?,?)",
                (org_id, target, b["sessions"], b["messages"], b["input_tokens"], b["output_tokens"],
                 b["cache_read_tokens"], round(b["cost_usd"], 6)))
            report["orgs"][org_id] = b
        conn.execute(
            "INSERT INTO usage_unattributed (day, sessions, messages, input_tokens, output_tokens,"
            " cache_read_tokens, cost_usd, updated_at) VALUES (?,?,?,?,?,?,?,?)"
            " ON CONFLICT(day) DO UPDATE SET sessions = excluded.sessions, messages = excluded.messages,"
            " input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,"
            " cache_read_tokens = excluded.cache_read_tokens, cost_usd = excluded.cost_usd,"
            " updated_at = excluded.updated_at",
            (target, unattr["sessions"], unattr["messages"], unattr["input_tokens"], unattr["output_tokens"],
             unattr["cache_read_tokens"], round(unattr["cost_usd"], 6), int(time.time())))
        report["alerts"] = _refresh_after_rollup(conn, list(buckets), now=now)
    return report


def _refresh_after_rollup(conn: sqlite3.Connection, org_ids: Iterable[str], *, now: Optional[int] = None) -> list[dict]:
    """Sync ``tokens_used`` and fire the 80%/100% alerts for every budgeted org just rolled up."""
    now = int(time.time()) if now is None else now
    sent: list[dict] = []
    for org_id in org_ids:
        budget = get_budget(conn, org_id)
        if budget is None or budget["token_allowance"] <= 0:
            continue
        used = period_tokens(conn, org_id, budget["period"], now=now)
        conn.execute("UPDATE budgets SET tokens_used = ?, updated_at = ? WHERE org_id = ?",
                     (used, now, org_id))
        st = budget_state(conn, org_id, budget["period"], now=now)
        if st["state"] == STATE_STOPPED and st["hard_stop"]:
            # The org just crossed: an already-open staff socket must not outlive the wall.
            for r in conn.execute("SELECT id, role FROM devices WHERE visa_org = ?", (org_id,)).fetchall():
                if (r["role"] or "") != "owner":
                    _close_device_sockets(r["id"])
        for threshold in (budget["soft_pct"], 100):
            if st["pct"] < threshold:
                continue
            alert = _record_alert(conn, st, threshold, now=now)
            if alert is not None:
                sent.append(alert)
    return sent


def _record_alert(conn: sqlite3.Connection, st: dict, threshold: int, *, now: int) -> Optional[dict]:
    """Write the alert once per (org, period, threshold) and hand it to the push outbox."""
    key = period_key(st["period"], st["today"])
    detail = st["projection"]["text"] or ""
    cur = conn.execute(
        "INSERT OR IGNORE INTO usage_alerts (org_id, period_key, threshold, state, pct, detail, created_at)"
        " VALUES (?,?,?,?,?,?,?)",
        (st["org_id"], key, int(threshold), st["state"], st["pct"], detail, now))
    if cur.rowcount != 1:
        return None
    from .outbox import enqueue
    enqueue(conn, "usage_alert", dedupe_key=f"usage:{st['org_id']}:{key}:{threshold}",
            ref_id=f"{st['org_id']}:{key}:{threshold}", now=now)
    return {"org_id": st["org_id"], "threshold": threshold, "state": st["state"],
            "pct": st["pct"], "period_key": key, "detail": detail}


# ---- allowances and the wall ----------------------------------------------------------------

def get_budget(conn: sqlite3.Connection, org_id: str) -> Optional[dict]:
    row = conn.execute("SELECT * FROM budgets WHERE org_id = ?", (org_id,)).fetchone()
    if row is None:
        return None
    b = dict(row)
    b["period"] = b["period"] if b["period"] in PERIODS else DEFAULT_PERIOD
    b["soft_pct"] = int(b["soft_pct"] or DEFAULT_SOFT_PCT)
    return b


def set_budget(conn: sqlite3.Connection, org_id: str, *, period: str = DEFAULT_PERIOD,
               token_allowance: int = 0, soft_pct: int = DEFAULT_SOFT_PCT, hard_stop: bool = True,
               now: Optional[int] = None) -> dict:
    """Create or update a business's allowance. ``token_allowance`` 0 disables the wall for it."""
    if period not in PERIODS:
        raise ValueError(f"period must be one of {', '.join(PERIODS)}")
    soft_pct = max(1, min(100, int(soft_pct)))
    now = int(time.time()) if now is None else now
    conn.execute(
        "INSERT INTO budgets (org_id, period, token_allowance, tokens_used, soft_pct, hard_stop, updated_at)"
        " VALUES (?,?,?,?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET period = excluded.period,"
        " token_allowance = excluded.token_allowance, soft_pct = excluded.soft_pct,"
        " hard_stop = excluded.hard_stop, updated_at = excluded.updated_at",
        (org_id, period, max(0, int(token_allowance)), period_tokens(conn, org_id, period, now=now),
         soft_pct, 1 if hard_stop else 0, now))
    return get_budget(conn, org_id) or {}


def add_top_up(conn: sqlite3.Connection, org_id: str, tokens: int, *, note: str = "", created_by: str = "",
               now: Optional[int] = None) -> dict:
    """A manual refill: tokens added on top of the allowance for the current period.

    ``tokens_used`` is left alone — it is consumption, and a top-up does not un-consume anything.
    The ceiling goes up instead (``period_allowance``), which is what the wall reads.
    """
    now = int(time.time()) if now is None else now
    top_up_id = "tu_" + secrets.token_urlsafe(9)
    conn.execute("INSERT INTO top_ups (id, org_id, tokens, note, created_by, created_at) VALUES (?,?,?,?,?,?)",
                 (top_up_id, org_id, int(tokens), note[:200], created_by[:64], now))
    budget = get_budget(conn, org_id)
    if budget is not None:
        used = period_tokens(conn, org_id, budget["period"], now=now)
        conn.execute("UPDATE budgets SET tokens_used = ?, updated_at = ? WHERE org_id = ?",
                     (used, now, org_id))
    return {"id": top_up_id, "org_id": org_id, "tokens": int(tokens), "note": note, "created_at": now}


def period_tokens(conn: sqlite3.Connection, org_id: str, period: str, *, now: Optional[int] = None) -> int:
    """Tokens charged against the allowance this period.

    Fresh in/out tokens count in full. Cache reads are the bulk of real usage, so they count too —
    at a tenth, because charging them at face value would put a business at its wall a week early
    and the allowance is a cost-control number, not a punitive one.

    This is consumption, gross. A top-up does not rewind it; it raises the ceiling
    (:func:`period_allowance`), so the owner-facing "used" number only ever goes up.

    The current UTC day is counted **live** from ``state.db`` rather than read from
    ``usage_daily``: the nightly job rolls completed days only, so today's row is missing (or
    partial, if someone rolled it by hand) and a wall that trusted it would engage up to a day
    late. Today's rolled row, when present, is subtracted first so the two cannot double count.
    """
    first, last = period_bounds(period, utc_day(now))
    today = utc_day(now)
    row = conn.execute(
        "SELECT COALESCE(SUM(input_tokens), 0) AS i, COALESCE(SUM(output_tokens), 0) AS o,"
        " COALESCE(SUM(cache_read_tokens), 0) AS c FROM usage_daily"
        " WHERE org_id = ? AND day >= ? AND day <= ?", (org_id, first, last)).fetchone()
    i, o, c = int(row["i"] or 0), int(row["o"] or 0), int(row["c"] or 0)
    if first <= today <= last:
        rolled_today = conn.execute(
            "SELECT COALESCE(input_tokens, 0) AS i, COALESCE(output_tokens, 0) AS o,"
            " COALESCE(cache_read_tokens, 0) AS c FROM usage_daily WHERE org_id = ? AND day = ?",
            (org_id, today)).fetchone()
        ri, ro, rc = ((int(rolled_today["i"] or 0), int(rolled_today["o"] or 0),
                       int(rolled_today["c"] or 0)) if rolled_today is not None else (0, 0, 0))
        i, o, c = i - ri, o - ro, c - rc  # today is counted once, below
        li, lo, lc = _live_day_tokens(conn, org_id, today)
        # Both numbers measure the same day: the rolled row may be a partial roll, the live count
        # may miss a profile it cannot read. Taking the larger can neither double count nor lose
        # usage, and on equal data the live count wins by being at least as complete.
        return _weighted_tokens(i, o, c) + max(_weighted_tokens(ri, ro, rc),
                                               _weighted_tokens(li, lo, lc))
    return _weighted_tokens(i, o, c)


def _weighted_tokens(i: int, o: int, c: int) -> int:
    """The one charging rule shared by the rollup and the live day: in + out + cache/10."""
    return max(0, int(i) + int(o) + int(c) // 10)


def _live_day_tokens(conn: sqlite3.Connection, org_id: str, day: str) -> tuple[int, int, int]:
    """``(input, output, cache_read)`` for ``org_id``'s sessions that started on ``day``, read live
    from every profile's ``state.db``.

    Attribution is the rollup's own rule: the ``session_org`` row when it exists, else the device
    behind the session's login. A session nobody can attribute is left out of every business, as
    in the rollup.
    """
    devices = _devices(conn)
    known = {r["session_id"]: r["org_id"] for r in conn.execute("SELECT session_id, org_id FROM session_org")}
    i = o = c = 0
    for _profile, db in iter_state_dbs():
        try:
            sessions = _sessions_on(db, day)
        except sqlite3.Error as exc:
            _log.warning("hq-connector: metering: live day unreadable: %s", type(exc).__name__)
            continue
        for s in sessions:
            org = known.get(s["session_id"])
            if not org:
                hit = org_for_user_id(devices, s["user_id"])
                org = hit["org_id"] if hit is not None else ""
            if org != org_id:
                continue
            i += s["input_tokens"]
            o += s["output_tokens"]
            c += s["cache_read_tokens"]
    return i, o, c


def period_top_ups(conn: sqlite3.Connection, org_id: str, period: str, *, now: Optional[int] = None) -> int:
    """Tokens Muchiround added on top of the allowance during this period."""
    first, _ = period_bounds(period, utc_day(now))
    since = int(datetime.strptime(first, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())
    row = conn.execute(
        "SELECT COALESCE(SUM(tokens), 0) AS t FROM top_ups WHERE org_id = ? AND created_at >= ?",
        (org_id, since)).fetchone()
    return int(row["t"] or 0)


def period_allowance(conn: sqlite3.Connection, org_id: str, period: str, *,
                     now: Optional[int] = None) -> int:
    """The ceiling this period: the budget's ``token_allowance`` plus every top-up in it.

    Top-ups extend the ceiling instead of subtracting from consumption — otherwise the "used"
    number would fall when a business is topped up, and a business that barely uses its extra
    tokens would look better than a business that does.
    """
    budget = get_budget(conn, org_id)
    if budget is None:
        return 0
    return max(0, int(budget["token_allowance"] or 0) + period_top_ups(conn, org_id, period, now=now))


def period_actions(conn: sqlite3.Connection, org_id: str, period: str, *, now: Optional[int] = None) -> dict:
    """The owner-facing number (Kuda decision 2): messages the assistant answered, plus decisions
    the business's people made in the app."""
    first, last = period_bounds(period, utc_day(now))
    row = conn.execute(
        "SELECT COALESCE(SUM(messages), 0) AS m FROM usage_daily WHERE org_id = ? AND day >= ? AND day <= ?",
        (org_id, first, last)).fetchone()
    since = int(datetime.strptime(first, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())
    dec = conn.execute(
        "SELECT COUNT(*) AS n FROM decisions d JOIN devices dv ON dv.id = d.device_id"
        " WHERE dv.visa_org = ? AND d.decided_at >= ?", (org_id, since)).fetchone()
    messages, decisions = int(row["m"] or 0), int(dec["n"] or 0)
    return {"messages": messages, "decisions": decisions, "total": messages + decisions}


def _projection(used: int, allowance: int, period: str, today: str, now: int) -> dict:
    first, _ = period_bounds(period, today)
    start = datetime.strptime(first, "%Y-%m-%d").replace(tzinfo=timezone.utc)
    elapsed = max(1, int((datetime.fromtimestamp(now, timezone.utc) - start).total_seconds() // DAY_S) + 1)
    rate = used / elapsed
    remaining = max(0, allowance - used)
    if allowance <= 0 or rate <= 0:
        return {"per_day": 0, "days_left": None, "ends_on": None, "text": ""}
    days_left = remaining / rate
    ends = datetime.fromtimestamp(now, timezone.utc).date() + timedelta(days=int(days_left))
    if used >= allowance:
        text = "the allowance is used up"
    else:
        text = f"ends {ends.strftime('%A')} ({ends.isoformat()})"
    return {"per_day": round(rate), "days_left": round(days_left, 1), "ends_on": ends.isoformat(), "text": text}


def budget_state(conn: sqlite3.Connection, org_id: str, period: Optional[str] = None,
                 *, now: Optional[int] = None) -> dict:
    """Everything the console, the app and the wall need to say about one business."""
    now = int(time.time()) if now is None else now
    today = utc_day(now)
    budget = get_budget(conn, org_id)
    period = (period or (budget or {}).get("period") or DEFAULT_PERIOD)
    base_allowance = int((budget or {}).get("token_allowance") or 0)
    top_up_tokens = period_top_ups(conn, org_id, period, now=now) if base_allowance > 0 else 0
    allowance = base_allowance + top_up_tokens
    used = period_tokens(conn, org_id, period, now=now)
    actions = period_actions(conn, org_id, period, now=now)
    soft_pct = int((budget or {}).get("soft_pct") or DEFAULT_SOFT_PCT)
    hard_stop = bool(int((budget or {}).get("hard_stop", 1)))
    pct = int(round(used * 100 / allowance)) if allowance > 0 else 0
    projection = _projection(used, allowance, period, today, now)
    if allowance <= 0:
        state = STATE_OK
    elif used >= allowance:
        state = STATE_STOPPED if hard_stop else STATE_DEGRADED
    elif pct >= soft_pct:
        state = STATE_SOFT
    else:
        state = STATE_OK
    return {
        "org_id": org_id, "period": period, "today": today, "state": state, "pct": pct,
        "token_allowance": allowance, "token_allowance_base": base_allowance,
        "top_up_tokens": top_up_tokens, "tokens_used": used,
        "remaining": max(0, allowance - used),
        "soft_pct": soft_pct, "hard_stop": hard_stop, "actions": actions,
        "projection": projection, "message": state_message(state, pct, actions, used, allowance, projection),
    }


def state_message(state: str, pct: int, actions: dict, used: int, allowance: int,
                  projection: dict) -> str:
    if state == STATE_STOPPED:
        return STOP_MESSAGE.format(actions=actions["total"], used=used, allowance=allowance)
    if state == STATE_DEGRADED:
        return DEGRADE_MESSAGE.format(actions=actions["total"])
    if state == STATE_SOFT:
        return SOFT_MESSAGE.format(pct=pct, actions=actions["total"],
                                   ends=projection.get("text") or "runs out soon")
    return ""


def seat_state(business_state: str, role: str, hard_stop: bool = True) -> str:
    """The wall as one seat experiences it (Kuda decision 3): staff stop, owner degrades, a
    viewer never chats in the first place."""
    if business_state != STATE_STOPPED:
        return business_state
    if role == "owner":
        return STATE_DEGRADED
    return STATE_STOPPED if hard_stop else STATE_DEGRADED


class WallStopped(Exception):
    """A staff seat at the wall. ``message`` is safe to show the user as-is."""

    def __init__(self, message: str, *, org_id: str = "", detail: Optional[dict] = None):
        super().__init__(message)
        self.message = message
        self.org_id = org_id
        self.detail = detail or {}


@dataclass
class Wall:
    """Answers "which state is this business in" and enforces it.

    * ``request_model`` is the ``llm_request`` middleware body: it rewrites the model for a
      degraded owner seat and leaves everything else alone.
    * ``check_ticket`` runs before an hq device may be handed a ws ticket: a staff seat at the
      wall is refused here, with the explainable message.

    Both cache the state for ``cache_s`` seconds per org: the rollup can be a minute stale without
    letting a business blow through its ceiling.
    """

    store: Any
    degrade_model: str = DEFAULT_DEGRADE_MODEL
    cache_s: float = 60.0
    enabled: bool = True
    _cache: dict = None  # type: ignore[assignment]

    def __post_init__(self) -> None:
        if self._cache is None:
            self._cache = {}

    # ---- lookups ---------------------------------------------------------------------------

    def _cached(self, org_id: str, now: int) -> Optional[dict]:
        hit = self._cache.get(org_id)
        if hit is not None and now - hit[0] < self.cache_s:
            return hit[1]
        return None

    def state_for_org(self, org_id: str, *, now: Optional[int] = None) -> Optional[dict]:
        if not self.enabled or not org_id:
            return None
        now = int(time.time()) if now is None else now
        hit = self._cached(org_id, now)
        if hit is not None:
            return hit
        with self.store._conn() as conn:
            st = budget_state(conn, org_id, now=now)
        self._cache[org_id] = (now, st)
        return st

    def invalidate(self, org_id: str = "") -> None:
        if org_id:
            self._cache.pop(org_id, None)
        else:
            self._cache.clear()

    def state_for_session(self, session_id: str, *, now: Optional[int] = None) -> Optional[dict]:
        """The business a session belongs to, attributed on first sight from its device."""
        if not self.enabled or not session_id:
            return None
        with self.store._conn() as conn:
            row = session_org(conn, session_id)
            org_id = row["org_id"] if row else ""
            device_id = row["device_id"] if row else ""
        if not org_id:
            org_id = attribute_now(self.store, session_id)  # its own transaction
            if not org_id:
                return None
            with self.store._conn() as conn:
                device_id = (session_org(conn, session_id) or {}).get("device_id", "")
        with self.store._conn() as conn:
            role = (_devices(conn).get(device_id or "") or {}).get("role", "")
        st = self.state_for_org(org_id, now=now)
        if st is None:
            return None
        out = dict(st)
        out["role"] = role
        out["device_id"] = device_id
        return out

    # ---- enforcement ------------------------------------------------------------------------

    def request_model(self, request: dict, *, session_id: str = "", model: str = "", **_: Any) -> Optional[dict]:
        """The ``llm_request`` middleware. Returns a replacement request or None (untouched).

        The ws-ticket gate only runs when a ticket is minted, so an open socket would otherwise
        keep working past the wall. For a stopped seat this closes the device's socket and caps
        the in-flight request at the cheaper model: the middleware contract can rewrite a
        request but cannot refuse one (an exception is swallowed and the request is sent
        unmodified), so a hard stop must not become a full-price call. Owner seats over the
        allowance are degraded, never closed (Kuda decision 3).
        """
        st = self.state_for_session(session_id)
        if st is None:
            return None
        state = seat_state(st["state"], st.get("role", ""), st["hard_stop"])
        if state == STATE_STOPPED:
            _close_device_sockets(st.get("device_id", ""))
        elif state != STATE_DEGRADED:
            return None
        if not self.degrade_model or request.get("model") == self.degrade_model:
            return None
        new_request = dict(request)
        new_request["model"] = self.degrade_model
        _log.info("hq-connector: metering: %s over allowance, session %s on %s", st["org_id"],
                  (session_id or "")[:12], self.degrade_model)
        return {"request": new_request, "source": "hq-metering", "reason": "allowance_degraded"}

    def check_ticket(self, device_id: str, role: str = "") -> None:
        """Refuse a ws ticket for a staff seat at the wall; raise :class:`WallStopped`."""
        if not self.enabled or not device_id:
            return
        with self.store._conn() as conn:
            row = conn.execute("SELECT visa_org, role FROM devices WHERE id = ?", (device_id,)).fetchone()
        if row is None or not row["visa_org"]:
            return
        seat_role = role or (row["role"] or "")
        st = self.state_for_org(row["visa_org"])
        if st is None:
            return
        if seat_state(st["state"], seat_role, st["hard_stop"]) == STATE_STOPPED:
            from .audit import audit
            audit("usage_wall_stop", device_id=device_id, org_id=row["visa_org"], outcome="402")
            raise WallStopped(st["message"], org_id=row["visa_org"], detail=st)


def wall_from_settings(store) -> Wall:
    """Build the wall from ``hq.usage`` in the root config (all fields optional)."""
    from .config import root_config, _section
    cfg = _section(_section(root_config(), "hq"), "usage")
    enabled = cfg.get("enabled", True)
    degrade = str(cfg.get("degrade_model") or DEFAULT_DEGRADE_MODEL).strip()
    return Wall(store, degrade_model=degrade, enabled=bool(enabled) if not isinstance(enabled, str)
                else enabled.strip().lower() not in ("0", "false", "no", "off"))


def _close_device_sockets(device_id: str) -> int:
    """Close a device's live chat sockets when this process is the gateway holding them.

    A staff seat that crosses the wall must stop now, not at its next ticket mint: the ticket gate
    already refuses *new* sockets, this closes the open one. Never raises (metering must not break
    a turn), and returns 0 outside the dashboard process.
    """
    if not device_id:
        return 0
    try:
        from .sockets import close_device_sockets
        closed = close_device_sockets(device_id)
    except Exception as exc:
        _log.warning("hq-connector: metering: could not close sockets for a stopped seat: %s",
                     type(exc).__name__)
        return 0
    if closed:
        _log.info("hq-connector: metering: closed %d socket(s) for a stopped seat", closed)
    return closed


# ---- the nightly job -------------------------------------------------------------------------

ROLLUP_INTERVAL_S = 900.0
BACKFILL_DAYS = 7


def _marker(day: str) -> str:
    return f"usage.rollup.{day}"


def rolled(store, day: str) -> bool:
    """Whether this completed day has already been rolled up by the nightly job."""
    return store.get_meta(_marker(day)) not in (None, "")


def nightly(store, *, now: Optional[int] = None, backfill_days: int = BACKFILL_DAYS) -> list[dict]:
    """Roll up every completed UTC day not yet rolled (default: look back a week).

    The day is marked in ``meta`` only after the rollup commits, so a crash mid-run means the next
    tick redoes that day. Because :func:`rollup` deletes and rewrites the day inside one
    transaction, doing it twice cannot double count — the marker is an optimisation, not the
    guarantee.
    """
    today = utc_day(now)
    out: list[dict] = []
    for i in range(max(1, backfill_days), 0, -1):
        day = (date.fromisoformat(today) - timedelta(days=i)).isoformat()
        if rolled(store, day):
            continue
        rep = rollup(store, day, now=now)
        store.set_meta(_marker(day), str(int(time.time() if now is None else now)))
        out.append(rep)
    return out


class NightlyRollup:
    """P2: the nightly rollup, run by the dashboard process.

    A catalogued Hermes cron job would be a second thing to install and keep alive; the dashboard
    is already the one long-lived process with ``hq.db`` open, and a missed night is repaired by
    the next tick because the marker is per day (``nightly``). Same shape as ``MediaPurger``.
    """

    def __init__(self, store, interval_s: float = ROLLUP_INTERVAL_S, backfill_days: int = BACKFILL_DAYS):
        self.store, self.interval_s, self.backfill_days = store, interval_s, backfill_days
        self._thread: Optional[threading.Thread] = None
        self._stop = threading.Event()
        self._lock = threading.Lock()

    def ensure_started(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self._run, name="hq-usage-rollup", daemon=True)
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def tick(self) -> list[dict]:
        reports = nightly(self.store, backfill_days=self.backfill_days)
        for rep in reports:
            _log.info("hq-connector: metering: rolled up %s — %s sessions, %s businesses, %s unattributed,"
                      " %s alerts", rep["day"], rep["sessions"], len(rep["orgs"]), rep["unattributed"],
                      len(rep["alerts"]))
        return reports

    def _run(self) -> None:
        while not self._stop.wait(self.interval_s):
            try:
                self.tick()
            except Exception as exc:  # keep the timer alive
                _log.warning("hq-connector: metering: nightly rollup failed: %s", type(exc).__name__)


# ---- reporting ------------------------------------------------------------------------------
def report(store, *, days: int = 7, now: Optional[int] = None) -> dict:
    """The "Businesses" numbers: per org, tokens/cost/sessions/actions over the window."""
    now = int(time.time()) if now is None else now
    today = utc_day(now)
    first = (date.fromisoformat(today) - timedelta(days=max(1, days) - 1)).isoformat()
    with store._conn() as conn:
        rows = conn.execute(
            "SELECT org_id, COUNT(*) AS days, SUM(sessions) AS sessions, SUM(messages) AS messages,"
            " SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,"
            " SUM(cache_read_tokens) AS cache_read_tokens, SUM(cost_usd) AS cost_usd"
            " FROM usage_daily WHERE day >= ? AND day <= ? GROUP BY org_id ORDER BY cost_usd DESC",
            (first, today)).fetchall()
        orgs = []
        for r in rows:
            st = budget_state(conn, r["org_id"], now=now)
            orgs.append({"org_id": r["org_id"], "days": r["days"], "sessions": r["sessions"],
                         "messages": r["messages"], "input_tokens": r["input_tokens"],
                         "output_tokens": r["output_tokens"], "cache_read_tokens": r["cache_read_tokens"],
                         "cost_usd": round(float(r["cost_usd"] or 0), 4), "state": st["state"],
                         "pct": st["pct"], "actions": st["actions"], "projection": st["projection"],
                         "message": st["message"]})
        gap = conn.execute(
            "SELECT COALESCE(SUM(sessions), 0) AS sessions, COALESCE(SUM(messages), 0) AS messages,"
            " COALESCE(SUM(cost_usd), 0) AS cost_usd FROM usage_unattributed"
            " WHERE day >= ? AND day <= ?", (first, today)).fetchone()
        alerts = [dict(r) for r in conn.execute(
            "SELECT org_id, period_key, threshold, state, pct, detail, created_at FROM usage_alerts"
            " ORDER BY created_at DESC LIMIT 20")]
    return {"from": first, "to": today, "orgs": orgs,
            "unattributed": {"sessions": int(gap["sessions"] or 0), "messages": int(gap["messages"] or 0),
                             "cost_usd": round(float(gap["cost_usd"] or 0), 4)},
            "recent_alerts": alerts}
