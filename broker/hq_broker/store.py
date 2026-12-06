"""SQLite store (R-BROKER-1 condition 3: the broker's own database on its own /data volume).

Tenancy rule (SR-C3, SR-C25, AC-6): every row a tenant can reach carries `tenant_id`, and every
tenant-facing read or write takes a `Principal` (resolved from the bearer by `authenticate`) and
filters on it in SQL. A resource id from a request is only ever looked up together with the
principal's tenant (and profile, where the resource is per profile). A miss and a foreign id are the
same `None`, so callers answer 404 for both, with no oracle.

Secrets: bearers are stored as SHA-256 only (identity.bearer_hash). The database never holds the
Composio key, the webhook secret or the user-id key.

Schema changes are numbered migrations (PRAGMA user_version). Never edit a shipped migration; append
a new one. Tables for later slices are created here so parallel slices (E2, E3, E6, E7) don't race
to define them; each later slice owns its table's columns via its own migration.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable

from .identity import (
    bearer_hash,
    check_org_id,
    check_profile,
    check_slug,
    new_bearer,
    new_id,
    USER_ID_RE,
)

MIGRATIONS: list[str] = [
    # 1: E1 skeleton
    """
    CREATE TABLE tenants (
      tenant_id    TEXT PRIMARY KEY,                 -- tn_...
      slug         TEXT NOT NULL UNIQUE,             -- ops handle, e.g. ayandas-salon
      visa_org_id  TEXT NOT NULL UNIQUE,             -- Logto org id (not PII)
      user_id      TEXT NOT NULL UNIQUE,             -- Composio user_id = HMAC(org id) (SR-C4)
      status       TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active', 'paused', 'offboarded')),
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE TABLE profiles (
      profile_id        TEXT PRIMARY KEY,            -- pr_...
      tenant_id         TEXT NOT NULL REFERENCES tenants(tenant_id),
      name              TEXT NOT NULL,               -- Hermes profile, e.g. frontdesk
      bearer_hash       BLOB UNIQUE,                 -- SHA-256 of the bearer; NULL = no bearer
      bearer_issued_at  INTEGER,
      status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
      created_at        INTEGER NOT NULL,
      UNIQUE (tenant_id, name)
    );
    CREATE TABLE settings (
      name   TEXT PRIMARY KEY,
      value  TEXT NOT NULL
    );
    -- E2: one Composio session per (tenant, profile), never returned to a tenant (SR-C3).
    CREATE TABLE composio_sessions (
      profile_id   TEXT PRIMARY KEY REFERENCES profiles(profile_id),
      tenant_id    TEXT NOT NULL REFERENCES tenants(tenant_id),
      session_id   TEXT NOT NULL,                    -- trs_... (broker-side only)
      config_hash  TEXT NOT NULL,                    -- hash of the SessionSpec it was built from
      created_at   INTEGER NOT NULL
    );
    -- E3: connected apps, owned by the tenant (R3, SR-C4).
    CREATE TABLE connections (
      connection_id        TEXT PRIMARY KEY,         -- cn_... (what the phone sees)
      tenant_id            TEXT NOT NULL REFERENCES tenants(tenant_id),
      toolkit              TEXT NOT NULL,
      composio_account_id  TEXT NOT NULL UNIQUE,     -- ca_... (broker-side only)
      status               TEXT NOT NULL,
      label                TEXT,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL
    );
    CREATE INDEX connections_tenant ON connections(tenant_id);
    -- E3: owner device keys enrolled directly phone -> broker (SR-C13 option a).
    CREATE TABLE device_keys (
      device_key_id  TEXT PRIMARY KEY,               -- dk_...
      tenant_id      TEXT NOT NULL REFERENCES tenants(tenant_id),
      public_key     TEXT NOT NULL,
      created_at     INTEGER NOT NULL,
      revoked_at     INTEGER
    );
    CREATE INDEX device_keys_tenant ON device_keys(tenant_id);
    -- E3: connect attempts (spike §5).
    CREATE TABLE connect_attempts (
      attempt_id           TEXT PRIMARY KEY,         -- at_...
      tenant_id            TEXT NOT NULL REFERENCES tenants(tenant_id),
      toolkit              TEXT NOT NULL,
      composio_account_id  TEXT,
      ticket_hash          BLOB UNIQUE,
      nonce_hash           BLOB UNIQUE,
      status               TEXT NOT NULL,
      created_at           INTEGER NOT NULL,
      expires_at           INTEGER NOT NULL
    );
    -- E6: holds. Content encrypted at rest, purged on decision/expiry; the hash stays (SR-C22).
    CREATE TABLE holds (
      decision_id  TEXT PRIMARY KEY,                 -- d_...
      tenant_id    TEXT NOT NULL REFERENCES tenants(tenant_id),
      profile_id   TEXT NOT NULL REFERENCES profiles(profile_id),
      tool         TEXT NOT NULL,
      args_hash    TEXT NOT NULL,
      content      BLOB,
      status       TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      expires_at   INTEGER NOT NULL,
      decided_at   INTEGER,
      executed_at  INTEGER                           -- set once: at-most-once execution (SR-C13)
    );
    CREATE INDEX holds_tenant ON holds(tenant_id);
    -- E7: events for the tenant poller. Durable dedupe on the Composio ids (spike §4.3).
    CREATE TABLE events (
      seq          INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id     TEXT NOT NULL UNIQUE,             -- ev_... (X-Request-ID to Hermes)
      tenant_id    TEXT NOT NULL REFERENCES tenants(tenant_id),
      profile_id   TEXT NOT NULL REFERENCES profiles(profile_id),
      source       TEXT NOT NULL,
      trigger      TEXT NOT NULL,
      data         TEXT NOT NULL,                    -- JSON, size-capped, untrusted
      webhook_id   TEXT UNIQUE,
      msg_id       TEXT UNIQUE,
      created_at   INTEGER NOT NULL,
      acked_at     INTEGER
    );
    CREATE INDEX events_scope ON events(tenant_id, profile_id, seq);
    -- Activity: metadata only (SR-C22, AC-10). No bodies, args, results or headers, ever.
    CREATE TABLE activity (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      at          INTEGER NOT NULL,
      tenant_id   TEXT,
      profile_id  TEXT,
      kind        TEXT NOT NULL,
      detail      TEXT
    );
    """,
    # 2: E2 per-profile allow-lists, stored and enforced in the broker (BR-8, SR-C10, AC-8). The
    # container can't change them: only the ops CLI (and later the owner's app, E8) writes here.
    """
    CREATE TABLE profile_tools (
      profile_id  TEXT NOT NULL REFERENCES profiles(profile_id),
      tenant_id   TEXT NOT NULL REFERENCES tenants(tenant_id),
      toolkit     TEXT NOT NULL,
      tool        TEXT NOT NULL,                     -- Composio slug, classified in catalog/
      granted_at  INTEGER NOT NULL,
      PRIMARY KEY (profile_id, tool)
    );
    CREATE INDEX profile_tools_scope ON profile_tools(tenant_id, profile_id);
    """,
    # 3: E3 connect flow (spike §5; SR-C5, SR-C6, SR-C13 option a). Owned by connect_store.py.
    """
    -- Which Composio auth config connects each toolkit (managed or custom: GBP and WhatsApp use
    -- custom ones, D4/D13/D16). Ops-set with `hqc app-set`; auth config ids are not secret.
    CREATE TABLE catalogue (
      toolkit         TEXT PRIMARY KEY,
      auth_config_id  TEXT NOT NULL,
      auth_kind       TEXT NOT NULL CHECK (auth_kind IN ('managed', 'custom')),
      updated_at      INTEGER NOT NULL
    );
    -- Which toolkits each profile may use (R5). E3 reads it for "the toolkit is in some profile's
    -- allow-list" (AC-3); E2 hangs the per-tool allow-list off the same rows.
    CREATE TABLE profile_toolkits (
      profile_id  TEXT NOT NULL REFERENCES profiles(profile_id),
      tenant_id   TEXT NOT NULL REFERENCES tenants(tenant_id),
      toolkit     TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (profile_id, toolkit)
    );
    CREATE INDEX profile_toolkits_tenant ON profile_toolkits(tenant_id, toolkit);
    ALTER TABLE device_keys ADD COLUMN jkt TEXT;
    ALTER TABLE device_keys ADD COLUMN visa_sub_hash TEXT;
    ALTER TABLE device_keys ADD COLUMN name TEXT;
    CREATE UNIQUE INDEX device_keys_jkt ON device_keys(jkt);
    ALTER TABLE connect_attempts ADD COLUMN origin TEXT NOT NULL DEFAULT 'device';
    ALTER TABLE connect_attempts ADD COLUMN device_key_id TEXT;
    ALTER TABLE connect_attempts ADD COLUMN redirect_url TEXT;
    ALTER TABLE connect_attempts ADD COLUMN state_hash BLOB;
    ALTER TABLE connect_attempts ADD COLUMN pkce_verifier TEXT;
    ALTER TABLE connect_attempts ADD COLUMN oidc_nonce TEXT;
    ALTER TABLE connect_attempts ADD COLUMN silent_tried INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE connect_attempts ADD COLUMN owner_sub_hash TEXT;
    ALTER TABLE connect_attempts ADD COLUMN connection_id TEXT;
    ALTER TABLE connect_attempts ADD COLUMN reason TEXT;
    ALTER TABLE connect_attempts ADD COLUMN updated_at INTEGER;
    CREATE UNIQUE INDEX connect_attempts_state ON connect_attempts(state_hash);
    CREATE INDEX connect_attempts_live ON connect_attempts(tenant_id, toolkit, status);
    ALTER TABLE connections ADD COLUMN auth_kind TEXT;
    -- Broker challenges for device-signed requests and enrolment: single use, short-lived.
    CREATE TABLE challenges (
      challenge_hash  BLOB PRIMARY KEY,
      expires_at      INTEGER NOT NULL
    );
    -- Replay cache for Visa token and enrolment JWS ids.
    CREATE TABLE seen_jti (
      ns          TEXT NOT NULL,
      jti_hash    BLOB NOT NULL,
      expires_at  INTEGER NOT NULL,
      PRIMARY KEY (ns, jti_hash)
    );
    """,
]

MAX_EVENT_DATA = 8 * 1024


class StoreError(Exception):
    """An ops-level error with a message safe to print."""


@dataclass(frozen=True)
class Tenant:
    tenant_id: str
    slug: str
    visa_org_id: str
    user_id: str
    status: str
    created_at: int


@dataclass(frozen=True)
class Profile:
    profile_id: str
    tenant_id: str
    name: str
    status: str
    has_bearer: bool
    bearer_issued_at: int | None


@dataclass(frozen=True)
class Principal:
    """Who a request is, resolved from its bearer only (SR-C3)."""

    tenant_id: str
    profile_id: str
    profile: str
    user_id: str
    tenant_status: str

    def __repr__(self) -> str:
        return f"Principal({self.tenant_id}/{self.profile})"


@dataclass(frozen=True)
class Event:
    event_id: str
    source: str
    trigger: str
    data: Any
    created_at: int

    def wire(self) -> dict:
        return {
            "event_id": self.event_id,
            "source": self.source,
            "trigger": self.trigger,
            "data": self.data,
            "untrusted": True,
            "created_at": self.created_at,
        }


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
        try:
            with self._lock:
                self._db.execute("PRAGMA foreign_keys = ON")
                self._db.execute("PRAGMA busy_timeout = 10000")
                if path != ":memory:":
                    self._db.execute("PRAGMA journal_mode = WAL")
                self._migrate()
        except BaseException:
            self._db.close()
            raise

    # -- plumbing ---------------------------------------------------------------------------

    def _migrate(self) -> None:
        (version,) = self._db.execute("PRAGMA user_version").fetchone()
        if version > len(MIGRATIONS):
            raise StoreError(
                f"database schema v{version} is newer than this broker (v{len(MIGRATIONS)})"
            )
        for n in range(version, len(MIGRATIONS)):
            self._db.execute("BEGIN IMMEDIATE")
            try:
                for stmt in _statements(MIGRATIONS[n]):
                    self._db.execute(stmt)
                self._db.execute(f"PRAGMA user_version = {n + 1}")
                self._db.execute("COMMIT")
            except BaseException:
                self._db.execute("ROLLBACK")
                raise

    @property
    def schema_version(self) -> int:
        with self._lock:
            return self._db.execute("PRAGMA user_version").fetchone()[0]

    def close(self) -> None:
        with self._lock:
            self._db.close()

    def _now(self) -> int:
        return int(self._clock())

    def _tx(self):
        return _Tx(self)

    def _activity(self, kind: str, tenant_id: str | None, profile_id: str | None = None,
                  detail: str | None = None) -> None:
        self._db.execute(
            "INSERT INTO activity (at, tenant_id, profile_id, kind, detail) VALUES (?, ?, ?, ?, ?)",
            (self._now(), tenant_id, profile_id, kind, detail),
        )

    # -- tenants (ops CLI) ------------------------------------------------------------------

    def add_tenant(self, slug: str, visa_org_id: str, user_id: str) -> Tenant:
        check_slug(slug)
        check_org_id(visa_org_id)
        if not USER_ID_RE.fullmatch(user_id):
            raise StoreError("user_id is not an opaque HMAC id")
        now = self._now()
        tenant_id = new_id("tn")
        with self._tx():
            clash = self._db.execute(
                "SELECT slug FROM tenants WHERE slug = ? OR visa_org_id = ? OR user_id = ?",
                (slug, visa_org_id, user_id),
            ).fetchone()
            if clash:
                raise StoreError(f"a tenant with that slug or Visa org already exists ({clash[0]})")
            self._db.execute(
                "INSERT INTO tenants (tenant_id, slug, visa_org_id, user_id, status, created_at, "
                "updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
                (tenant_id, slug, visa_org_id, user_id, now, now),
            )
            self._activity("tenant.add", tenant_id)
        return self.tenant(slug)  # type: ignore[return-value]

    def tenant(self, slug: str) -> Tenant | None:
        with self._lock:
            row = self._db.execute(
                "SELECT tenant_id, slug, visa_org_id, user_id, status, created_at FROM tenants "
                "WHERE slug = ?",
                (slug,),
            ).fetchone()
        return Tenant(*row) if row else None

    def _need_tenant(self, slug: str) -> Tenant:
        t = self.tenant(slug)
        if t is None:
            raise StoreError(f"no tenant {slug!r}")
        if t.status == "offboarded":
            raise StoreError(f"tenant {slug!r} is offboarded")
        return t

    def tenants(self) -> list[Tenant]:
        with self._lock:
            rows = self._db.execute(
                "SELECT tenant_id, slug, visa_org_id, user_id, status, created_at FROM tenants "
                "ORDER BY created_at, slug"
            ).fetchall()
        return [Tenant(*r) for r in rows]

    def profiles(self, slug: str) -> list[Profile]:
        t = self.tenant(slug)
        if t is None:
            raise StoreError(f"no tenant {slug!r}")
        with self._lock:
            rows = self._db.execute(
                "SELECT profile_id, tenant_id, name, status, bearer_hash IS NOT NULL, "
                "bearer_issued_at FROM profiles WHERE tenant_id = ? ORDER BY name",
                (t.tenant_id,),
            ).fetchall()
        return [Profile(p, tn, n, s, bool(h), at) for p, tn, n, s, h, at in rows]

    def set_paused(self, slug: str, paused: bool) -> bool:
        """Per-tenant pause (SR-C20, BR-38): no calls at all while paused. True if it changed."""
        t = self._need_tenant(slug)
        want = "paused" if paused else "active"
        if t.status == want:
            return False
        with self._tx():
            self._db.execute(
                "UPDATE tenants SET status = ?, updated_at = ? WHERE tenant_id = ?",
                (want, self._now(), t.tenant_id),
            )
            self._activity("tenant.pause" if paused else "tenant.resume", t.tenant_id)
        return True

    # -- bearers (ops CLI) ------------------------------------------------------------------

    def issue_profile_token(self, slug: str, profile: str) -> str:
        """First bearer for (tenant, profile). Creates the profile. Refuses if one is live
        (use rotate, so replacing a bearer is always a deliberate act)."""
        check_profile(profile)
        t = self._need_tenant(slug)
        bearer = new_bearer()
        now = self._now()
        with self._tx():
            row = self._db.execute(
                "SELECT profile_id, bearer_hash, status FROM profiles WHERE tenant_id = ? AND name = ?",
                (t.tenant_id, profile),
            ).fetchone()
            if row is None:
                profile_id = new_id("pr")
                self._db.execute(
                    "INSERT INTO profiles (profile_id, tenant_id, name, bearer_hash, "
                    "bearer_issued_at, status, created_at) VALUES (?, ?, ?, ?, ?, 'active', ?)",
                    (profile_id, t.tenant_id, profile, bearer_hash(bearer), now, now),
                )
            else:
                profile_id, existing, status = row
                if existing is not None and status == "active":
                    raise StoreError(
                        f"{slug}/{profile} already has a bearer; use `hqc rotate {slug} {profile}`"
                    )
                self._db.execute(
                    "UPDATE profiles SET bearer_hash = ?, bearer_issued_at = ?, status = 'active' "
                    "WHERE profile_id = ?",
                    (bearer_hash(bearer), now, profile_id),
                )
            self._activity("bearer.issue", t.tenant_id, profile_id)
        return bearer

    def rotate(self, slug: str, profile: str) -> str:
        """New bearer for an existing profile; the old one stops working at once."""
        check_profile(profile)
        t = self._need_tenant(slug)
        bearer = new_bearer()
        with self._tx():
            row = self._db.execute(
                "SELECT profile_id FROM profiles WHERE tenant_id = ? AND name = ?",
                (t.tenant_id, profile),
            ).fetchone()
            if row is None:
                raise StoreError(f"no profile {slug}/{profile}; use `hqc profile-token` first")
            self._db.execute(
                "UPDATE profiles SET bearer_hash = ?, bearer_issued_at = ?, status = 'active' "
                "WHERE profile_id = ?",
                (bearer_hash(bearer), self._now(), row[0]),
            )
            self._activity("bearer.rotate", t.tenant_id, row[0])
        return bearer

    def revoke(self, slug: str, profile: str) -> bool:
        """Drop the bearer (offboarding, SR-C17): it gets 401 from now on."""
        check_profile(profile)
        t = self.tenant(slug)
        if t is None:
            raise StoreError(f"no tenant {slug!r}")
        with self._tx():
            cur = self._db.execute(
                "UPDATE profiles SET bearer_hash = NULL, status = 'revoked' "
                "WHERE tenant_id = ? AND name = ? AND (bearer_hash IS NOT NULL OR status != 'revoked')",
                (t.tenant_id, profile),
            )
            if cur.rowcount:
                self._activity("bearer.revoke", t.tenant_id)
        return cur.rowcount == 1

    # -- global switches --------------------------------------------------------------------

    def set_hold_all(self, on: bool) -> None:
        """Broker-wide "hold everything" (SR-C20, BR-38): every write becomes a hold."""
        with self._tx():
            self._db.execute(
                "INSERT INTO settings (name, value) VALUES ('hold_all', ?) "
                "ON CONFLICT(name) DO UPDATE SET value = excluded.value",
                ("1" if on else "0",),
            )
            self._activity("hold_all.on" if on else "hold_all.off", None)

    def hold_all(self) -> bool:
        with self._lock:
            row = self._db.execute("SELECT value FROM settings WHERE name = 'hold_all'").fetchone()
        return bool(row and row[0] == "1")

    # -- request path -----------------------------------------------------------------------

    def authenticate(self, bearer: str) -> Principal | None:
        """Bearer -> Principal, or None (unknown, revoked, or tenant offboarded). Paused tenants
        authenticate (so they get a clear "paused", not a confusing 401); routes refuse them."""
        with self._lock:
            row = self._db.execute(
                "SELECT t.tenant_id, p.profile_id, p.name, t.user_id, t.status "
                "FROM profiles p JOIN tenants t ON t.tenant_id = p.tenant_id "
                "WHERE p.bearer_hash = ? AND p.status = 'active' AND t.status != 'offboarded'",
                (bearer_hash(bearer),),
            ).fetchone()
        return Principal(*row) if row else None

    # -- events (E7 fills them; E1 serves them per profile) -----------------------------------

    def add_event(self, principal_scope: tuple[str, str], source: str, trigger: str, data: Any,
                  webhook_id: str | None = None, msg_id: str | None = None) -> str | None:
        """Store one event for (tenant_id, profile_id). None if it is a duplicate."""
        tenant_id, profile_id = principal_scope
        payload = json.dumps(data, separators=(",", ":"), sort_keys=True)
        if len(payload) > MAX_EVENT_DATA:
            raise StoreError("event data too large")
        event_id = new_id("ev")
        with self._tx():
            try:
                self._db.execute(
                    "INSERT INTO events (event_id, tenant_id, profile_id, source, trigger, data, "
                    "webhook_id, msg_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (event_id, tenant_id, profile_id, source, trigger, payload, webhook_id, msg_id,
                     self._now()),
                )
            except sqlite3.IntegrityError as exc:
                if "UNIQUE" in str(exc) and ("webhook_id" in str(exc) or "msg_id" in str(exc)):
                    return None
                raise
        return event_id

    def _seq_in_scope(self, p: Principal, event_id: str) -> int | None:
        row = self._db.execute(
            "SELECT seq FROM events WHERE event_id = ? AND tenant_id = ? AND profile_id = ?",
            (event_id, p.tenant_id, p.profile_id),
        ).fetchone()
        return row[0] if row else None

    def pending_events(self, p: Principal, cursor: str | None, limit: int) -> list[Event] | None:
        """Unacked events after `cursor` for this principal. None if the cursor is not one of
        this principal's events (unknown and foreign look the same)."""
        with self._lock:
            after = 0
            if cursor is not None:
                seq = self._seq_in_scope(p, cursor)
                if seq is None:
                    return None
                after = seq
            rows = self._db.execute(
                "SELECT event_id, source, trigger, data, created_at FROM events "
                "WHERE tenant_id = ? AND profile_id = ? AND seq > ? AND acked_at IS NULL "
                "ORDER BY seq LIMIT ?",
                (p.tenant_id, p.profile_id, after, limit),
            ).fetchall()
        return [Event(e, s, t, json.loads(d), c) for e, s, t, d, c in rows]

    def ack_event(self, p: Principal, event_id: str) -> bool:
        """Idempotent. False if the event is not this principal's (unknown or foreign)."""
        with self._tx():
            seq = self._seq_in_scope(p, event_id)
            if seq is None:
                return False
            self._db.execute(
                "UPDATE events SET acked_at = COALESCE(acked_at, ?) WHERE seq = ?",
                (self._now(), seq),
            )
        return True

    # -- allow-lists (ops CLI writes; the MCP surface reads) ----------------------------------

    def _need_profile(self, slug: str, profile: str) -> tuple[Tenant, str]:
        check_profile(profile)
        t = self._need_tenant(slug)
        with self._lock:
            row = self._db.execute(
                "SELECT profile_id FROM profiles WHERE tenant_id = ? AND name = ?",
                (t.tenant_id, profile),
            ).fetchone()
        if row is None:
            raise StoreError(f"no profile {slug}/{profile}; use `hqc profile-token` first")
        return t, row[0]

    def grant_tools(self, slug: str, profile: str, toolkit: str, tools: list[str]) -> int:
        """Add tools to a profile's allow-list. The caller (cli) has checked them against the
        catalogue. Returns how many were new."""
        t, profile_id = self._need_profile(slug, profile)
        now, added = self._now(), 0
        with self._tx():
            for tool in tools:
                cur = self._db.execute(
                    "INSERT OR IGNORE INTO profile_tools (profile_id, tenant_id, toolkit, tool, "
                    "granted_at) VALUES (?, ?, ?, ?, ?)",
                    (profile_id, t.tenant_id, toolkit, tool, now),
                )
                added += cur.rowcount
            if added:
                self._activity("allow.grant", t.tenant_id, profile_id,
                               json.dumps({"app": toolkit, "tools": added}))
        return added

    def revoke_tools(self, slug: str, profile: str, toolkit: str,
                     tools: list[str] | None = None) -> int:
        """Remove tools (or the whole toolkit when `tools` is None). Returns how many went."""
        t, profile_id = self._need_profile(slug, profile)
        with self._tx():
            if tools is None:
                cur = self._db.execute(
                    "DELETE FROM profile_tools WHERE profile_id = ? AND tenant_id = ? AND toolkit = ?",
                    (profile_id, t.tenant_id, toolkit),
                )
                removed = cur.rowcount
            else:
                removed = 0
                for tool in tools:
                    removed += self._db.execute(
                        "DELETE FROM profile_tools WHERE profile_id = ? AND tenant_id = ? "
                        "AND toolkit = ? AND tool = ?",
                        (profile_id, t.tenant_id, toolkit, tool),
                    ).rowcount
            if removed:
                self._activity("allow.revoke", t.tenant_id, profile_id,
                               json.dumps({"app": toolkit, "tools": removed}))
        return removed

    def profile_allow_list(self, slug: str, profile: str) -> list[tuple[str, str]]:
        t, profile_id = self._need_profile(slug, profile)
        with self._lock:
            return [tuple(r) for r in self._db.execute(
                "SELECT toolkit, tool FROM profile_tools WHERE profile_id = ? AND tenant_id = ? "
                "ORDER BY toolkit, tool", (profile_id, t.tenant_id)).fetchall()]

    def allowed_tools(self, p: Principal) -> set[str]:
        """The calling profile's allow-list (request path; scoped to the principal in SQL)."""
        with self._lock:
            rows = self._db.execute(
                "SELECT tool FROM profile_tools WHERE tenant_id = ? AND profile_id = ?",
                (p.tenant_id, p.profile_id),
            ).fetchall()
        return {r[0] for r in rows}

    # -- Composio sessions (broker-side only, SR-C3) -----------------------------------------

    def session_for(self, p: Principal) -> tuple[str, str] | None:
        """(session_id, config_hash) of the profile's session, or None."""
        with self._lock:
            row = self._db.execute(
                "SELECT session_id, config_hash FROM composio_sessions "
                "WHERE profile_id = ? AND tenant_id = ?",
                (p.profile_id, p.tenant_id),
            ).fetchone()
        return (row[0], row[1]) if row else None

    def put_session(self, p: Principal, session_id: str, config_hash: str) -> None:
        with self._tx():
            self._db.execute(
                "INSERT INTO composio_sessions (profile_id, tenant_id, session_id, config_hash, "
                "created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(profile_id) DO UPDATE SET "
                "session_id = excluded.session_id, config_hash = excluded.config_hash, "
                "created_at = excluded.created_at WHERE composio_sessions.tenant_id = excluded.tenant_id",
                (p.profile_id, p.tenant_id, session_id, config_hash, self._now()),
            )
            self._activity("session.create", p.tenant_id, p.profile_id)

    def drop_session(self, p: Principal, reason: str) -> None:
        with self._tx():
            cur = self._db.execute(
                "DELETE FROM composio_sessions WHERE profile_id = ? AND tenant_id = ?",
                (p.profile_id, p.tenant_id),
            )
            if cur.rowcount:
                self._activity("session.drop", p.tenant_id, p.profile_id,
                               json.dumps({"reason": reason}))

    # -- connections (E3 writes them; the MCP surface only reads the state) -------------------

    def connection_state(self, p: Principal, toolkit: str) -> tuple[str, str | None] | None:
        """(status, label) of the tenant's newest connection for a toolkit, or None. Only status
        'on' is callable (spec AC-5 states: not_connected | connecting | on | paused | broken)."""
        with self._lock:
            row = self._db.execute(
                "SELECT status, label FROM connections WHERE tenant_id = ? AND toolkit = ? "
                "ORDER BY (status = 'on') DESC, updated_at DESC LIMIT 1",
                (p.tenant_id, toolkit),
            ).fetchone()
        return (row[0], row[1]) if row else None

    # -- holds (E2 stub: recorded, never executed; E6 owns decisions and execution) ------------

    def add_held_stub(self, p: Principal, tool: str, args_hash: str, ttl_s: int) -> tuple[str, int]:
        """A write call becomes a hold. E2 stores no content, so a stub hold can never execute
        (at-most-once is trivially zero); E6 replaces this with the real hold path."""
        decision_id = new_id("d")
        now = self._now()
        with self._tx():
            self._db.execute(
                "INSERT INTO holds (decision_id, tenant_id, profile_id, tool, args_hash, content, "
                "status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, NULL, 'held', ?, ?)",
                (decision_id, p.tenant_id, p.profile_id, tool, args_hash, now, now + ttl_s),
            )
        return decision_id, now + ttl_s

    # -- Activity (metadata only, SR-C22, AC-10) ----------------------------------------------

    ACTIVITY_CALL_KEYS = frozenset({"app", "tool", "class", "outcome", "ms", "decision_id"})

    def record_call(self, p: Principal, **meta: Any) -> None:
        """One Activity row per tool call. Only the keys in ACTIVITY_CALL_KEYS are accepted, so
        no argument, result or provider text can be written here by mistake."""
        bad = set(meta) - self.ACTIVITY_CALL_KEYS
        if bad:
            raise ValueError(f"activity metadata keys not allowed: {sorted(bad)}")
        with self._tx():
            self._activity("tool.call", p.tenant_id, p.profile_id,
                           json.dumps(meta, sort_keys=True, separators=(",", ":")))

    # -- ops read-outs ----------------------------------------------------------------------

    def activity(self, limit: int = 50) -> list[tuple]:
        with self._lock:
            return self._db.execute(
                "SELECT at, tenant_id, profile_id, kind, detail FROM activity "
                "ORDER BY seq DESC LIMIT ?",
                (limit,),
            ).fetchall()


class _Tx:
    def __init__(self, store: Store) -> None:
        self.store = store

    def __enter__(self):
        self.store._lock.acquire()
        self.store._db.execute("BEGIN IMMEDIATE")
        return self

    def __exit__(self, exc_type, exc, tb):
        try:
            self.store._db.execute("ROLLBACK" if exc_type else "COMMIT")
        finally:
            self.store._lock.release()
        return False


def _statements(script: str) -> list[str]:
    """Split a migration into statements (no semicolons inside our literals)."""
    lines = [ln.split("--", 1)[0] for ln in script.splitlines()]
    return [s.strip() for s in "\n".join(lines).split(";") if s.strip()]
