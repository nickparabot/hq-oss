"""SQLite store. Per registration it holds only (backend_id, device_push_token, platform,
created_at) (SR-16, AC-39). Keys and enrolment tokens are stored as SHA-256 only.
"""

from __future__ import annotations

import base64
import hashlib
import os
import secrets
import sqlite3
import threading
import time
from dataclasses import dataclass
from typing import Callable, Iterable

KEY_PREFIX = "hqrk_"
ENROL_PREFIX = "hqre_"
MAX_ENROL_TTL = 7 * 24 * 3600

SCHEMA = """
CREATE TABLE IF NOT EXISTS backends (
  backend_id TEXT PRIMARY KEY,
  key_hash   BLOB NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  backend_id        TEXT NOT NULL REFERENCES backends(backend_id) ON DELETE CASCADE,
  device_push_token TEXT NOT NULL,
  platform          TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (backend_id, device_push_token)
);
CREATE TABLE IF NOT EXISTS enrol_tokens (
  token_hash BLOB PRIMARY KEY,
  uses_left  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
"""


class DeviceLimit(Exception):
    pass


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def digest(secret: str) -> bytes:
    return hashlib.sha256(secret.encode()).digest()


def new_backend_id() -> str:
    """22 chars of base64url (16 random bytes), never starting with '-' or '_' so it can't be
    mistaken for a command-line option by the admin CLI (or by a shell script on a backend)."""
    while True:
        candidate = _b64(secrets.token_bytes(16))
        if candidate[0].isalnum():
            return candidate


def new_key() -> str:
    return KEY_PREFIX + _b64(secrets.token_bytes(32))  # 43 chars after the prefix


def new_enrol_token() -> str:
    return ENROL_PREFIX + _b64(secrets.token_bytes(32))


@dataclass(frozen=True)
class EnrolTokenInfo:
    id: str  # first 12 hex chars of the hash: an identifier, not the secret
    uses_left: int
    expires_at: int
    created_at: int


class Store:
    def __init__(self, path: str, clock: Callable[[], float] = time.time) -> None:
        self._clock = clock
        if path != ":memory:":
            directory = os.path.dirname(os.path.abspath(path))
            os.makedirs(directory, mode=0o700, exist_ok=True)
            if not os.path.exists(path):
                os.close(os.open(path, os.O_CREAT | os.O_WRONLY, 0o600))
            os.chmod(path, 0o600)
        self._db = sqlite3.connect(path, check_same_thread=False, isolation_level=None, timeout=10)
        self._lock = threading.RLock()
        with self._lock:
            self._db.execute("PRAGMA foreign_keys = ON")
            self._db.execute("PRAGMA busy_timeout = 10000")
            if path != ":memory:":
                self._db.execute("PRAGMA journal_mode = WAL")
            self._db.executescript(SCHEMA)

    def close(self) -> None:
        with self._lock:
            self._db.close()

    def _now(self) -> int:
        return int(self._clock())

    # -- enrolment -------------------------------------------------------------------------

    def create_enrol_token(self, uses: int = 1, ttl: int = 24 * 3600) -> str:
        if not 1 <= uses <= 100:
            raise ValueError("uses must be 1 to 100")
        if not 60 <= ttl <= MAX_ENROL_TTL:
            raise ValueError("ttl must be 1 minute to 7 days")
        token = new_enrol_token()
        now = self._now()
        with self._lock:
            self._db.execute(
                "INSERT INTO enrol_tokens VALUES (?, ?, ?, ?)", (digest(token), uses, now + ttl, now)
            )
        return token

    def list_enrol_tokens(self) -> list[EnrolTokenInfo]:
        with self._lock:
            rows = self._db.execute(
                "SELECT token_hash, uses_left, expires_at, created_at FROM enrol_tokens "
                "ORDER BY created_at"
            ).fetchall()
        return [EnrolTokenInfo(h.hex()[:12], u, e, c) for h, u, e, c in rows]

    def revoke_enrol_token(self, token_id: str) -> int:
        token_id = token_id.lower()
        if len(token_id) < 8:
            raise ValueError("give at least 8 hex chars of the id")
        with self._lock:
            hashes = [
                h for (h,) in self._db.execute("SELECT token_hash FROM enrol_tokens")
                if h.hex().startswith(token_id)
            ]
            for h in hashes:
                self._db.execute("DELETE FROM enrol_tokens WHERE token_hash = ?", (h,))
        return len(hashes)

    def enrol(self, enrol_token: str) -> tuple[str, str] | None:
        """Spend one use of the enrolment token; return (backend_id, backend_key) or None."""
        h = digest(enrol_token)
        now = self._now()
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                row = self._db.execute(
                    "SELECT uses_left, expires_at FROM enrol_tokens WHERE token_hash = ?", (h,)
                ).fetchone()
                if row is None or row[0] < 1 or row[1] <= now:
                    if row is not None and row[1] <= now:
                        self._db.execute("DELETE FROM enrol_tokens WHERE token_hash = ?", (h,))
                    self._db.execute("COMMIT")
                    return None
                if row[0] == 1:
                    self._db.execute("DELETE FROM enrol_tokens WHERE token_hash = ?", (h,))
                else:
                    self._db.execute(
                        "UPDATE enrol_tokens SET uses_left = uses_left - 1 WHERE token_hash = ?",
                        (h,),
                    )
                backend_id, key = new_backend_id(), new_key()
                self._db.execute(
                    "INSERT INTO backends VALUES (?, ?, ?)", (backend_id, digest(key), now)
                )
                self._db.execute("COMMIT")
            except BaseException:
                self._db.execute("ROLLBACK")
                raise
        return backend_id, key

    # -- backends --------------------------------------------------------------------------

    def backend_for_key(self, key: str) -> str | None:
        with self._lock:
            row = self._db.execute(
                "SELECT backend_id FROM backends WHERE key_hash = ?", (digest(key),)
            ).fetchone()
        return row[0] if row else None

    def rotate_key(self, backend_id: str) -> str:
        key = new_key()
        with self._lock:
            cur = self._db.execute(
                "UPDATE backends SET key_hash = ? WHERE backend_id = ?", (digest(key), backend_id)
            )
            if cur.rowcount != 1:
                raise KeyError(backend_id)
        return key

    def delete_backend(self, backend_id: str) -> bool:
        with self._lock:
            cur = self._db.execute("DELETE FROM backends WHERE backend_id = ?", (backend_id,))
        return cur.rowcount == 1

    def list_backends(self) -> list[tuple[str, int, int]]:
        with self._lock:
            return self._db.execute(
                "SELECT b.backend_id, b.created_at, COUNT(d.device_push_token) FROM backends b "
                "LEFT JOIN devices d ON d.backend_id = b.backend_id "
                "GROUP BY b.backend_id ORDER BY b.created_at"
            ).fetchall()

    # -- devices ---------------------------------------------------------------------------

    def register(self, backend_id: str, token: str, platform: str, max_devices: int) -> bool:
        """True if new. Same (backend, token) again just updates the platform."""
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                exists = self._db.execute(
                    "SELECT 1 FROM devices WHERE backend_id = ? AND device_push_token = ?",
                    (backend_id, token),
                ).fetchone()
                if exists:
                    self._db.execute(
                        "UPDATE devices SET platform = ? WHERE backend_id = ? AND "
                        "device_push_token = ?",
                        (platform, backend_id, token),
                    )
                else:
                    (count,) = self._db.execute(
                        "SELECT COUNT(*) FROM devices WHERE backend_id = ?", (backend_id,)
                    ).fetchone()
                    if count >= max_devices:
                        raise DeviceLimit()
                    self._db.execute(
                        "INSERT INTO devices VALUES (?, ?, ?, ?)",
                        (backend_id, token, platform, self._now()),
                    )
                self._db.execute("COMMIT")
            except BaseException:
                self._db.execute("ROLLBACK")
                raise
        return not exists

    def unregister(self, backend_id: str, tokens: Iterable[str]) -> int:
        n = 0
        with self._lock:
            for token in tokens:
                n += self._db.execute(
                    "DELETE FROM devices WHERE backend_id = ? AND device_push_token = ?",
                    (backend_id, token),
                ).rowcount
        return n

    def devices(self, backend_id: str) -> list[tuple[str, str]]:
        """[(token, platform)] registered to this backend, oldest first."""
        with self._lock:
            return self._db.execute(
                "SELECT device_push_token, platform FROM devices WHERE backend_id = ? "
                "ORDER BY created_at, device_push_token",
                (backend_id,),
            ).fetchall()
