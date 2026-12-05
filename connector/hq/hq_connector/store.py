"""Connector state: device table, pairings, jti replay cache (SQLite under ``<HERMES_HOME>/hq/``).

One file, WAL mode, short transactions, so the dashboard process and the ``hermes hq`` CLI can
share it safely. The directory is 0700 and the database files 0600: the pairing secret sits in
the ``pairings`` row for at most its 5-minute life and is wiped on use, expiry or cancellation.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import secrets
import sqlite3
import time
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator, Optional

from .constants import (
    CONFIRM_WINDOW_S, CROCKFORD, HQ_OWNER_OPERATOR, JTI_RETENTION_MIN_S, OPS_CONFIRM_WINDOW_S,
    OWNER_APPROVAL_WINDOW_S, PAIR_MAX_FAILURES, PAIRING_ID_CHARS, PAIRING_SECRET_BYTES, PAIRING_TTL_S,
    SHORT_CODE_CHARS, VISA_CHALLENGE_BYTES, VISA_CHALLENGE_TTL_S, VISA_OPEN_CHALLENGES_MAX,
    VISA_PENDING_MAX)
from .jws import DeviceKey, b64url_encode
from .briefs import SCHEMA as BRIEF_SCHEMA
from .media_schema import SCHEMA as MEDIA_SCHEMA
from .media_schema import migrate as migrate_media
from .projects_schema import SCHEMA as PROJECTS_SCHEMA
from .schema import SCHEMA as PUSH_SCHEMA
from .schema import migrate_push_ref_type as migrate_push_ref_type
from .questions_schema import SCHEMA as QUESTIONS_SCHEMA
from .questions_schema import migrate as migrate_questions
from .questions_schema import migrate_state_check as migrate_questions_state

_SCHEMA = """
CREATE TABLE IF NOT EXISTS devices (
    id            TEXT PRIMARY KEY,
    label         TEXT NOT NULL,
    reported_name TEXT NOT NULL DEFAULT '',
    profile       TEXT NOT NULL DEFAULT '',
    jwk_x         TEXT NOT NULL,
    jwk_y         TEXT NOT NULL,
    thumbprint    TEXT NOT NULL UNIQUE,
    status        TEXT NOT NULL CHECK (status IN ('pending', 'active', 'revoked')),
    pairing_id    TEXT NOT NULL DEFAULT '',
    created_at    INTEGER NOT NULL,
    confirmed_at  INTEGER,
    last_seen     INTEGER,
    revoked_at    INTEGER,
    revoked_by    TEXT NOT NULL DEFAULT '',
    revoke_reason TEXT NOT NULL DEFAULT '',
    -- D9 (spec Part C, C.3, Anton RC-C1 and R-1): who owns this device's projects. Set ONLY by the
    -- server, in the same statement that sets status = 'active' (redeem direct-active insert,
    -- confirm_device approve), from _owner_for_activation. Never client-supplied.
    owner_id      TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS pairings (
    id           TEXT PRIMARY KEY,
    secret       TEXT,
    short_code   TEXT,
    label        TEXT NOT NULL DEFAULT '',
    profile      TEXT NOT NULL DEFAULT '',
    created_by   TEXT NOT NULL DEFAULT '',
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    state        TEXT NOT NULL CHECK (state IN ('open', 'redeemed', 'invalidated', 'cancelled')),
    failures     INTEGER NOT NULL DEFAULT 0,
    require_confirm INTEGER NOT NULL DEFAULT 1,
    device_id    TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS jti_seen (
    sub        TEXT NOT NULL,
    jti        TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (sub, jti)
);
CREATE INDEX IF NOT EXISTS jti_seen_expires ON jti_seen (expires_at);
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
-- HQ D11 C-V2: single-use registration challenges (SR-38), bound to the new device key's jkt.
-- Only the SHA-256 of the challenge is stored; the challenge itself leaves once, to the phone.
CREATE TABLE IF NOT EXISTS visa_challenges (
    id          TEXT PRIMARY KEY,
    jkt         TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    used_at     INTEGER
);
CREATE INDEX IF NOT EXISTS visa_challenges_expires ON visa_challenges (expires_at);
""" + PUSH_SCHEMA + BRIEF_SCHEMA + MEDIA_SCHEMA + PROJECTS_SCHEMA + QUESTIONS_SCHEMA  # C2 push; A8 briefs; M1 media; D9 projects; 1a questions; D11 C-V2 challenges

_LAST_SEEN_WRITE_INTERVAL_S = 30

# Columns added after C1 (ALTER TABLE on open; SQLite cannot add them in CREATE TABLE IF NOT EXISTS).
_DEVICE_COLUMNS_V2 = (
    ("role", "TEXT NOT NULL DEFAULT ''"),
    ("visa_sub", "TEXT NOT NULL DEFAULT ''"),
    ("visa_org", "TEXT NOT NULL DEFAULT ''"),
    ("membership_checked_at", "INTEGER"),
    ("approval_x", "TEXT NOT NULL DEFAULT ''"),
    ("approval_y", "TEXT NOT NULL DEFAULT ''"),
    ("approver", "TEXT NOT NULL DEFAULT ''"),
    ("pending_until", "INTEGER"),
    ("approval_challenge", "TEXT NOT NULL DEFAULT ''"),
    ("visa_email", "TEXT NOT NULL DEFAULT ''"),
    ("visa_name", "TEXT NOT NULL DEFAULT ''"),
    ("approved_by", "TEXT NOT NULL DEFAULT ''"),
)


def hermes_root() -> Path:
    """The Hermes root that owns the dashboard (``$HERMES_HOME``, or its root when it is a
    profile home ``<root>/profiles/<name>``). Dashboard auth is launch-scope, so every profile
    shares one device table. Resolved here, not with ``get_default_hermes_root``, which maps any
    path under ``~/.hermes`` to the live root."""
    raw = os.environ.get("HERMES_HOME", "").strip()
    if raw:
        home = Path(os.path.expanduser(os.path.expandvars(raw)))
    else:
        from hermes_constants import get_process_hermes_home
        home = get_process_hermes_home()
    if home.parent.name == "profiles" and (home.parent.parent / "config.yaml").exists():
        return home.parent.parent
    return home


def data_dir() -> Path:
    return hermes_root() / "hq"


@dataclass(frozen=True)
class Device:
    id: str
    label: str
    reported_name: str
    profile: str
    key: DeviceKey
    status: str
    pairing_id: str
    created_at: int
    confirmed_at: Optional[int]
    last_seen: Optional[int]
    revoked_at: Optional[int]
    revoked_by: str
    owner_id: str = ""  # D9: server-set on activation; '' while pending, denied or expired
    # HQ D11 C-V2 (Visa sign-in). Empty for CLI/QR-paired devices, which keep full operator scope.
    role: str = ""  # "owner" | "staff" | "viewer" | "" (CLI-paired)
    visa_sub: str = ""
    visa_org: str = ""
    membership_checked_at: Optional[int] = None
    approval_key: Optional[DeviceKey] = None  # the phone's Class 3 approval key (SR-41 approver)
    approver: str = ""  # who must confirm while pending: "ops" | "owner" | "" (CLI pairing)
    pending_until: Optional[int] = None
    approval_challenge: str = ""
    visa_email: str = ""  # MASKED verified email from the ID token (a…@domain), owner approval card
    visa_name: str = ""
    approved_by: str = ""

    @property
    def user_id(self) -> str:
        from .constants import USER_ID_PREFIX
        return f"{USER_ID_PREFIX}{self.id}"

    @property
    def via_visa(self) -> bool:
        return bool(self.visa_sub)

    def confirm_deadline(self) -> int:
        return self.pending_until if self.pending_until is not None else self.created_at + CONFIRM_WINDOW_S

    def public_dict(self) -> dict:
        from .jws import short_fingerprint
        return {
            "id": self.id, "label": self.label, "status": self.status, "profile": self.profile,
            "created_at": self.created_at, "confirmed_at": self.confirmed_at,
            "last_seen": self.last_seen, "revoked_at": self.revoked_at,
            "key_fingerprint": short_fingerprint(self.key.thumbprint),
            "auth": "visa" if self.via_visa else "cli", "role": self.role or None,
        }

    def join_request(self) -> Optional[dict]:
        """What an approving owner device needs (SR-41/SR-42): identity from the connector-verified
        ID token, never from the requester's QR, and the exact values its approval key signs."""
        if self.status != "pending" or not self.via_visa:
            return None
        return {"approver": self.approver, "role": self.role, "visa_sub": self.visa_sub,
                "jkt": self.key.thumbprint, "challenge": self.approval_challenge or None,
                "expires_at": self.confirm_deadline(), "name": self.visa_name or None,
                "email": self.visa_email or None}


def mask_email(email: Optional[str]) -> str:
    """``a…@gmail.com`` (spec v1.1 Flow 2 copy). Only this masked form is stored (SR-39: the
    tenant keeps a membership snapshot, not the member's address)."""
    if not email or "@" not in email:
        return ""
    local, _, domain = email.rpartition("@")
    return f"{local[:1]}\u2026@{domain}"[:128]


@dataclass(frozen=True)
class Pairing:
    id: str
    label: str
    profile: str
    created_by: str
    created_at: int
    expires_at: int
    state: str
    failures: int
    require_confirm: bool
    device_id: str

    def is_open(self, now: Optional[int] = None) -> bool:
        return self.state == "open" and (now if now is not None else int(time.time())) < self.expires_at


@dataclass(frozen=True)
class NewPairing:
    """Returned once, to the issuing surface. ``secret`` and ``short_code`` are never stored in
    logs and never returned again."""
    pairing: Pairing
    secret: str  # base64url, 256 bits
    short_code: str  # Crockford base32, 50 bits

    @property
    def manual_code(self) -> str:
        c = self.short_code
        return f"{self.pairing.id}-{c[:5]}-{c[5:]}"


class RedeemError(Exception):
    """Pairing redemption refused. ``code`` is safe to return to the client."""

    def __init__(self, code: str, status: int):
        super().__init__(code)
        self.code = code
        self.status = status


def _security_event(conn: sqlite3.Connection, kind: str, device_id: str, now: int) -> None:
    """hq.security push (PRD 8.2) in the caller's transaction. Content-free like every event."""
    from .outbox import enqueue
    enqueue(conn, kind, dedupe_key=f"sec:{kind}:{device_id}", ref_id=device_id, now=now)


def _active_owner_exists(conn: sqlite3.Connection, visa_org: str) -> bool:
    return conn.execute(
        "SELECT 1 FROM devices WHERE status = 'active' AND role = 'owner' AND visa_org = ? AND approval_x != ''",
        (visa_org,)).fetchone() is not None


def _challenge_id(challenge: bytes) -> str:
    return b64url_encode(hashlib.sha256(b"hq-visa-challenge-id:v1" + challenge).digest())


def _crockford(n: int) -> str:
    return "".join(secrets.choice(CROCKFORD) for _ in range(n))


def _row_device(row: sqlite3.Row) -> Device:
    return Device(
        id=row["id"], label=row["label"], reported_name=row["reported_name"], profile=row["profile"],
        key=DeviceKey(x=row["jwk_x"], y=row["jwk_y"]), status=row["status"],
        pairing_id=row["pairing_id"], created_at=row["created_at"], confirmed_at=row["confirmed_at"],
        last_seen=row["last_seen"], revoked_at=row["revoked_at"], revoked_by=row["revoked_by"],
        owner_id=row["owner_id"] or "",
        role=row["role"], visa_sub=row["visa_sub"], visa_org=row["visa_org"],
        membership_checked_at=row["membership_checked_at"],
        approval_key=DeviceKey(x=row["approval_x"], y=row["approval_y"]) if row["approval_x"] else None,
        approver=row["approver"], pending_until=row["pending_until"],
        approval_challenge=row["approval_challenge"], visa_email=row["visa_email"],
        visa_name=row["visa_name"], approved_by=row["approved_by"])


def _owner_for_activation(conn: sqlite3.Connection, pairing: Optional[sqlite3.Row]) -> str:
    """The ``owner_id`` a device gets when it becomes active (spec Part C, C.3, Anton R-1).

    EVERY path that sets ``devices.status = 'active'`` takes its owner from here, in the same
    statement, so a third activation path has one obvious call to make. Until D11 (pilot hosts)
    there is one owner per backend; D11 replaces this with the user chosen at pairing time.
    Nothing a client sends (route, pairing body, header) reaches this function."""
    del conn, pairing  # D11 reads the pairing's owner from here
    return HQ_OWNER_OPERATOR


def _migrate_devices(conn: sqlite3.Connection) -> None:
    """D9 (AC-P1): add ``devices.owner_id`` to a table created by an older connector and stamp
    the operator owner on every device that is already active. Runs only when the column is
    added, so it never papers over a missing stamp on a later activation path (AC-P3)."""
    cols = {row[1] for row in conn.execute("PRAGMA table_info(devices)")}
    if cols and "owner_id" not in cols:
        conn.execute("ALTER TABLE devices ADD COLUMN owner_id TEXT NOT NULL DEFAULT ''")
        conn.execute("UPDATE devices SET owner_id = ? WHERE status = 'active'", (HQ_OWNER_OPERATOR,))


def _row_pairing(row: sqlite3.Row) -> Pairing:
    return Pairing(
        id=row["id"], label=row["label"], profile=row["profile"], created_by=row["created_by"],
        created_at=row["created_at"], expires_at=row["expires_at"], state=row["state"],
        failures=row["failures"], require_confirm=bool(row["require_confirm"]),
        device_id=row["device_id"])


class Store:
    def __init__(self, path: Optional[Path] = None):
        self.path = Path(path) if path is not None else data_dir() / "hq.db"
        self._initialised = False

    # ---- plumbing -----------------------------------------------------------------------

    def _init(self) -> None:
        if self._initialised:
            return
        directory = self.path.parent
        directory.mkdir(parents=True, exist_ok=True)
        os.chmod(directory, 0o700)
        old_umask = os.umask(0o077)
        try:
            conn = sqlite3.connect(self.path, timeout=5.0)
            try:
                conn.execute("PRAGMA journal_mode=WAL")
                _migrate_devices(conn)  # before the schema script: an old table lacks owner_id
                conn.executescript(_SCHEMA)
                migrate_media(conn)
                migrate_questions(conn)
                migrate_questions_state(conn, backup_dir=self.path.parent.parent / "hq-migrations")
                # C-6: add 'room' to the push_events ref_type CHECK. A fresh database is created
                # with it already; an older one is rebuilt, with its pre-migration copy taken
                # outside the state directory (a snapshot never lives beside its source).
                migrate_push_ref_type(conn, backup_dir=self.path.parent.parent / "hq-migrations")
                have = {r[1] for r in conn.execute("PRAGMA table_info(devices)").fetchall()}
                for name, decl in _DEVICE_COLUMNS_V2:
                    if name not in have:
                        conn.execute(f"ALTER TABLE devices ADD COLUMN {name} {decl}")
                conn.commit()
            finally:
                conn.close()
        finally:
            os.umask(old_umask)
        for suffix in ("", "-wal", "-shm"):
            p = Path(str(self.path) + suffix)
            if p.exists():
                os.chmod(p, 0o600)
        self._initialised = True

    @contextmanager
    def _conn(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        self._init()
        old_umask = os.umask(0o077)
        try:
            conn = sqlite3.connect(self.path, timeout=5.0, isolation_level=None)
        finally:
            os.umask(old_umask)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=5000")
        try:
            if write:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    yield conn
                except BaseException:
                    conn.execute("ROLLBACK")
                    raise
                else:
                    conn.execute("COMMIT")
            else:
                yield conn
        finally:
            conn.close()

    def _bump_revocation_generation(self, conn: sqlite3.Connection) -> None:
        conn.execute(
            "INSERT INTO meta(key, value) VALUES ('revocation_gen', '1') "
            "ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)")

    def install_id(self) -> str:
        """Opaque random id of this connector install (decision records' ``backend_id`` when no
        relay is enrolled). Minted once; never derived from the hostname."""
        with self._conn(write=True) as conn:
            row = conn.execute("SELECT value FROM meta WHERE key = 'install_id'").fetchone()
            if row is not None:
                return row["value"]
            value = secrets.token_urlsafe(16)
            conn.execute("INSERT INTO meta(key, value) VALUES ('install_id', ?)", (value,))
            return value

    def get_meta(self, key: str) -> Optional[str]:
        with self._conn() as conn:
            row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else None

    def push_ref_type_migration_pending(self) -> bool:
        """True while this database still carries the pre-C-6 ``push_events`` ``ref_type`` CHECK.

        C-6: the room legs refuse per event while this is true rather than raising, so the state is
        reported in ``/capabilities`` (``features.rooms``) instead of arriving as silence — no row,
        no badge, and a queue that reads "nothing needs you" while a room waits.
        """
        from .schema import migration_pending
        with self._conn() as conn:
            return migration_pending(conn)

    def wait_rooms_present(self) -> bool:
        """C-6: whether the link table exists.

        Read together with the ref_type migration by ``rooms_status()``, because a hook that is
        registered but cannot write its link is a leg whose surface is blind — the failure arrives
        through a swallowed exception, so it is reported as state rather than inferred.
        """
        from .schema import wait_rooms_present
        with self._conn() as conn:
            return wait_rooms_present(conn)

    def set_meta(self, key: str, value: Optional[str]) -> None:
        with self._conn(write=True) as conn:
            if value is None:
                conn.execute("DELETE FROM meta WHERE key = ?", (key,))
            else:
                conn.execute("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET"
                             " value = excluded.value", (key, value))

    def revocation_generation(self) -> int:
        with self._conn() as conn:
            row = conn.execute("SELECT value FROM meta WHERE key = 'revocation_gen'").fetchone()
        return int(row["value"]) if row else 0

    # ---- pairings -----------------------------------------------------------------------

    def create_pairing(
        self, *, label: str = "", profile: str = "", created_by: str = "", ttl_s: int = PAIRING_TTL_S,
        require_confirm: bool = True, now: Optional[int] = None,
    ) -> NewPairing:
        if not 30 <= ttl_s <= PAIRING_TTL_S:
            raise ValueError(f"pairing TTL must be between 30 and {PAIRING_TTL_S} seconds")
        now = int(time.time()) if now is None else now
        secret = b64url_encode(secrets.token_bytes(PAIRING_SECRET_BYTES))
        short_code = _crockford(SHORT_CODE_CHARS)
        with self._conn(write=True) as conn:
            self._expire_pairings(conn, now)
            for _ in range(10):
                pid = _crockford(PAIRING_ID_CHARS)
                if conn.execute("SELECT 1 FROM pairings WHERE id = ?", (pid,)).fetchone() is None:
                    break
            else:  # pragma: no cover - 40-bit id space
                raise RuntimeError("could not allocate a pairing id")
            conn.execute(
                "INSERT INTO pairings (id, secret, short_code, label, profile, created_by, created_at,"
                " expires_at, state, require_confirm) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)",
                (pid, secret, short_code, label, profile, created_by, now, now + ttl_s,
                 1 if require_confirm else 0))
            row = conn.execute("SELECT * FROM pairings WHERE id = ?", (pid,)).fetchone()
        return NewPairing(pairing=_row_pairing(row), secret=secret, short_code=short_code)

    def get_pairing(self, pairing_id: str) -> Optional[Pairing]:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM pairings WHERE id = ?", (pairing_id,)).fetchone()
        return _row_pairing(row) if row else None

    def cancel_pairing(self, pairing_id: str) -> bool:
        with self._conn(write=True) as conn:
            cur = conn.execute(
                "UPDATE pairings SET state = 'cancelled', secret = NULL, short_code = NULL "
                "WHERE id = ? AND state = 'open'", (pairing_id,))
            return cur.rowcount == 1

    def _expire_pairings(self, conn: sqlite3.Connection, now: int) -> None:
        # Wipe secrets of anything no longer redeemable; keep the row for the audit trail.
        conn.execute(
            "UPDATE pairings SET secret = NULL, short_code = NULL "
            "WHERE secret IS NOT NULL AND (state != 'open' OR expires_at <= ?)", (now,))

    def redeem(
        self, *, pairing_id: str, key: DeviceKey, reported_name: str, mac_ok, now: Optional[int] = None,
    ) -> tuple[Device, Pairing]:
        """Atomically redeem an open pairing.

        ``mac_ok(secret, short_code) -> bool`` checks the client's MAC against the stored keys.
        A failed MAC counts towards ``PAIR_MAX_FAILURES``; the 5th failure invalidates the pairing.
        """
        now = int(time.time()) if now is None else now
        failed = False
        with self._conn(write=True) as conn:
            self._expire_pairings(conn, now)
            row = conn.execute("SELECT * FROM pairings WHERE id = ?", (pairing_id,)).fetchone()
            if row is None or row["state"] != "open" or row["expires_at"] <= now or row["secret"] is None:
                raise RedeemError("pairing_unavailable", 410)
            if not mac_ok(row["secret"], row["short_code"]):
                failures = row["failures"] + 1
                if failures >= PAIR_MAX_FAILURES:
                    conn.execute(
                        "UPDATE pairings SET failures = ?, state = 'invalidated', secret = NULL,"
                        " short_code = NULL WHERE id = ?", (failures, pairing_id))
                else:
                    conn.execute("UPDATE pairings SET failures = ? WHERE id = ?", (failures, pairing_id))
                failed = True
            else:
                thumb = key.thumbprint
                existing = conn.execute(
                    "SELECT id, status FROM devices WHERE thumbprint = ?", (thumb,)).fetchone()
                if existing is not None:
                    raise RedeemError("key_already_registered", 409)
                device_id = "d_" + secrets.token_urlsafe(9)
                label = row["label"] or reported_name
                status = "pending" if row["require_confirm"] else "active"
                # R-1: a direct-active insert (require_confirmation: false) carries its owner in the
                # same statement; a pending device has none until confirm_device approves it.
                owner_id = _owner_for_activation(conn, row) if status == "active" else ""
                conn.execute(
                    "INSERT INTO devices (id, label, reported_name, profile, jwk_x, jwk_y, thumbprint,"
                    " status, pairing_id, created_at, confirmed_at, owner_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (device_id, label, reported_name, row["profile"], key.x, key.y, thumb, status,
                     pairing_id, now, None if status == "pending" else now, owner_id))
                conn.execute(
                    "UPDATE pairings SET state = 'redeemed', secret = NULL, short_code = NULL,"
                    " device_id = ? WHERE id = ?", (device_id, pairing_id))
                if status == "active":
                    _security_event(conn, "device_paired", device_id, now)
                drow = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
                prow = conn.execute("SELECT * FROM pairings WHERE id = ?", (pairing_id,)).fetchone()
                return _row_device(drow), _row_pairing(prow)
        if failed:
            raise RedeemError("bad_mac", 401)
        raise AssertionError("unreachable")  # pragma: no cover

    def confirm_device(self, device_id: str, *, approve: bool, by: str, now: Optional[int] = None) -> Device:
        """Issuing-surface confirmation (B.2.3 step 4; ``hermes hq devices confirm`` and the
        operator dashboard). Deny revokes the pending device.

        Visa devices (C-V2, SR-41/SR-43): ops may confirm only a device whose approver is ``ops``
        (an owner phone while the tenant has no active owner phone), and only while that is still
        true. Every other Visa device needs an owner device's signed approval (``confirm_by_owner``).
        Deny is always allowed."""
        now = int(time.time()) if now is None else now
        with self._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
            if row is None:
                raise KeyError(device_id)
            if row["status"] != "pending":
                raise ValueError(f"device is {row['status']}, not pending")
            device = _row_device(row)
            if device.confirm_deadline() <= now:
                approve = False
            if approve and device.via_visa:
                if device.approver != "ops":
                    raise ValueError("this phone must be approved from an owner phone in HQ (SR-41); "
                                     "ops cannot confirm it")
                if _active_owner_exists(conn, device.visa_org):
                    raise ValueError("an owner phone is already active on this tenant; approve this phone "
                                     "from it in HQ (SR-41)")
            if approve:
                pairing = conn.execute("SELECT * FROM pairings WHERE id = ?", (row["pairing_id"],)).fetchone()
                conn.execute(  # R-1: owner set in the same statement as status = 'active'
                    "UPDATE devices SET status = 'active', confirmed_at = ?, owner_id = ?, approved_by = ?,"
                    " approval_challenge = '' WHERE id = ?",
                    (now, _owner_for_activation(conn, pairing), by[:128], device_id))
                _security_event(conn, "device_paired", device_id, now)
            else:
                self._revoke_locked(conn, device_id, by=by, reason="confirmation_denied", now=now)
            return _row_device(conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone())

    # ---- Visa pairing (HQ D11 C-V2; pairing.md section 10) ---------------------------------

    def create_visa_challenge(self, *, jkt: str, now: Optional[int] = None) -> tuple[bytes, int]:
        """Mint a single-use registration challenge bound to ``jkt`` (SR-38). Returns the raw
        challenge (sent once, to the phone) and its expiry; only its SHA-256 is stored."""
        now = int(time.time()) if now is None else now
        with self._conn(write=True) as conn:
            conn.execute("DELETE FROM visa_challenges WHERE expires_at <= ?", (now - VISA_CHALLENGE_TTL_S,))
            open_n = conn.execute(
                "SELECT COUNT(*) FROM visa_challenges WHERE used_at IS NULL AND expires_at > ?", (now,)).fetchone()[0]
            if open_n >= VISA_OPEN_CHALLENGES_MAX:
                raise RedeemError("rate_limited", 429)
            challenge = secrets.token_bytes(VISA_CHALLENGE_BYTES)
            expires = now + VISA_CHALLENGE_TTL_S
            conn.execute("INSERT INTO visa_challenges (id, jkt, created_at, expires_at) VALUES (?, ?, ?, ?)",
                         (_challenge_id(challenge), jkt, now, expires))
        return challenge, expires

    def consume_visa_challenge(self, challenge: bytes, *, jkt: str, now: Optional[int] = None) -> None:
        """Burn ``challenge`` (first use wins, whatever happens next). Raises ``RedeemError``
        when it is unknown, used, expired or was minted for another key."""
        now = int(time.time()) if now is None else now
        with self._conn(write=True) as conn:
            cid = _challenge_id(challenge)
            row = conn.execute("SELECT * FROM visa_challenges WHERE id = ?", (cid,)).fetchone()
            if row is None or row["used_at"] is not None or row["expires_at"] <= now:
                raise RedeemError("challenge_unavailable", 410)
            conn.execute("UPDATE visa_challenges SET used_at = ? WHERE id = ?", (now, cid))
            same_key = hmac.compare_digest(row["jkt"].encode(), jkt.encode())
        if not same_key:  # raised after COMMIT: a challenge presented with another key stays burned
            raise RedeemError("challenge_key_mismatch", 401)

    def register_visa_device(
        self, *, key: DeviceKey, approval_key: DeviceKey, name: str, role: str, visa_sub: str, visa_org: str,
        email: Optional[str], visa_name: Optional[str], now: Optional[int] = None,
    ) -> Device:
        """Create a PENDING device from a verified Visa registration (SR-41, Q-3a).

        * owner, and the tenant has no active owner device: approver ``ops`` (first owner phone),
          30 min window, confirmed with ``hermes hq devices confirm`` after a voice check;
        * owner when an owner device is active, staff, viewer (the Support seat included):
          approver ``owner``, 10 min window, confirmed by ``confirm_by_owner``.
        An owner phone on a tenant that HAD an owner device but has none active is a recovery
        (72 h delay, AC-104), which this version refuses rather than half-implements."""
        now = int(time.time()) if now is None else now
        if role not in ("owner", "staff", "viewer"):
            raise RedeemError("role", 403)
        thumb = key.thumbprint
        if thumb == approval_key.thumbprint:
            raise RedeemError("approval_key_reused", 400)
        with self._conn(write=True) as conn:
            for k in (key, approval_key):  # neither key may already be any device's key, of either kind
                if conn.execute("SELECT 1 FROM devices WHERE (jwk_x = ? AND jwk_y = ?) OR (approval_x = ? AND "
                                "approval_y = ?)", (k.x, k.y, k.x, k.y)).fetchone():
                    raise RedeemError("key_already_registered", 409)
            pending = conn.execute(
                "SELECT COUNT(*) FROM devices WHERE status = 'pending' AND visa_sub != '' AND pending_until > ?",
                (now,)).fetchone()[0]
            if pending >= VISA_PENDING_MAX:
                raise RedeemError("too_many_pending", 429)
            owner_active = _active_owner_exists(conn, visa_org)
            if role == "owner" and not owner_active:
                had_owner = conn.execute(
                    "SELECT 1 FROM devices WHERE role = 'owner' AND visa_org = ? AND confirmed_at IS NOT NULL",
                    (visa_org,)).fetchone()
                if had_owner:
                    raise RedeemError("owner_recovery_unsupported", 409)
                approver, window, challenge = "ops", OPS_CONFIRM_WINDOW_S, ""
            elif not owner_active:
                raise RedeemError("owner_not_enrolled", 409)
            else:
                approver, window = "owner", OWNER_APPROVAL_WINDOW_S
                challenge = b64url_encode(secrets.token_bytes(32))
            from .names import is_valid_name
            shown = visa_name if isinstance(visa_name, str) and is_valid_name(visa_name) else ""
            device_id = "d_" + secrets.token_urlsafe(9)
            conn.execute(
                "INSERT INTO devices (id, label, reported_name, profile, jwk_x, jwk_y, thumbprint, status,"
                " pairing_id, created_at, role, visa_sub, visa_org, membership_checked_at, approval_x,"
                " approval_y, approver, pending_until, approval_challenge, visa_email, visa_name)"
                " VALUES (?,?,?,'',?,?,?,'pending','',?,?,?,?,?,?,?,?,?,?,?,?)",
                (device_id, name, name, key.x, key.y, thumb, now, role, visa_sub, visa_org, now,
                 approval_key.x, approval_key.y, approver, now + window, challenge, mask_email(email), shown))
            return _row_device(conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone())

    def confirm_by_owner(
        self, device_id: str, *, approver_device_id: str, decision: str, challenge: str, signature: str,
        origin: str, visa_org: str, now: Optional[int] = None,
    ) -> tuple[Device, Device]:
        """SR-41: an active owner device approves or denies a pending Visa device with a Class 3
        approval-key signature over ``approvals.approval_message``. Returns ``(device, approver)``.
        Raises ``RedeemError`` with a client-safe code."""
        from .approvals import approval_message, verify_approval
        now = int(time.time()) if now is None else now
        if decision not in ("approve", "deny"):
            raise RedeemError("invalid_request", 400)
        with self._conn(write=True) as conn:
            arow = conn.execute("SELECT * FROM devices WHERE id = ?", (approver_device_id,)).fetchone()
            approver = _row_device(arow) if arow else None
            if (approver is None or approver.status != "active" or approver.role != "owner"
                    or approver.approval_key is None or approver.visa_org != visa_org):
                raise RedeemError("role", 403)
            row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
            if row is None:
                raise RedeemError("unknown_device", 404)
            device = _row_device(row)
            if device.id == approver.id or device.status != "pending" or device.approver != "owner" \
                    or device.visa_org != visa_org:
                raise RedeemError("not_awaiting_owner", 409)
            if not isinstance(challenge, str) or not device.approval_challenge or not hmac.compare_digest(
                    challenge.encode(), device.approval_challenge.encode()):
                raise RedeemError("challenge_mismatch", 409)
            message = approval_message(
                origin=origin, approver_device_id=approver.id, device_id=device.id, jkt=device.key.thumbprint,
                visa_sub=device.visa_sub, role=device.role, challenge=device.approval_challenge, decision=decision)
            if not verify_approval(approver.approval_key, message, signature):
                raise RedeemError("bad_signature", 401)
            expired = device.confirm_deadline() <= now
            if decision == "approve" and not expired:
                conn.execute(  # R-1: owner set in the same statement as status = 'active'
                    "UPDATE devices SET status = 'active', confirmed_at = ?, owner_id = ?, approved_by = ?,"
                    " approval_challenge = '' WHERE id = ?",
                    (now, _owner_for_activation(conn, None), approver.id, device.id))
                _security_event(conn, "device_paired", device.id, now)
            else:
                self._revoke_locked(conn, device.id, by=approver.id, now=now,
                                    reason="approval_expired" if expired else "owner_denied")
            out = _row_device(conn.execute("SELECT * FROM devices WHERE id = ?", (device.id,)).fetchone())
        if decision == "approve" and expired:
            raise RedeemError("request_expired", 410)
        return out, approver

    # ---- devices ------------------------------------------------------------------------

    def get_device(self, device_id: str) -> Optional[Device]:
        with self._conn() as conn:
            row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
        return _row_device(row) if row else None

    def list_devices(self, *, include_revoked: bool = False) -> list[Device]:
        sql = "SELECT * FROM devices"
        if not include_revoked:
            sql += " WHERE status != 'revoked'"
        sql += " ORDER BY created_at, id"
        with self._conn() as conn:
            return [_row_device(r) for r in conn.execute(sql).fetchall()]

    def _revoke_locked(self, conn: sqlite3.Connection, device_id: str, *, by: str, reason: str,
                       now: int) -> None:
        """THE revoke writer. Every path that marks a device revoked calls this, inside its own
        transaction, so the consequences cannot lag the status flip.

        A revoke is not one column. It is a status we can no longer authenticate plus the things
        that must stop the moment we stop authenticating: the generation bump the cross-process
        socket watcher polls (SR-7), the push registration and the tombstone that asks the relay to
        forget the token, the media ids (M1, SR-M-12), and the content-free `device_revoked` event.

        The push half is the one that used to be missing on two of the three routes into a revoked
        status (deny-by-operator and deny-by-owner). A registration that outlives its device keeps
        the phone on the distribution list, and a relay drop only happens when the relay says
        "pruned" — which it only says when we send. So the leak was not "the row is stale", it was
        "the device we can no longer authenticate is still woken".
        """
        conn.execute(
            "UPDATE devices SET status = 'revoked', revoked_at = ?, revoked_by = ?, revoke_reason = ?,"
            " approval_challenge = '' WHERE id = ?", (now, by[:128], reason, device_id))
        self._bump_revocation_generation(conn)
        from .push import remove_in_txn  # C2: same transaction, no registration outlives its device
        remove_in_txn(conn, device_id, now)
        conn.execute("DELETE FROM media WHERE device_id = ?", (device_id,))
        _security_event(conn, "device_revoked", device_id, now)

    def revoke_device(self, device_id: str, *, by: str, reason: str = "revoked",
                      now: Optional[int] = None) -> Optional[Device]:
        """Revoke; returns the device, or None when unknown. Idempotent for revoked devices."""
        now = int(time.time()) if now is None else now
        with self._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone()
            if row is None:
                return None
            if row["status"] != "revoked":
                self._revoke_locked(conn, device_id, by=by, reason=reason, now=now)
            return _row_device(conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone())

    def rename_device(self, device_id: str, label: str) -> Optional[Device]:
        with self._conn(write=True) as conn:
            cur = conn.execute("UPDATE devices SET label = ? WHERE id = ?", (label, device_id))
            if cur.rowcount != 1:
                return None
            return _row_device(conn.execute("SELECT * FROM devices WHERE id = ?", (device_id,)).fetchone())

    def revoked_since(self, since: int) -> list[str]:
        with self._conn() as conn:
            rows = conn.execute(
                "SELECT id FROM devices WHERE status = 'revoked' AND revoked_at >= ?", (since,)).fetchall()
        return [r["id"] for r in rows]

    def touch(self, device: Device, now: int) -> None:
        if device.last_seen is not None and now - device.last_seen < _LAST_SEEN_WRITE_INTERVAL_S:
            return
        with self._conn(write=True) as conn:
            conn.execute("UPDATE devices SET last_seen = ? WHERE id = ?", (now, device.id))

    # ---- jti replay cache -----------------------------------------------------------------

    def consume_jti(self, sub: str, jti: str, *, token_exp: int, now: Optional[int] = None) -> bool:
        """Record ``jti`` for ``sub``; False when it was already seen (replay). Entries are kept
        for at least ``JTI_RETENTION_MIN_S`` and past the token's skew-extended expiry."""
        now = int(time.time()) if now is None else now
        keep_until = max(now + JTI_RETENTION_MIN_S, token_exp + JTI_RETENTION_MIN_S)
        with self._conn(write=True) as conn:
            conn.execute("DELETE FROM jti_seen WHERE expires_at < ?", (now,))
            cur = conn.execute(
                "INSERT OR IGNORE INTO jti_seen (sub, jti, expires_at) VALUES (?, ?, ?)",
                (sub, jti, keep_until))
            return cur.rowcount == 1
