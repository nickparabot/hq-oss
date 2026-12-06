"""Store operations for the connect flow (E3). Same rules as store.py: every tenant-facing lookup
is scoped by the caller's tenant, a foreign id and an unknown id are the same `None`, and secrets
are stored as hashes (tickets, attempt cookies, OIDC state, challenges, jti).

Attempt states (spike §5, SR-C5):
  started   -> ticket minted, not opened yet
  visa      -> ticket burned in the tab, attempt cookie set, Visa owner check in progress
  owner_ok  -> Visa said "owner of this tenant"; the tab went on to Composio
  done      -> complete_auth matched; a connection row exists
  failed    -> refused (reason recorded, metadata only); the pending Composio account is deleted
The Composio link URL is kept only until the tab is sent to it (owner_ok), then cleared.
  expired   -> passed its deadline (never later than link()'s expires_at, 10 min)
  completing -> complete_auth in flight (claimed atomically, so only one verifier hit redeems)
Only `started`, `visa`, `owner_ok` and `completing` before `expires_at` are live.
"""

from __future__ import annotations

import hashlib
import secrets
import sqlite3
from dataclasses import dataclass
from typing import Optional

from .devicejws import DeviceKey, b64url_encode
from .identity import check_profile, new_id
from .store import Store, StoreError, Tenant

LIVE = ("started", "visa", "owner_ok", "completing")
MAX_ATTEMPT_S = 600  # spike §12.3: link() lives 10 minutes
CHALLENGE_TTL_S = 120
MAX_OUTSTANDING_CHALLENGES = 5000
TOOLKIT_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_"


def h(value: str | bytes) -> bytes:
    raw = value.encode() if isinstance(value, str) else value
    return hashlib.sha256(raw).digest()


def sub_hash(sub: str) -> str:
    """Visa user ids are stored as a hash: the broker needs equality, not the id."""
    return hashlib.sha256(b"hqc-visa-sub/v1\x00" + sub.encode()).hexdigest()[:32]


def check_toolkit(slug: str) -> str:
    if not (2 <= len(slug) <= 64) or not slug[0].isalpha() or set(slug) - set(TOOLKIT_CHARS):
        raise ValueError("toolkit slug: 2-64 chars of a-z, 0-9 and '_', starting with a letter")
    return slug


@dataclass(frozen=True)
class CatalogueEntry:
    toolkit: str
    auth_config_id: str
    auth_kind: str


@dataclass(frozen=True)
class Device:
    device_key_id: str
    tenant_id: str
    key: DeviceKey
    revoked: bool


@dataclass(frozen=True)
class Attempt:
    attempt_id: str
    tenant_id: str
    toolkit: str
    origin: str
    composio_account_id: Optional[str]
    redirect_url: Optional[str]
    status: str
    expires_at: int
    pkce_verifier: Optional[str]
    oidc_nonce: Optional[str]
    silent_tried: bool
    state_hash: Optional[bytes]


@dataclass(frozen=True)
class Connection:
    connection_id: str
    tenant_id: str
    toolkit: str
    composio_account_id: str
    status: str
    label: Optional[str]
    created_at: int


_ATTEMPT_COLS = ("attempt_id, tenant_id, toolkit, origin, composio_account_id, redirect_url, "
                 "status, expires_at, pkce_verifier, oidc_nonce, silent_tried, state_hash")


def _attempt(row) -> Attempt:
    a = list(row)
    a[10] = bool(a[10])
    return Attempt(*a)


class ConnectStore:
    def __init__(self, store: Store) -> None:
        self.s = store

    @property
    def _db(self) -> sqlite3.Connection:
        return self.s._db

    def _now(self) -> int:
        return self.s._now()

    def security(self, kind: str, tenant_id: str | None, detail: str | None = None) -> None:
        """A security event: an Activity row `security.<kind>`, metadata only (SR-C22)."""
        with self.s._tx():
            self.s._activity(f"security.{kind}", tenant_id, None, detail)

    def activity(self, kind: str, tenant_id: str | None, detail: str | None = None) -> None:
        with self.s._tx():
            self.s._activity(kind, tenant_id, None, detail)

    # -- catalogue and allow-lists (ops) ----------------------------------------------------

    def catalogue_set(self, toolkit: str, auth_config_id: str, auth_kind: str) -> None:
        check_toolkit(toolkit)
        if auth_kind not in ("managed", "custom"):
            raise StoreError("auth kind is managed or custom")
        if not (auth_config_id.startswith("ac_") and 4 < len(auth_config_id) <= 67
                and auth_config_id[3:].replace("_", "").replace("-", "").isalnum()):
            raise StoreError("not a Composio auth config id (ac_...)")
        with self.s._tx():
            self._db.execute(
                "INSERT INTO catalogue (toolkit, auth_config_id, auth_kind, updated_at) "
                "VALUES (?, ?, ?, ?) ON CONFLICT(toolkit) DO UPDATE SET "
                "auth_config_id = excluded.auth_config_id, auth_kind = excluded.auth_kind, "
                "updated_at = excluded.updated_at",
                (toolkit, auth_config_id, auth_kind, self._now()))
            self.s._activity("catalogue.set", None, None, toolkit)

    def catalogue(self, toolkit: str) -> CatalogueEntry | None:
        with self.s._lock:
            row = self._db.execute(
                "SELECT toolkit, auth_config_id, auth_kind FROM catalogue WHERE toolkit = ?",
                (toolkit,)).fetchone()
        return CatalogueEntry(*row) if row else None

    def catalogue_all(self) -> list[CatalogueEntry]:
        with self.s._lock:
            rows = self._db.execute(
                "SELECT toolkit, auth_config_id, auth_kind FROM catalogue ORDER BY toolkit"
            ).fetchall()
        return [CatalogueEntry(*r) for r in rows]

    def allow_toolkit(self, slug: str, profile: str, toolkit: str, allow: bool = True) -> bool:
        check_profile(profile)
        check_toolkit(toolkit)
        t = self.s._need_tenant(slug)
        with self.s._tx():
            row = self._db.execute("SELECT profile_id FROM profiles WHERE tenant_id = ? AND name = ?",
                                   (t.tenant_id, profile)).fetchone()
            if row is None:
                raise StoreError(f"no profile {slug}/{profile}; use `hqc profile-token` first")
            if allow:
                cur = self._db.execute(
                    "INSERT OR IGNORE INTO profile_toolkits (profile_id, tenant_id, toolkit, "
                    "created_at) VALUES (?, ?, ?, ?)", (row[0], t.tenant_id, toolkit, self._now()))
            else:
                cur = self._db.execute(
                    "DELETE FROM profile_toolkits WHERE profile_id = ? AND toolkit = ?",
                    (row[0], toolkit))
            if cur.rowcount:
                self.s._activity("toolkit.allow" if allow else "toolkit.deny", t.tenant_id, row[0],
                                 toolkit)
        return cur.rowcount == 1

    def tenant_toolkits(self, tenant_id: str) -> list[str]:
        """Toolkits some active profile of the tenant may use, that the catalogue can connect."""
        with self.s._lock:
            rows = self._db.execute(
                "SELECT DISTINCT pt.toolkit FROM profile_toolkits pt "
                "JOIN profiles p ON p.profile_id = pt.profile_id "
                "JOIN catalogue c ON c.toolkit = pt.toolkit "
                "WHERE pt.tenant_id = ? AND p.status = 'active' ORDER BY pt.toolkit",
                (tenant_id,)).fetchall()
        return [r[0] for r in rows]

    # -- tenants ----------------------------------------------------------------------------

    def tenant_by_org(self, org_id: str) -> Tenant | None:
        with self.s._lock:
            row = self._db.execute(
                "SELECT tenant_id, slug, visa_org_id, user_id, status, created_at FROM tenants "
                "WHERE visa_org_id = ?", (org_id,)).fetchone()
        return Tenant(*row) if row else None

    def tenant_by_id(self, tenant_id: str) -> Tenant | None:
        with self.s._lock:
            row = self._db.execute(
                "SELECT tenant_id, slug, visa_org_id, user_id, status, created_at FROM tenants "
                "WHERE tenant_id = ?", (tenant_id,)).fetchone()
        return Tenant(*row) if row else None

    # -- challenges and replay cache --------------------------------------------------------

    def mint_challenge(self) -> str | None:
        """32 random bytes, base64url. None when too many are outstanding (rate limit)."""
        now = self._now()
        chal = b64url_encode(secrets.token_bytes(32))
        with self.s._tx():
            self._db.execute("DELETE FROM challenges WHERE expires_at <= ?", (now,))
            (n,) = self._db.execute("SELECT COUNT(*) FROM challenges").fetchone()
            if n >= MAX_OUTSTANDING_CHALLENGES:
                return None
            self._db.execute("INSERT INTO challenges (challenge_hash, expires_at) VALUES (?, ?)",
                             (h(chal), now + CHALLENGE_TTL_S))
        return chal

    def burn_challenge(self, chal: str) -> bool:
        with self.s._tx():
            cur = self._db.execute(
                "DELETE FROM challenges WHERE challenge_hash = ? AND expires_at > ?",
                (h(chal), self._now()))
        return cur.rowcount == 1

    def consume_jti(self, ns: str, jti: str, exp: int) -> bool:
        """False if (ns, jti) was seen before (a replay). Kept until the token's own expiry."""
        now = self._now()
        with self.s._tx():
            self._db.execute("DELETE FROM seen_jti WHERE expires_at < ?", (now - 60,))
            try:
                self._db.execute("INSERT INTO seen_jti (ns, jti_hash, expires_at) VALUES (?, ?, ?)",
                                 (ns, h(jti), max(exp, now) + 60))
            except sqlite3.IntegrityError:
                return False
        return True

    # -- devices (SR-C13 option a) ----------------------------------------------------------

    def enrol_device(self, tenant_id: str, key: DeviceKey, visa_sub: str) -> str | None:
        """None if this key is already enrolled anywhere (a key belongs to one device)."""
        dk = new_id("dk")
        with self.s._tx():
            try:
                self._db.execute(
                    "INSERT INTO device_keys (device_key_id, tenant_id, public_key, created_at, jkt, "
                    "visa_sub_hash) VALUES (?, ?, ?, ?, ?, ?)",
                    (dk, tenant_id, key.to_json(), self._now(), key.thumbprint, sub_hash(visa_sub)))
            except sqlite3.IntegrityError:
                return None
            self.s._activity("device.enrol", tenant_id, None, dk)
        return dk

    def device(self, device_key_id: str) -> Device | None:
        import json

        with self.s._lock:
            row = self._db.execute(
                "SELECT d.device_key_id, d.tenant_id, d.public_key, d.revoked_at FROM device_keys d "
                "JOIN tenants t ON t.tenant_id = d.tenant_id "
                "WHERE d.device_key_id = ? AND t.status != 'offboarded'",
                (device_key_id,)).fetchone()
        if not row:
            return None
        jwk = json.loads(row[2])
        return Device(row[0], row[1], DeviceKey(jwk["x"], jwk["y"]), row[3] is not None)

    def devices(self, slug: str) -> list[tuple[str, int, int | None]]:
        t = self.s.tenant(slug)
        if t is None:
            raise StoreError(f"no tenant {slug!r}")
        with self.s._lock:
            return self._db.execute(
                "SELECT device_key_id, created_at, revoked_at FROM device_keys WHERE tenant_id = ? "
                "ORDER BY created_at", (t.tenant_id,)).fetchall()

    def revoke_device(self, slug: str, device_key_id: str) -> bool:
        t = self.s.tenant(slug)
        if t is None:
            raise StoreError(f"no tenant {slug!r}")
        with self.s._tx():
            cur = self._db.execute(
                "UPDATE device_keys SET revoked_at = ? WHERE device_key_id = ? AND tenant_id = ? "
                "AND revoked_at IS NULL", (self._now(), device_key_id, t.tenant_id))
            if cur.rowcount:
                self.s._activity("device.revoke", t.tenant_id, None, device_key_id)
        return cur.rowcount == 1

    # -- attempts ---------------------------------------------------------------------------

    def expire_attempts(self) -> list[tuple[str, str | None]]:
        """Mark live attempts past their deadline expired. Returns (tenant_id, ca) to clean up."""
        now = self._now()
        with self.s._tx():
            rows = self._db.execute(
                f"SELECT attempt_id, tenant_id, composio_account_id FROM connect_attempts "
                f"WHERE status IN {LIVE} AND expires_at <= ?", (now,)).fetchall()
            for attempt_id, tenant_id, _ in rows:
                self._db.execute(
                    "UPDATE connect_attempts SET status = 'expired', pkce_verifier = NULL, "
                    "redirect_url = NULL, updated_at = ? WHERE attempt_id = ?", (now, attempt_id))
                self.s._activity("connect.expired", tenant_id, None, attempt_id)
        return [(t, ca) for _, t, ca in rows]

    def live_attempt(self, tenant_id: str, toolkit: str) -> str | None:
        with self.s._lock:
            row = self._db.execute(
                f"SELECT attempt_id FROM connect_attempts WHERE tenant_id = ? AND toolkit = ? "
                f"AND status IN {LIVE} AND expires_at > ?",
                (tenant_id, toolkit, self._now())).fetchone()
        return row[0] if row else None

    def create_attempt(self, *, tenant_id: str, toolkit: str, origin: str,
                       device_key_id: str | None, composio_account_id: str, redirect_url: str,
                       expires_at: int) -> tuple[str, str]:
        """Returns (attempt_id, ticket). The ticket is shown once and stored as a hash."""
        now = self._now()
        attempt_id = new_id("at")
        ticket = b64url_encode(secrets.token_bytes(32))
        with self.s._tx():
            if self._db.execute(
                    f"SELECT 1 FROM connect_attempts WHERE tenant_id = ? AND toolkit = ? "
                    f"AND status IN {LIVE} AND expires_at > ?", (tenant_id, toolkit, now)
            ).fetchone():
                raise StoreError("an attempt is already live for this app")
            self._db.execute(
                "INSERT INTO connect_attempts (attempt_id, tenant_id, toolkit, composio_account_id, "
                "ticket_hash, status, created_at, expires_at, origin, device_key_id, redirect_url, "
                "updated_at) VALUES (?, ?, ?, ?, ?, 'started', ?, ?, ?, ?, ?, ?)",
                (attempt_id, tenant_id, toolkit, composio_account_id, h(ticket), now,
                 min(expires_at, now + MAX_ATTEMPT_S), origin, device_key_id, redirect_url, now))
            self.s._activity("connect.start", tenant_id, None, f"{toolkit} {attempt_id} {origin}")
        return attempt_id, ticket

    def open_ticket(self, ticket: str, *, cookie: str, state: str, pkce_verifier: str,
                    oidc_nonce: str) -> Attempt | None:
        """Burn the one-time ticket (spike §12.3: the broker's ticket is what makes the reusable
        Composio link single-use). None for unknown, used or expired."""
        now = self._now()
        with self.s._tx():
            row = self._db.execute(
                f"SELECT {_ATTEMPT_COLS} FROM connect_attempts WHERE ticket_hash = ? "
                f"AND status = 'started' AND expires_at > ?", (h(ticket), now)).fetchone()
            if row is None:
                return None
            self._db.execute(
                "UPDATE connect_attempts SET status = 'visa', ticket_hash = NULL, nonce_hash = ?, "
                "state_hash = ?, pkce_verifier = ?, oidc_nonce = ?, updated_at = ? "
                "WHERE attempt_id = ?",
                (h(cookie), h(state), pkce_verifier, oidc_nonce, now, row[0]))
            self.s._activity("connect.tab_opened", row[1], None, row[0])
        return self.attempt(row[0])

    def attempt(self, attempt_id: str) -> Attempt | None:
        with self.s._lock:
            row = self._db.execute(f"SELECT {_ATTEMPT_COLS} FROM connect_attempts "
                                   f"WHERE attempt_id = ?", (attempt_id,)).fetchone()
        return _attempt(row) if row else None

    def attempt_by_cookie(self, cookie: str) -> Attempt | None:
        with self.s._lock:
            row = self._db.execute(f"SELECT {_ATTEMPT_COLS} FROM connect_attempts "
                                   f"WHERE nonce_hash = ?", (h(cookie),)).fetchone()
        return _attempt(row) if row else None

    def attempt_for_tenant(self, tenant_id: str, attempt_id: str) -> Attempt | None:
        a = self.attempt(attempt_id)
        return a if a is not None and a.tenant_id == tenant_id else None

    def rearm_login(self, attempt_id: str, *, state: str, pkce_verifier: str) -> None:
        """After `login_required` on the silent try: one interactive try, new state and PKCE."""
        with self.s._tx():
            self._db.execute(
                "UPDATE connect_attempts SET silent_tried = 1, state_hash = ?, pkce_verifier = ?, "
                "updated_at = ? WHERE attempt_id = ? AND status = 'visa'",
                (h(state), pkce_verifier, self._now(), attempt_id))

    def owner_ok(self, attempt_id: str, visa_sub: str) -> bool:
        with self.s._tx():
            cur = self._db.execute(
                "UPDATE connect_attempts SET status = 'owner_ok', owner_sub_hash = ?, "
                "pkce_verifier = NULL, state_hash = NULL, redirect_url = NULL, updated_at = ? "
                "WHERE attempt_id = ? AND status = 'visa' AND expires_at > ?",
                (sub_hash(visa_sub), self._now(), attempt_id, self._now()))
            if cur.rowcount:
                a = self._db.execute("SELECT tenant_id FROM connect_attempts WHERE attempt_id = ?",
                                     (attempt_id,)).fetchone()
                self.s._activity("connect.owner_ok", a[0], None, attempt_id)
        return cur.rowcount == 1

    def claim_for_completion(self, attempt_id: str) -> bool:
        """owner_ok -> completing, atomically, so two verifier hits can't both redeem."""
        with self.s._tx():
            cur = self._db.execute(
                "UPDATE connect_attempts SET status = 'completing', updated_at = ? "
                "WHERE attempt_id = ? AND status = 'owner_ok' AND expires_at > ?",
                (self._now(), attempt_id, self._now()))
        return cur.rowcount == 1

    def fail(self, attempt_id: str, reason: str) -> None:
        with self.s._tx():
            row = self._db.execute(
                "SELECT tenant_id, status FROM connect_attempts WHERE attempt_id = ?",
                (attempt_id,)).fetchone()
            if row is None or row[1] in ("done", "failed"):
                return
            self._db.execute(
                "UPDATE connect_attempts SET status = 'failed', reason = ?, pkce_verifier = NULL, "
                "state_hash = NULL, ticket_hash = NULL, redirect_url = NULL, updated_at = ? "
                "WHERE attempt_id = ?",
                (reason, self._now(), attempt_id))
            self.s._activity("connect.failed", row[0], None, f"{attempt_id} {reason}")

    def complete(self, attempt_id: str, auth_kind: str) -> str:
        """completing -> done; insert the connection (status on). Returns the cn_ id."""
        now = self._now()
        cn = new_id("cn")
        with self.s._tx():
            row = self._db.execute(
                "SELECT tenant_id, toolkit, composio_account_id FROM connect_attempts "
                "WHERE attempt_id = ? AND status = 'completing'", (attempt_id,)).fetchone()
            if row is None:
                raise StoreError("attempt is not completing")
            tenant_id, toolkit, ca = row
            self._db.execute(
                "INSERT INTO connections (connection_id, tenant_id, toolkit, composio_account_id, "
                "status, label, created_at, updated_at, auth_kind) VALUES (?, ?, ?, ?, 'on', NULL, "
                "?, ?, ?)", (cn, tenant_id, toolkit, ca, now, now, auth_kind))
            self._db.execute(
                "UPDATE connect_attempts SET status = 'done', connection_id = ?, nonce_hash = NULL, "
                "updated_at = ? WHERE attempt_id = ?", (cn, now, attempt_id))
            self.s._activity("connect.done", tenant_id, None, f"{toolkit} {cn}")
        return cn

    # -- connections ------------------------------------------------------------------------

    def active_connection(self, tenant_id: str, toolkit: str) -> Connection | None:
        with self.s._lock:
            row = self._db.execute(
                "SELECT connection_id, tenant_id, toolkit, composio_account_id, status, label, "
                "created_at FROM connections WHERE tenant_id = ? AND toolkit = ? "
                "AND status != 'disconnected' ORDER BY created_at DESC LIMIT 1",
                (tenant_id, toolkit)).fetchone()
        return Connection(*row) if row else None

    def connection(self, tenant_id: str, connection_id: str) -> Connection | None:
        with self.s._lock:
            row = self._db.execute(
                "SELECT connection_id, tenant_id, toolkit, composio_account_id, status, label, "
                "created_at FROM connections WHERE connection_id = ? AND tenant_id = ?",
                (connection_id, tenant_id)).fetchone()
        return Connection(*row) if row else None

    def connections(self, tenant_id: str) -> list[Connection]:
        with self.s._lock:
            rows = self._db.execute(
                "SELECT connection_id, tenant_id, toolkit, composio_account_id, status, label, "
                "created_at FROM connections WHERE tenant_id = ? ORDER BY created_at",
                (tenant_id,)).fetchall()
        return [Connection(*r) for r in rows]

    def set_connection_status(self, tenant_id: str, connection_id: str, status: str,
                              detail: str | None = None) -> bool:
        with self.s._tx():
            cur = self._db.execute(
                "UPDATE connections SET status = ?, updated_at = ? WHERE connection_id = ? "
                "AND tenant_id = ?", (status, self._now(), connection_id, tenant_id))
            if cur.rowcount:
                self.s._activity(f"connection.{status}", tenant_id, None,
                                 f"{connection_id}" + (f" {detail}" if detail else ""))
        return cur.rowcount == 1
