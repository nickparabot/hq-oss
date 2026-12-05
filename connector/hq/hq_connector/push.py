"""Push registrations: the phone hands its push token to its own backend (contract section 0),
and the sender mirrors it to the relay with the backend key.

One registration per paired device. ``channels`` is the device's own choice of PRD 8.2 channels
(AC-40); ``hq.security`` is always included (it can't be turned off in the app). The sender only
targets a device for events on channels it enabled, so a muted channel costs no wake-up and no
relay quota.
"""
from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass
from typing import Iterable, Optional

from .outbox import CHANNELS, MANDATORY_CHANNELS

FCM_TOKEN_RE = re.compile(r"^[A-Za-z0-9_:.-]{20,4096}$")
APNS_TOKEN_RE = re.compile(r"^[0-9a-fA-F]{64,200}$")
PLATFORMS = ("fcm", "apns")
#: Relay-drop attempts before a tombstone goes terminal. 20 passes at the sender's floor/hard cap
#: backoff is hours of relay outage, so exhaustion means "this drop is not going to land", not "the
#: network hiccuped" — at which point the operator is told rather than the row quietly vanishing.
TOMBSTONE_MAX_ATTEMPTS = 20


def valid_token(platform: str, token: str) -> bool:
    if not isinstance(token, str):
        return False
    if platform == "fcm":
        return bool(FCM_TOKEN_RE.match(token))
    if platform == "apns":
        return bool(APNS_TOKEN_RE.match(token))
    return False


def normalise_channels(channels: Optional[Iterable[str]]) -> list[str]:
    """Known channels only, defaults when omitted, mandatory ones always added. Sorted."""
    if channels is None:
        chosen = {c for c, on in CHANNELS.items() if on}
    else:
        chosen = {c for c in channels if c in CHANNELS}
    return sorted(chosen | MANDATORY_CHANNELS)


@dataclass(frozen=True)
class Registration:
    device_id: str
    token: str
    platform: str
    channels: tuple[str, ...]
    state: str
    created_at: int
    updated_at: int
    synced_at: Optional[int]
    last_error: str

    def public_dict(self) -> dict:
        """What the phone may see about its own registration (never the token back)."""
        return {"platform": self.platform, "channels": list(self.channels), "state": self.state,
                "updated_at": self.updated_at, "synced_at": self.synced_at}


def _row(row) -> Registration:
    return Registration(device_id=row["device_id"], token=row["token"], platform=row["platform"],
                        channels=tuple(json.loads(row["channels"])), state=row["state"],
                        created_at=row["created_at"], updated_at=row["updated_at"],
                        synced_at=row["synced_at"], last_error=row["last_error"])


class PushRegistry:
    def __init__(self, store):
        self.store = store

    def upsert(self, device_id: str, *, token: str, platform: str, channels: Optional[Iterable[str]],
               now: Optional[int] = None) -> Registration:
        """Create or replace this device's registration. A new token, or a platform change,
        goes back to ``pending`` so the sender re-registers it; the replaced token is
        tombstoned so the relay forgets it."""
        now = int(time.time()) if now is None else now
        chans = json.dumps(normalise_channels(channels))
        with self.store._conn(write=True) as conn:
            old = conn.execute("SELECT * FROM push_registrations WHERE device_id = ?", (device_id,)).fetchone()
            if old is not None and old["token"] == token and old["platform"] == platform \
                    and old["state"] in ("registered", "pending"):
                conn.execute("UPDATE push_registrations SET channels = ?, updated_at = ? WHERE device_id = ?",
                             (chans, now, device_id))
            else:
                if old is not None and old["token"] != token:
                    _tombstone(conn, old["token"], now)
                # A token another device of ours held is now this device's (reinstall, re-pair).
                for other in conn.execute(
                        "SELECT device_id FROM push_registrations WHERE token = ? AND device_id != ?",
                        (token, device_id)).fetchall():
                    conn.execute("DELETE FROM push_registrations WHERE device_id = ?", (other["device_id"],))
                conn.execute("DELETE FROM push_tombstones WHERE token = ?", (token,))
                conn.execute(
                    "INSERT INTO push_registrations (device_id, token, platform, channels, state, created_at,"
                    " updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(device_id) DO UPDATE SET"
                    " token = excluded.token, platform = excluded.platform, channels = excluded.channels,"
                    " state = 'pending', updated_at = excluded.updated_at, synced_at = NULL, last_error = ''",
                    (device_id, token, platform, chans, now, now))
            row = conn.execute("SELECT * FROM push_registrations WHERE device_id = ?", (device_id,)).fetchone()
        return _row(row)

    def remove(self, device_id: str, *, now: Optional[int] = None) -> bool:
        now = int(time.time()) if now is None else now
        with self.store._conn(write=True) as conn:
            return remove_in_txn(conn, device_id, now)

    def get(self, device_id: str) -> Optional[Registration]:
        with self.store._conn() as conn:
            row = conn.execute("SELECT * FROM push_registrations WHERE device_id = ?", (device_id,)).fetchone()
        return _row(row) if row else None

    def all(self) -> list[Registration]:
        with self.store._conn() as conn:
            rows = conn.execute("SELECT * FROM push_registrations ORDER BY created_at, device_id").fetchall()
        return [_row(r) for r in rows]

    def targets(self, channel: str) -> list[Registration]:
        """Registered tokens of ACTIVE devices that enabled ``channel``."""
        with self.store._conn() as conn:
            rows = conn.execute(
                "SELECT r.* FROM push_registrations r JOIN devices d ON d.id = r.device_id"
                " WHERE r.state = 'registered' AND d.status = 'active' ORDER BY r.created_at, r.device_id"
            ).fetchall()
        return [reg for reg in (_row(r) for r in rows) if channel in reg.channels]

    def pending(self) -> list[Registration]:
        with self.store._conn() as conn:
            rows = conn.execute(
                "SELECT r.* FROM push_registrations r JOIN devices d ON d.id = r.device_id"
                " WHERE r.state = 'pending' AND d.status = 'active' ORDER BY r.updated_at").fetchall()
        return [_row(r) for r in rows]

    def mark(self, device_id: str, token: str, state: str, *, error: str = "", now: Optional[int] = None) -> None:
        """Set the state of a registration, only if it still holds ``token`` (a phone may have
        replaced it while the relay call was in flight)."""
        now = int(time.time()) if now is None else now
        with self.store._conn(write=True) as conn:
            conn.execute(
                "UPDATE push_registrations SET state = ?, last_error = ?,"
                " synced_at = CASE WHEN ? = 'registered' THEN ? ELSE synced_at END"
                " WHERE device_id = ? AND token = ?", (state, error[:40], state, now, device_id, token))

    def mark_pruned_tokens(self, tokens: Iterable[str], *, now: Optional[int] = None) -> int:
        now = int(time.time()) if now is None else now
        n = 0
        with self.store._conn(write=True) as conn:
            for t in tokens:
                n += conn.execute("UPDATE push_registrations SET state = 'pruned', last_error = 'pruned'"
                                  " WHERE token = ?", (t,)).rowcount
        return n

    # ---- tombstones ---------------------------------------------------------------------------

    def tombstones(self, limit: int = 50) -> list[str]:
        with self.store._conn() as conn:
            rows = conn.execute("SELECT token FROM push_tombstones ORDER BY queued_at LIMIT ?", (limit,)).fetchall()
        return [r["token"] for r in rows]

    def pending_drops(self) -> int:
        """How many "relay, forget this token" asks are still outstanding (a revoked device's token
        lives here until the relay confirms the drop). Surfaced by `hermes hq push status`: a
        non-zero count after a revoke is the visible form of "the relay may still wake that phone"."""
        with self.store._conn() as conn:
            return conn.execute("SELECT COUNT(*) FROM push_tombstones").fetchone()[0]

    def clear_tombstone(self, token: str) -> None:
        with self.store._conn(write=True) as conn:
            conn.execute("DELETE FROM push_tombstones WHERE token = ?", (token,))

    def bump_tombstone(self, token: str, max_attempts: int = TOMBSTONE_MAX_ATTEMPTS) -> bool:
        """Count one failed relay drop, and return True when that attempt exhausted the allowance
        (the row is then deleted and nothing further is attempted).

        Exhaustion must be reported by the caller: a tombstone that quietly disappears is
        indistinguishable from one the relay honoured, and the difference is exactly "we can no
        longer wake it" versus "we still might". The relay outage that produced it is long over by
        now (the backoff runs 30 s to 15 min), so this is the operator's signal, not a retry rule.
        """
        with self.store._conn(write=True) as conn:
            conn.execute("UPDATE push_tombstones SET attempts = attempts + 1 WHERE token = ?", (token,))
            dropped = conn.execute("DELETE FROM push_tombstones WHERE token = ? AND attempts >= ?",
                                   (token, max_attempts)).rowcount
        return dropped == 1

    def requeue_all(self) -> int:
        """After enrolling with a (new) relay, every registration must be sent again."""
        with self.store._conn(write=True) as conn:
            return conn.execute("UPDATE push_registrations SET state = 'pending', synced_at = NULL"
                                " WHERE state IN ('registered', 'unavailable', 'rejected')").rowcount


def _tombstone(conn, token: str, now: int) -> None:
    conn.execute("INSERT OR IGNORE INTO push_tombstones (token, queued_at) VALUES (?, ?)", (token, now))


def remove_in_txn(conn, device_id: str, now: int) -> bool:
    """Drop a device's registration and tombstone its token (used by revoke, in its txn)."""
    row = conn.execute("SELECT token FROM push_registrations WHERE device_id = ?", (device_id,)).fetchone()
    if row is None:
        return False
    _tombstone(conn, row["token"], now)
    conn.execute("DELETE FROM push_registrations WHERE device_id = ?", (device_id,))
    return True
