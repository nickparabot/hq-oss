"""The push sender: one supervised background thread in the dashboard process that drains the
outbox to the relay (feasibility section 4, contract ``docs/protocol/push-relay.md``).

Each pass (``step``):

1. tells the relay to forget tombstoned tokens (revoked devices, replaced tokens, push off);
2. registers pending device tokens (``PUT /v1/devices``);
3. sends due events (``POST /v1/events``) to the registered tokens of active devices that
   enabled the event's channel, with ``p`` capped backend-side at 10 alerting pushes per rolling
   hour (AC-44; the relay has the same cap as a backstop). A silenced event's count is rolled
   into the next alerting event (``rolled_up``, served by ``/events/<e>``).

Failures follow the contract's client actions (section 7): 429 waits ``retry_after``; 5xx, 503
and network errors back off from 30 s to 15 min; 401 stops all sending until the operator
re-enrols or rotates (``hermes hq relay ...``); 400 fails the one event. An event the relay could
not deliver to every device is retried with the SAME ``e`` (the app dedupes by ``e``).

A lease row in ``meta`` makes sure only one sender runs per backend even if two dashboard
processes share the root.
"""
from __future__ import annotations

import logging
import secrets
import threading
import time
from typing import Callable, Optional

from . import audit as _audit
from . import board as _board
from .outbox import ASK_KINDS, EVENT_RETENTION_S, EVENT_TTL_S, HUMAN_INPUT_KINDS, Event
from .push import TOMBSTONE_MAX_ATTEMPTS, PushRegistry
from .relay_client import RelayClient, RelayCredentials, RelayError, load_credentials

_log = logging.getLogger("hq_connector")

ALERT_CAP = 10  # AC-44: alerting pushes per backend per rolling hour
ALERT_WINDOW_S = 3600
MAX_ATTEMPTS = 8
BACKOFF_START_S = 30
BACKOFF_CAP_S = 900
BATCH = 20
LEASE_S = 20
PENDING_REGISTRATION_GRACE = 3  # passes an event waits for a not-yet-synced registration

META_STATUS = "relay_status"  # ok | unauthorized | error:<code> | not_enrolled
META_OFFERS_SCAN = "offers_scan_at"  # offers (§6.1): the last class (a) board watch, epoch seconds
OFFERS_SCAN_S = 15 * 60  # at most every 15 minutes, per board, bounded by the quiet window
META_STATUS_FOR = "relay_status_backend"
META_LAST_OK = "relay_last_ok"


def backoff(attempts: int) -> int:
    return min(BACKOFF_CAP_S, BACKOFF_START_S * (2 ** max(0, attempts - 1)))


class PushSender:
    def __init__(self, store, *, credentials: Callable[[], Optional[RelayCredentials]] = load_credentials,
                 client_factory: Callable[[RelayCredentials], RelayClient] = RelayClient.from_credentials,
                 needs_input_open: Callable[[str, str], bool] = _board.is_open_needs_input,
                 clock: Callable[[], float] = time.time, poll_s: float = 1.0):
        self.store = store
        self.registry = PushRegistry(store)
        self._credentials = credentials
        self._client_factory = client_factory
        self._needs_input_open = needs_input_open
        self._clock = clock
        self._poll = poll_s
        self._owner = secrets.token_hex(8)
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.Lock()
        self._waits: dict[str, int] = {}

    # ---- thread ----------------------------------------------------------------------------------

    def ensure_started(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop.clear()
            self._thread = threading.Thread(target=self._run, name="hq-push-sender", daemon=True)
            self._thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        self._stop.set()
        self._wake.set()
        t = self._thread
        if t is not None:
            t.join(timeout)

    def wake(self) -> None:
        self._wake.set()

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                self.step()
            except Exception as exc:  # supervised: log and keep going
                _log.warning("hq-connector: push sender pass failed: %s", type(exc).__name__)
            self._wake.wait(self._poll)
            self._wake.clear()

    # ---- lease ---------------------------------------------------------------------------------

    def _acquire_lease(self, now: int) -> bool:
        with self.store._conn(write=True) as conn:
            row = conn.execute("SELECT value FROM meta WHERE key = 'sender_lease'").fetchone()
            if row is not None:
                owner, _, until = row["value"].partition(":")
                if owner != self._owner and until.isdigit() and int(until) > now:
                    return False
            conn.execute("INSERT INTO meta(key, value) VALUES ('sender_lease', ?) ON CONFLICT(key) DO UPDATE"
                         " SET value = excluded.value", (f"{self._owner}:{now + LEASE_S}",))
        return True

    # ---- one pass ---------------------------------------------------------------------------------

    def step(self) -> dict:
        now = int(self._clock())
        summary = {"status": "", "tombstones": 0, "registered": 0, "sent": 0, "deferred": 0, "closed": 0}
        if not self._acquire_lease(now):
            summary["status"] = "lease_held"
            return summary
        self._prune(now)
        summary["offers"] = self._scan_offers(now)
        try:
            creds = self._credentials()
        except Exception as exc:  # unreadable / wrong mode: never send with it
            self._set_status(f"error:credentials_{type(exc).__name__}", None)
            summary["status"] = "credentials_error"
            summary["closed"] = self._expire(now)
            return summary
        if creds is None:
            self._set_status("not_enrolled", None)
            summary["status"] = "not_enrolled"
            summary["closed"] = self._expire(now)
            return summary
        if self._status_for(creds) == "unauthorized":
            summary["status"] = "unauthorized"
            summary["closed"] = self._expire(now)
            return summary
        client = self._client_factory(creds)
        try:
            summary["tombstones"] = self._sync_tombstones(client)
            summary["registered"] = self._sync_registrations(client, now)
            sent, deferred, closed = self._send_due(client, now)
            summary.update(sent=sent, deferred=deferred, closed=closed)
        except _Unauthorized:
            self._set_status("unauthorized", creds.backend_id)
            _log.error("hq-connector: the relay refused this backend's key (401); push is paused. "
                       "Re-enrol or rotate: `hermes hq relay status`.")
            summary["status"] = "unauthorized"
            return summary
        except _Pause as pause:
            self._set_status(f"error:{pause.code}", creds.backend_id)
            summary["status"] = f"paused:{pause.code}"
            return summary
        self._set_status("ok", creds.backend_id)
        self.store.set_meta(META_LAST_OK, str(now))
        summary["status"] = "ok"
        return summary

    # ---- offers, class (a): the board watch (spec §6.1, AC-OF-23) ---------------------------------

    def _scan_offers(self, now: int) -> int:
        """Offer the cards that could run now and have gone quiet. Read-only board access, no new
        egress; ``hq.offers.enabled: false`` stops it dead (AC-OF-22)."""
        try:
            from .offers import Offers, load_policy
            if not load_policy().enabled:
                return 0
            last = self.store.get_meta(META_OFFERS_SCAN)
            if last and last.isdigit() and now - int(last) < OFFERS_SCAN_S:
                return 0
            self.store.set_meta(META_OFFERS_SCAN, str(now))
            return len(Offers(self.store).detect_quiet_cards(now=now))
        except Exception as exc:  # a scan must never break push delivery
            _log.warning("hq-connector: offer board watch failed: %s", type(exc).__name__)
            return 0

    # ---- status ------------------------------------------------------------------------------------

    def _set_status(self, status: str, backend_id: Optional[str]) -> None:
        if self.store.get_meta(META_STATUS) != status:
            self.store.set_meta(META_STATUS, status)
        self.store.set_meta(META_STATUS_FOR, backend_id)

    def _status_for(self, creds: RelayCredentials) -> Optional[str]:
        if self.store.get_meta(META_STATUS_FOR) != creds.backend_id:
            return None  # new enrolment or rotation: start fresh
        return self.store.get_meta(META_STATUS)

    # ---- housekeeping --------------------------------------------------------------------------------

    def _prune(self, now: int) -> None:
        with self.store._conn(write=True) as conn:
            conn.execute("DELETE FROM push_events WHERE created_at < ?", (now - EVENT_RETENTION_S,))

    def _expire(self, now: int) -> int:
        with self.store._conn(write=True) as conn:
            return conn.execute("UPDATE push_events SET state = 'expired', last_error = 'ttl'"
                                " WHERE state = 'pending' AND created_at <= ?", (now - EVENT_TTL_S,)).rowcount

    # ---- relay registrations ---------------------------------------------------------------------------

    def _sync_tombstones(self, client: RelayClient) -> int:
        done = 0
        for token in self.registry.tombstones():
            try:
                client.unregister_device(token)
            except RelayError as exc:
                if exc.status == 401:
                    raise _Unauthorized() from None
                if exc.retryable:
                    if self.registry.bump_tombstone(token, TOMBSTONE_MAX_ATTEMPTS):
                        self._note_exhausted_drop()
                    raise _Pause(exc.code) from None
                # 400 (a token the relay calls malformed) can never succeed: drop it, and say so.
                _audit.audit("relay_forget_dropped", outcome="failed", reason=exc.code)
            self.registry.clear_tombstone(token)
            done += 1
        return done

    def _note_exhausted_drop(self) -> None:
        """A revoked device's token outlived the drop allowance: the relay may still hold it, and
        nothing else will be attempted. Recorded (no token — the audit writer's fields are ids,
        codes and counts) so "we asked and it did not land" cannot read as "the relay forgot it"."""
        _audit.audit("relay_forget_exhausted", outcome="failed", reason="max_attempts")
        _log.error("hq-connector: a revoked device's token was not dropped at the relay after %s "
                   "attempts; the relay may still wake that phone (no registration exists for it "
                   "here, and it is never a send target).", TOMBSTONE_MAX_ATTEMPTS)

    def _sync_registrations(self, client: RelayClient, now: int) -> int:
        done = 0
        for reg in self.registry.pending():
            try:
                client.register_device(reg.token, reg.platform)
            except RelayError as exc:
                if exc.status == 401:
                    raise _Unauthorized() from None
                if exc.retryable:
                    raise _Pause(exc.code) from None
                state = "unavailable" if exc.code == "platform_unavailable" else "rejected"
                self.registry.mark(reg.device_id, reg.token, state, error=exc.code, now=now)
                continue
            self.registry.mark(reg.device_id, reg.token, "registered", now=now)
            done += 1
        return done

    # ---- events ------------------------------------------------------------------------------------

    def _due(self, now: int) -> list[Event]:
        with self.store._conn() as conn:
            rows = conn.execute("SELECT * FROM push_events WHERE state = 'pending' AND next_attempt_at <= ?"
                                " ORDER BY created_at, rowid LIMIT ?", (now, BATCH)).fetchall()
        return [Event.from_row(r) for r in rows]

    def _close(self, event_id: str, state: str, error: str = "", resolution: Optional[str] = None,
               now: Optional[int] = None) -> None:
        with self.store._conn(write=True) as conn:
            if resolution is not None:
                conn.execute("UPDATE push_events SET state = ?, last_error = ?, resolution = ?,"
                             " resolved_at = COALESCE(resolved_at, ?) WHERE id = ? AND state = 'pending'",
                             (state, error, resolution, now, event_id))
            else:
                conn.execute("UPDATE push_events SET state = ?, last_error = ? WHERE id = ? AND state = 'pending'",
                             (state, error, event_id))

    def _reschedule(self, ev: Event, now: int, delay: int, error: str) -> None:
        with self.store._conn(write=True) as conn:
            conn.execute("UPDATE push_events SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?"
                         " WHERE id = ? AND state = 'pending'", (now + max(1, delay), error[:40], ev.id))

    def alerts_in_window(self, now: int) -> int:
        with self.store._conn() as conn:
            return conn.execute("SELECT COUNT(*) FROM push_events WHERE delivered_priority = 1 AND sent_at > ?",
                                (now - ALERT_WINDOW_S,)).fetchone()[0]

    def _silenced_since_last_alert(self, conn, now: int) -> int:
        last = conn.execute("SELECT MAX(sent_at) FROM push_events WHERE delivered_priority = 1").fetchone()[0]
        return conn.execute("SELECT COUNT(*) FROM push_events WHERE silenced = 1 AND sent_at IS NOT NULL"
                            " AND sent_at >= ?", (last or 0,)).fetchone()[0]

    def _send_due(self, client: RelayClient, now: int) -> tuple[int, int, int]:
        sent = deferred = closed = 0
        for ev in self._due(now):
            if now - ev.created_at >= EVENT_TTL_S:
                self._close(ev.id, "expired", "ttl")
                closed += 1
                continue
            if (ev.kind in HUMAN_INPUT_KINDS or ev.kind in ASK_KINDS) and ev.resolved_at is not None:
                self._close(ev.id, "cancelled")
                closed += 1
                continue
            if ev.kind == "needs_input" and not self._needs_input_open(ev.board, ev.ref_id):
                self._close(ev.id, "cancelled", resolution="unblocked", now=now)
                closed += 1
                continue
            targets = self.registry.targets(ev.channel)
            if not targets:
                waits = self._waits.get(ev.id, 0)
                if self.registry.pending() and waits < PENDING_REGISTRATION_GRACE:
                    self._waits[ev.id] = waits + 1
                    deferred += 1
                    continue
                self._waits.pop(ev.id, None)
                self._close(ev.id, "no_targets")
                closed += 1
                continue
            self._waits.pop(ev.id, None)
            priority = ev.priority
            if priority == 1 and self.alerts_in_window(now) >= ALERT_CAP:
                priority = 0
            tokens = [t.token for t in targets][:50]
            try:
                resp = client.send_event(ev.id, priority, tokens)
            except RelayError as exc:
                if exc.status == 401:
                    raise _Unauthorized() from None
                if exc.status == 429:
                    self._reschedule(ev, now, exc.retry_after or 60, exc.code)
                    raise _Pause(exc.code) from None
                if exc.retryable:
                    if ev.attempts + 1 >= MAX_ATTEMPTS:
                        self._close(ev.id, "failed", exc.code)
                        closed += 1
                        continue
                    self._reschedule(ev, now, exc.retry_after or backoff(ev.attempts + 1), exc.code)
                    raise _Pause(exc.code) from None
                self._close(ev.id, "failed", exc.code)
                closed += 1
                continue
            if resp["pruned"]:
                self.registry.mark_pruned_tokens(resp["pruned"], now=now)
            delivered_p = 1 if resp["p"] == 1 and priority == 1 else 0
            silenced = 1 if ev.priority == 1 and delivered_p == 0 else 0
            retry = resp["retryable"] and resp["failed"] > 0 and ev.attempts + 1 < MAX_ATTEMPTS
            with self.store._conn(write=True) as conn:
                rolled = self._silenced_since_last_alert(conn, now) if delivered_p == 1 else 0
                conn.execute(
                    "UPDATE push_events SET state = ?, attempts = attempts + 1, sent_at = COALESCE(sent_at, ?),"
                    " delivered_priority = CASE WHEN ? > 0 THEN ? ELSE delivered_priority END,"
                    " silenced = CASE WHEN ? > 0 THEN ? ELSE silenced END,"
                    " rolled_up = CASE WHEN ? = 1 THEN ? ELSE rolled_up END,"
                    " sent_count = sent_count + ?, failed_count = ?, next_attempt_at = ?, last_error = ?"
                    " WHERE id = ? AND state = 'pending'",
                    ("pending" if retry else "sent", now if resp["sent"] > 0 else None,
                     resp["sent"], delivered_p, resp["sent"], silenced, delivered_p, rolled,
                     resp["sent"], resp["failed"], now + backoff(ev.attempts + 1),
                     "partial" if retry else "", ev.id))
                if not retry and resp["sent"] == 0:
                    conn.execute("UPDATE push_events SET state = ?, last_error = ? WHERE id = ?",
                                 ("failed" if resp["failed"] else "no_targets",
                                  "relay_failed" if resp["failed"] else "relay_skipped", ev.id))
            sent += 1 if resp["sent"] > 0 else 0
        return sent, deferred, closed


class _Unauthorized(Exception):
    pass


class _Pause(Exception):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code
