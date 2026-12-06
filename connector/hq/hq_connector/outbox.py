"""Push outbox (PRD S7, feasibility section 4): content-free events written by hooks in any
process, delivered by the one sender in the dashboard process (``sender.py``).

An event row is ids and coordinates only (``schema.py``). The push itself is ``{v, b, e, p}``
(``docs/protocol/push-relay.md`` section 5); the phone then fetches ``/events/<e>``.

Kinds, channels (PRD 8.2) and the priority bit:

=================  ======================  ===  ==========================================
kind               channel                 p    source
=================  ======================  ===  ==========================================
approval           hq.decisions.urgent     1    on_human_input_request(kind=approval)
sudo               hq.decisions.urgent     1    on_human_input_request(kind=sudo)
clarify            hq.decisions            0    on_human_input_request(kind=clarify)
needs_input        hq.decisions            0    kanban_task_blocked + task row block_kind
device_paired      hq.security             1    device became active (redeem or confirm)
device_revoked     hq.security             1    device revoked (any surface)
test               hq.alerts               0    ``hermes hq push test``
merge_ask          hq.decisions.urgent     1    ``hermes hq ask merge`` / Kanban review card (asks.py)
deploy_ask         hq.decisions.urgent     1    ``hermes hq ask deploy`` (asks.py)
brief              hq.briefs               0    ``hermes hq brief publish`` / ``hq_brief_publish`` (briefs.py)
question           hq.decisions.urgent     1    ``kanban_ask`` + ``kanban_schedule`` (questions.py)
usage_alert        hq.alerts               0    allowance crossed 80%/100% (metering.py)
offer              hq.decisions            0    ``hermes hq offer raise`` / ``kanban_offer`` (offers.py)
=================  ======================  ===  ==========================================
"""
from __future__ import annotations

import math
import secrets
import sqlite3
import time
from dataclasses import dataclass
from typing import Optional

EVENT_TTL_S = 24 * 3600  # an undelivered event older than this is dropped (FCM ttl is 24 h too)
EVENT_RETENTION_S = 7 * 24 * 3600  # rows kept for /events and the AC-45 latency window
REQUEST_STALE_S = 2 * 3600  # PRESENTATION threshold only: how old a still-unresolved wait must be
# before its row is muted ("waiting 6h"). It never filters existence — membership follows the
# record (AC-RM10), so this constant must not reappear in a WHERE clause.

CHANNEL_URGENT = "hq.decisions.urgent"
CHANNEL_DECISIONS = "hq.decisions"
CHANNEL_ALERTS = "hq.alerts"
CHANNEL_TURNS = "hq.turns"
CHANNEL_BRIEFS = "hq.briefs"
CHANNEL_BOARD = "hq.board"
CHANNEL_SECURITY = "hq.security"

# PRD 8.2 table: channel -> default on. hq.security can't be turned off (AC-40).
CHANNELS: dict[str, bool] = {
    CHANNEL_URGENT: True, CHANNEL_DECISIONS: True, CHANNEL_ALERTS: True, CHANNEL_TURNS: True,
    CHANNEL_BRIEFS: True, CHANNEL_BOARD: False, CHANNEL_SECURITY: True,
}
MANDATORY_CHANNELS = frozenset({CHANNEL_SECURITY})


@dataclass(frozen=True)
class Kind:
    name: str
    channel: str
    priority: int
    tier: str  # T1 / T0 for decisions, "" otherwise
    ref_type: str


KINDS: dict[str, Kind] = {k.name: k for k in (
    Kind("approval", CHANNEL_URGENT, 1, "T1", "request"),
    Kind("sudo", CHANNEL_URGENT, 1, "T1", "request"),
    Kind("clarify", CHANNEL_DECISIONS, 0, "T0", "request"),
    Kind("needs_input", CHANNEL_DECISIONS, 0, "T0", "task"),
    Kind("device_paired", CHANNEL_SECURITY, 1, "", "device"),
    Kind("device_revoked", CHANNEL_SECURITY, 1, "", "device"),
    Kind("test", CHANNEL_ALERTS, 0, "", "none"),
    # C3: merge/deploy asks (asks.py). ref_id is the ask id; resolved when answered or withdrawn.
    Kind("merge_ask", CHANNEL_URGENT, 1, "T1", "request"),
    Kind("deploy_ask", CHANNEL_URGENT, 1, "T1", "request"),
    # A8: a published brief (briefs.py). ref_id is the brief id; never resolved (state "info").
    Kind("brief", CHANNEL_BRIEFS, 0, "", "none"),
    # 1a: a blocking question was parked (questions_guard.on_post_tool_call). ref_id is the
    # question id; urgent because the card is stopped until it is answered, resolved on answer.
    Kind("question", CHANNEL_URGENT, 1, "T1", "request"),
    # P2 metering: a business crossed 80% or 100% of its allowance (metering._record_alert).
    # ref_id is "<org>:<period>:<threshold>"; never resolved, the ops channel just reads it.
    Kind("usage_alert", CHANNEL_ALERTS, 0, "", "none"),
    # C-6: a room event that waits on the operator. `ref_type="room"` is what tells the phone
    # WHICH row badges (a room event carrying a "request" ref would badge a chat row), and the
    # room changes where the badge lands, not what it means: same classes as their one-to-one
    # counterparts. Declared here, enqueued by the room legs; the queue count and routes_push
    # carry them in the same change set, because a badge that moves while the count does not is
    # one screen giving two answers (AC-RM10).
    Kind("room_approval", CHANNEL_URGENT, 1, "T1", "room"),
    Kind("room_clarify", CHANNEL_DECISIONS, 0, "T0", "room"),
    # Offer cards (offers.py): an agent saying "nothing is waiting, but here is work I could do".
    # Content-free push on the ordinary decisions channel, p=0, and never in the T1 count or the
    # launcher badge (spec O-1, O-12). ref_id is the offer id; resolved when the last open one closes.
    Kind("offer", CHANNEL_DECISIONS, 0, "O", "none"),
)}
ROOM_KINDS = frozenset({"room_approval", "room_clarify"})
#: How long a room row may stay unresolved before it is a missed close rather than a live wait. A
#: hosted room turn is minutes; anything past this has no close recorded.
ROOM_CLOSE_GRACE_S = 2 * 3600
HUMAN_INPUT_KINDS = frozenset({"approval", "sudo", "clarify"})
ASK_KINDS = frozenset({"merge_ask", "deploy_ask"})
DECISION_KINDS = frozenset({"approval", "sudo", "clarify", "needs_input",
                            "question"}) | ASK_KINDS


#: The LISTED population: every kind the queue shows and counts. One set, one clause — the list, the
#: count, the badge and every invariant over "the listed set" read THIS, so a future kind is added in
#: one place instead of a scope that was written before the set grew. That class has bitten three
#: times (the inline `HUMAN_INPUT_KINDS` tuple that dropped the questions, the `ref_type='request'`
#: scope on the mirror invariant, and room kinds being woken on the phone while missing the count),
#: and each time the fix is the same: one derivation, and an assertion that reads it.
LISTED_KINDS = frozenset(HUMAN_INPUT_KINDS | ROOM_KINDS)
#: The ref_types a listed row can carry: a request wait, or a hosted-room wait.
LISTED_REF_TYPES = ("request", "room")


def listed_sql() -> tuple[str, tuple]:
    """``(where, params)`` for the listed population: unresolved, listed ref_type, listed kind.

    Returns the clause rather than running it so the list and the count cannot drift apart — one
    calls ``SELECT *`` with it, the other ``SELECT COUNT(*)``.
    """
    kinds = sorted(LISTED_KINDS)
    marks = ", ".join("?" * len(kinds))
    refs = ", ".join("?" * len(LISTED_REF_TYPES))
    return (f"resolved_at IS NULL AND ref_type IN ({refs}) AND kind IN ({marks})",
            (*LISTED_REF_TYPES, *kinds))


def new_event_id() -> str:
    """16 random bytes, base64url (22 chars): opaque, encodes nothing (push-relay.md section 2)."""
    return secrets.token_urlsafe(16)


@dataclass(frozen=True)
class Event:
    id: str
    dedupe_key: str        # the writer's identity for this event: `q:{question_id}` for mirrors
    kind: str
    channel: str
    priority: int
    profile: str
    ref_type: str
    ref_id: str
    session_id: str
    board: str
    created_at: int
    resolved_at: Optional[int]
    resolution: str
    state: str
    attempts: int
    next_attempt_at: int
    sent_at: Optional[int]
    delivered_priority: Optional[int]
    silenced: bool
    rolled_up: int
    sent_count: int
    failed_count: int
    last_error: str

    @classmethod
    def from_row(cls, row: sqlite3.Row) -> "Event":
        return cls(
            id=row["id"], dedupe_key=row["dedupe_key"], kind=row["kind"],
            channel=row["channel"], priority=row["priority"],
            profile=row["profile"], ref_type=row["ref_type"], ref_id=row["ref_id"],
            session_id=row["session_id"], board=row["board"], created_at=row["created_at"],
            resolved_at=row["resolved_at"], resolution=row["resolution"], state=row["state"],
            attempts=row["attempts"], next_attempt_at=row["next_attempt_at"], sent_at=row["sent_at"],
            delivered_priority=row["delivered_priority"], silenced=bool(row["silenced"]),
            rolled_up=row["rolled_up"], sent_count=row["sent_count"], failed_count=row["failed_count"],
            last_error=row["last_error"])


def enqueue(conn: sqlite3.Connection, kind: str, *, dedupe_key: str, profile: str = "", ref_id: str = "",
            session_id: str = "", board: str = "", now: Optional[int] = None) -> Optional[str]:
    """Insert one pending event inside the caller's transaction. Returns its id, or None when
    ``dedupe_key`` was already used (the same hook firing twice, or two call sites)."""
    spec = KINDS[kind]
    now = int(time.time()) if now is None else now
    event_id = new_event_id()
    cur = conn.execute(
        "INSERT OR IGNORE INTO push_events (id, kind, channel, priority, profile, ref_type, ref_id,"
        " session_id, board, dedupe_key, created_at, state, next_attempt_at)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?, 'pending', ?)",
        (event_id, kind, spec.channel, spec.priority, profile[:64], spec.ref_type, ref_id[:128],
         session_id[:128], board[:64], dedupe_key[:256], now, now))
    return event_id if cur.rowcount == 1 else None


def link_room(conn: sqlite3.Connection, request_id: str, room_id: str, *, now: Optional[int] = None) -> None:
    """Upsert one wait->room link inside the caller's transaction."""
    now = int(time.time()) if now is None else now
    conn.execute(
        "INSERT INTO wait_rooms (request_id, room_id, linked_at) VALUES (?,?,?)"
        " ON CONFLICT(request_id) DO UPDATE SET room_id = excluded.room_id, linked_at = excluded.linked_at",
        (str(request_id)[:128], str(room_id)[:128], now))


def rooms_for(conn: sqlite3.Connection, request_ids: list[str]) -> dict[str, str]:
    """``{request_id: room_id}`` for the waits asked about, in one query.

    Batched by construction: the queue is permanently long, so a per-row lookup would put the N+1
    the board read already had fixed back on the same screen.
    """
    ids = [str(r) for r in request_ids if r]
    if not ids:
        return {}
    placeholders = ",".join("?" * len(ids))
    rows = conn.execute(
        f"SELECT request_id, room_id FROM wait_rooms WHERE request_id IN ({placeholders})", ids)
    return {row["request_id"]: row["room_id"] for row in rows}


#: The room form of a plain kind: what a wait renders as when the link says it lives in a room. The
#: client's label comes from this, never from which hook inserted the row, so the two writers render
#: identically for the same wait (only ``approval`` and ``clarify`` have declared room kinds).
ROOM_KIND = {"approval": "room_approval", "clarify": "room_clarify"}


def room_kind(kind: str) -> str:
    """The room form of ``kind``, or ``kind`` unchanged when it has none."""
    return ROOM_KIND.get(str(kind), str(kind))


def _end_room_links(conn: sqlite3.Connection, request_ids: list[str]) -> None:
    """Retire the links of waits that have just ended, stamping the room on the durable record.

    Called from the resolution writes — never from a sweep — because resolution is exactly the event
    that ends a link's question: the column of `wait_rooms` is then bounded by construction, and a
    link can only ever go when the row that needed it leaves the list (the listing predicate is that
    row's own `resolved_at`, so no render can be reclassified by this). The room id is written to the
    audit line first, so a crash between the two leaves a duplicate stamp (noise) rather than a lost
    fact, and ``DELETE`` cannot un-answer "which room was this approval in".
    """
    ids = [str(r) for r in request_ids if r]
    if not ids:
        return
    placeholders = ",".join("?" * len(ids))
    links = conn.execute(
        f"SELECT request_id, room_id FROM wait_rooms WHERE request_id IN ({placeholders})", ids).fetchall()
    if not links:
        return
    from . import audit as _audit  # local: keeps outbox importable without the audit module's deps
    for link in links:
        _audit.audit("room_link_ended", request_id=link["request_id"], room_id=link["room_id"])
    conn.execute(f"DELETE FROM wait_rooms WHERE request_id IN ({placeholders})", ids)


class Outbox:
    """Outbox operations on the connector store (``store.Store``)."""

    def __init__(self, store):
        self.store = store

    # ---- writers (hooks, any process) ------------------------------------------------------

    def add(self, kind: str, *, dedupe_key: str, now: Optional[int] = None, **coords) -> Optional[str]:
        with self.store._conn(write=True) as conn:
            return enqueue(conn, kind, dedupe_key=dedupe_key, now=now, **coords)

    # ---- the wait -> room link (C-6) ---------------------------------------------------------

    def link_room(self, request_id: str, room_id: str, *, now: Optional[int] = None) -> None:
        """Record that this wait lives in a room. Idempotent by primary key.

        A **fact**, not a claim: its liveness is the row's own ``resolved_at`` predicate at read
        time, so nothing here has to be reaped on time for a render to be right. The observer (the
        only writer) knows the room; the row is written by whichever of the two hooks wins, and both
        key on ``hi:{request_id}``.
        """
        if not request_id or not room_id:
            return
        now = int(time.time()) if now is None else now
        with self.store._conn(write=True) as conn:
            link_room(conn, request_id, room_id, now=now)

    def rooms_for(self, request_ids: list[str]) -> dict[str, str]:
        """One batched read of the links for a set of waits: never one query per row."""
        with self.store._conn() as conn:
            return rooms_for(conn, request_ids)

    def resolve_by_dedupe(self, dedupe_key: str, resolution: str, *, now: Optional[int] = None) -> bool:
        """The human answered (anywhere) or the wait ended. A still-pending push is cancelled:
        there is nothing left to wake the phone for.

        C-6: this is also where the wait's room link ends. Resolution is the event that ends the
        link's question, so it is the event that deletes it — ``wait_rooms`` is bounded by
        construction rather than by a timer, and a link can only ever die with the row that made it
        worth reading. The room fact it carried is stamped on the audit line as the link goes:
        bounded life on the link, permanence on the record.
        """
        now = int(time.time()) if now is None else now
        with self.store._conn(write=True) as conn:
            cur = conn.execute(
                "UPDATE push_events SET resolved_at = ?, resolution = ?,"
                " state = CASE WHEN state = 'pending' THEN 'cancelled' ELSE state END"
                " WHERE dedupe_key = ? AND resolved_at IS NULL", (now, resolution[:32], dedupe_key))
            if cur.rowcount == 1:
                rows = conn.execute(
                    "SELECT ref_id FROM push_events WHERE dedupe_key = ? AND ref_type = 'request'",
                    (dedupe_key,)).fetchall()
                _end_room_links(conn, [r["ref_id"] for r in rows if r["ref_id"]])
            return cur.rowcount == 1

    def resolve_prefix(self, prefix: str, resolution: str, *, now: Optional[int] = None) -> int:
        """Resolve pending events by a ``dedupe_key`` prefix (an offer group closed, say)."""
        now = int(time.time()) if now is None else now
        with self.store._conn(write=True) as conn:
            cur = conn.execute(
                "UPDATE push_events SET resolved_at = ?, resolution = ?,"
                " state = CASE WHEN state = 'pending' THEN 'cancelled' ELSE state END"
                " WHERE dedupe_key LIKE ? AND resolved_at IS NULL",
                (now, resolution[:32], f"{prefix}%"))
            return cur.rowcount

    def resolve_ref(self, ref_type: str, ref_id: str, resolution: str, *, now: Optional[int] = None) -> int:
        now = int(time.time()) if now is None else now
        with self.store._conn(write=True) as conn:
            cur = conn.execute(
                "UPDATE push_events SET resolved_at = ?, resolution = ?,"
                " state = CASE WHEN state = 'pending' THEN 'cancelled' ELSE state END"
                " WHERE ref_type = ? AND ref_id = ? AND resolved_at IS NULL",
                (now, resolution[:32], ref_type, ref_id))
            if cur.rowcount and str(ref_type) == "request":
                # C-6: same rule as the dedupe path — an ended request wait takes its room link with
                # it (a `room` row carries its room in `ref_id`, so it never had one).
                _end_room_links(conn, [str(ref_id)])
            return cur.rowcount

    # ---- readers --------------------------------------------------------------------------

    def get(self, event_id: str) -> Optional[Event]:
        with self.store._conn() as conn:
            row = conn.execute("SELECT * FROM push_events WHERE id = ?", (event_id,)).fetchone()
        return Event.from_row(row) if row else None

    def open_requests(self, *, now: Optional[int] = None) -> list[Event]:
        """Human-input waits seen by a hook and not yet resolved (any profile, any process).

        Membership follows the RECORD, never a clock (AC-RM10 clause 1/2/3): an item leaves this
        list when it is resolved — a timeout writes its own resolution through
        ``on_human_input_resolved`` — or when the human answers. Age changes loudness and ordering;
        it never changes existence, because "aged out of the count" is indistinguishable from
        "answered", which is the failure class this queue exists to make impossible.

        ``HUMAN_INPUT_KINDS`` is the set, so the SQL cannot drift from the constant. Questions are
        deliberately NOT here: ``question_items()`` reads the canonical ``task_questions`` store and
        carries the question itself, so a question in this list would be a second row for one
        pending thing — the same id rendered twice, with a different target (AC-RM10, exactly once).
        """
        where, params = listed_sql()
        with self.store._conn() as conn:
            rows = conn.execute(
                f"SELECT * FROM push_events WHERE {where} ORDER BY created_at, rowid",
                params).fetchall()
        return [Event.from_row(r) for r in rows]

    def note_room_faults(self, *, now: Optional[int] = None) -> set:
        """Note every room row with no close recorded and return their ids, for the read path that
        renders the badge. The signal is server-side because the row itself renders quietly."""
        from .liveness import note_room_without_close

        rows = self.room_rows_without_close(now=now)
        for ev in rows:
            note_room_without_close(ev.id)
        return {ev.id for ev in rows}

    def room_rows_without_close(self, *, now: Optional[int] = None) -> list[Event]:
        """Listed room rows still unresolved past the window: the close path failed.

        Rooms are live-or-absent by construction (opened by the observer, closed by the hook or
        declined by the closure gate), so a room row that is unresolved and old is not an aged row —
        it is a room leg that missed its close. It must not render as its neighbours, or it teaches
        the reader that the room leg works when it does not.
        """
        now = int(time.time()) if now is None else now
        with self.store._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM push_events WHERE ref_type = 'room' AND resolved_at IS NULL"
                " AND created_at < ? ORDER BY created_at, rowid",
                (now - ROOM_CLOSE_GRACE_S,)).fetchall()
        return [Event.from_row(r) for r in rows]

    def unresolved_question_mirrors(self) -> list[Event]:
        """Question mirrors (``q:{question_id}``) still unresolved, read against the store.

        A mirror exists to wake a phone about a wait, so ``unresolved(q:{id})`` must hold **exactly
        when** the store row is ``open`` — one predicate, not a case list, so a state a future
        version adds cannot inherit a mirror by omission.
        """
        with self.store._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM push_events WHERE dedupe_key LIKE 'q:%' AND resolved_at IS NULL"
                " ORDER BY created_at, rowid").fetchall()
        return [Event.from_row(r) for r in rows]

    def count_open_requests(self) -> int:
        """The true count of the same population, uncapped (AC-RM10 clause 4).

        ``COUNT(*)`` on an indexed predicate, so the header can state the real number while the
        list keeps its page size — a count inferred from a capped list understates what waits.
        """
        where, params = listed_sql()
        with self.store._conn() as conn:
            return conn.execute(
                f"SELECT COUNT(*) FROM push_events WHERE {where}", params).fetchone()[0]

    def recent(self, *, limit: int = 50) -> list[Event]:
        with self.store._conn() as conn:
            rows = conn.execute(
                "SELECT * FROM push_events ORDER BY created_at DESC, rowid DESC LIMIT ?", (int(limit),)).fetchall()
        return [Event.from_row(r) for r in rows]

    def latency_stats(self, *, window_s: int = 7 * 24 * 3600, now: Optional[int] = None) -> dict:
        """Backend half of AC-45: event created -> relay accepted, over the window."""
        now = int(time.time()) if now is None else now
        with self.store._conn() as conn:
            rows = conn.execute(
                "SELECT sent_at - created_at AS d FROM push_events WHERE sent_at IS NOT NULL"
                " AND sent_count > 0 AND created_at > ? ORDER BY d", (now - window_s,)).fetchall()
            states = {r["state"]: r["n"] for r in conn.execute(
                "SELECT state, COUNT(*) AS n FROM push_events WHERE created_at > ? GROUP BY state",
                (now - window_s,)).fetchall()}
        values = [int(r["d"]) for r in rows]
        return {"window_s": window_s, "sent": len(values), "states": states,
                "p50_s": _percentile(values, 0.50), "p95_s": _percentile(values, 0.95),
                "max_s": values[-1] if values else None}


def _percentile(sorted_values: list[int], q: float) -> Optional[int]:
    if not sorted_values:
        return None
    idx = max(0, min(len(sorted_values) - 1, math.ceil(q * len(sorted_values)) - 1))  # nearest rank
    return sorted_values[idx]
