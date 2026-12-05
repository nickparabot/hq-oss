"""``hermes hq metrics`` (A8 / PRD section 14, M-1 to M-11): the dogfood numbers this backend can
measure, read-only. Phone-side numbers (M-6 crash-free sessions, M-7 push latency at the phone,
M-8 reconnect, M-9 "Slow down" interstitials) are on the phone: More > Diagnostics > Dogfood
metrics. M-4, M-5, M-10 and M-11 are human-reported and listed as such, never invented.

    hermes hq metrics [--days 7] [--json]

Sources (all read-only): every live Kanban board's ``tasks`` / ``task_events`` / ``task_comments``
(``mode=ro``, like board.py), and the connector's own decision log and push outbox. No content is
printed: ids and counts only.
"""
from __future__ import annotations

import json
import sqlite3
import statistics
import time
from typing import Optional, TextIO

from . import board as _board

DAY = 86400
STALE_S = 7 * DAY  # M-1: open needs_input older than 7 days
HQ_COMMENT_PREFIX = "Decision via HQ ("

TARGETS = {
    "M-1": "<=5 open needs_input cards older than 7 days by the end of week 4",
    "M-2": "<=2 h median, >=90% answered within 24 h",
    "M-3": ">=70% of decisions made in HQ by week 4",
    "M-4": "0 (stops dogfood)",
    "M-5": "0 (stops dogfood)",
    "M-6": ">=99.5% crash-free sessions",
    "M-7": "p95 <=30 s (AC-45)",
    "M-8": "p50 <=3 s (AC-58)",
    "M-9": "tracked; >2/week triggers an allow-list review (B.6)",
    "M-10": "\"I would be upset to lose HQ\" >=4/5 by week 4",
    "M-11": "<= $25 one-off, <= $30/mo (FN-2)",
}


def setup(sub) -> None:
    m = sub.add_parser("metrics", help="Dogfood metrics this backend can measure (M-1 to M-3, M-7 hand-off)")
    m.add_argument("--days", type=int, default=7, help="Window for M-2, M-3 and M-7 (default 7)")
    m.add_argument("--json", action="store_true")


def _payload(raw: Optional[str]) -> dict:
    try:
        v = json.loads(raw or "null")
    except ValueError:
        return {}
    return v if isinstance(v, dict) else {}


def _pct(values: list[float], q: float) -> Optional[float]:
    if not values:
        return None
    s = sorted(values)
    idx = min(len(s) - 1, max(0, int(round(q * (len(s) - 1)))))
    return s[idx]


def board_metrics(conn: sqlite3.Connection, *, now: int, since: int) -> dict:
    """M-1, M-2 and the needs_input half of M-3 for one board (read-only connection)."""
    stale = conn.execute(
        "SELECT t.id, (SELECT MAX(e.created_at) FROM task_events e WHERE e.task_id = t.id AND e.kind = 'blocked')"
        " AS blocked_at, t.created_at FROM tasks t WHERE t.status = 'blocked' AND t.block_kind = 'needs_input'"
    ).fetchall()
    open_ages = [now - int(r[1] or r[2]) for r in stale]
    events = conn.execute(
        "SELECT task_id, kind, payload, created_at FROM task_events WHERE kind IN ('blocked', 'unblocked')"
        " ORDER BY task_id, id").fetchall()
    answered: list[dict] = []
    open_block: dict[str, int] = {}
    for task_id, kind, payload, at in events:
        if kind == "blocked":
            if _payload(payload).get("kind") == "needs_input":
                open_block[task_id] = int(at)
            else:
                open_block.pop(task_id, None)
        elif task_id in open_block:
            blocked_at = open_block.pop(task_id)
            if int(at) >= since:
                answered.append({"task_id": task_id, "blocked_at": blocked_at, "answered_at": int(at)})
    for a in answered:
        row = conn.execute(
            "SELECT COUNT(*) FROM task_comments WHERE task_id = ? AND created_at BETWEEN ? AND ? AND body LIKE ?",
            (a["task_id"], a["blocked_at"], a["answered_at"], HQ_COMMENT_PREFIX + "%")).fetchone()
        a["via_hq"] = bool(row and row[0])
    return {"open_needs_input": len(open_ages), "open_over_7d": sum(1 for s in open_ages if s > STALE_S),
            "open_ages_s": open_ages, "answered": answered}


def compute(store, *, now: Optional[int] = None, days: int = 7, boards: Optional[list[str]] = None) -> dict:
    now = int(now if now is not None else time.time())
    since = now - max(1, int(days)) * DAY
    open_ages: list[int] = []
    over7 = 0
    answered: list[dict] = []
    read_boards: list[str] = []
    for slug in boards if boards is not None else _board.board_slugs():
        try:
            with _board._ro(slug) as conn:
                if conn is None:
                    continue
                m = board_metrics(conn, now=now, since=since)
        except sqlite3.Error:
            continue
        read_boards.append(slug)
        open_ages += m["open_ages_s"]
        over7 += m["open_over_7d"]
        answered += m["answered"]
    waits = [a["answered_at"] - a["blocked_at"] for a in answered]
    via_hq = sum(1 for a in answered if a["via_hq"])

    with store._conn() as conn:
        dec = conn.execute("SELECT item_kind, COUNT(*) FROM decisions WHERE decided_at >= ? GROUP BY item_kind",
                           (since,)).fetchall()
        lat = [int(r[0]) for r in conn.execute(
            "SELECT sent_at - created_at FROM push_events WHERE sent_at IS NOT NULL AND created_at >= ?",
            (since,)).fetchall()]
    hq_by_kind = {k: int(n) for k, n in dec}
    median_wait = statistics.median(waits) if waits else None
    return {
        "window_days": max(1, int(days)), "generated_at": now, "boards": read_boards,
        "M-1": {"open_needs_input": len(open_ages), "open_over_7d": over7,
                "median_open_age_h": round(statistics.median(open_ages) / 3600, 2) if open_ages else None},
        "M-2": {"answered": len(waits),
                "median_h": round(median_wait / 3600, 2) if median_wait is not None else None,
                "within_24h_pct": round(100 * sum(1 for w in waits if w <= DAY) / len(waits), 1) if waits else None},
        "M-3": {"needs_input_answered": len(answered), "needs_input_via_hq": via_hq,
                "needs_input_share_pct": round(100 * via_hq / len(answered), 1) if answered else None,
                "hq_decision_records": hq_by_kind,
                "note": "approvals and clarify answered outside HQ leave no backend record; count them from the phone"},
        "M-4": {"source": "human-reported (stops dogfood)"},
        "M-5": {"source": "human-reported (stops dogfood)"},
        "M-6": {"source": "phone: More > Diagnostics > Dogfood metrics"},
        "M-7": {"source": "phone for end-to-end; here the backend-to-relay hand-off only",
                "handoff_events": len(lat), "handoff_p95_s": _pct([float(x) for x in lat], 0.95)},
        "M-8": {"source": "phone: More > Diagnostics > Dogfood metrics"},
        "M-9": {"source": "phone: More > Diagnostics > Dogfood metrics"},
        "M-10": {"source": "weekly check with Kuda (5 questions)"},
        "M-11": {"source": "Finance (envelope a)"},
        "targets": TARGETS,
    }


def handle(args, out: TextIO, store) -> int:
    m = compute(store, days=args.days)
    if args.json:
        print(json.dumps(m, indent=2), file=out)
        return 0
    print(f"HQ dogfood metrics, last {m['window_days']} days (boards: {', '.join(m['boards']) or 'none'})", file=out)
    m1, m2, m3, m7 = m["M-1"], m["M-2"], m["M-3"], m["M-7"]
    print(f"  M-1  needs_input open {m1['open_needs_input']}, older than 7 d: {m1['open_over_7d']}"
          f"   target {TARGETS['M-1']}", file=out)
    print(f"  M-2  answered {m2['answered']}, median {m2['median_h'] if m2['median_h'] is not None else '-'} h,"
          f" within 24 h {m2['within_24h_pct'] if m2['within_24h_pct'] is not None else '-'}%"
          f"   target {TARGETS['M-2']}", file=out)
    print(f"  M-3  needs_input via HQ {m3['needs_input_via_hq']}/{m3['needs_input_answered']}"
          f" ({m3['needs_input_share_pct'] if m3['needs_input_share_pct'] is not None else '-'}%),"
          f" HQ records {sum(m3['hq_decision_records'].values())}   target {TARGETS['M-3']}", file=out)
    print(f"  M-7  backend->relay hand-off p95 {m7['handoff_p95_s'] if m7['handoff_p95_s'] is not None else '-'} s"
          f" over {m7['handoff_events']} pushes (end-to-end is on the phone)", file=out)
    for k in ("M-4", "M-5", "M-6", "M-8", "M-9", "M-10", "M-11"):
        print(f"  {k:<4} {m[k]['source']}   target {TARGETS[k]}", file=out)
    return 0
