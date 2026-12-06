"""The attribution spine: ``orgs``, ``org_members`` and ``session_org`` in ``hq.db``.

Plan: ``docs/plans/hq-admin-console.md`` (P0). Three tables, one job each:

* ``orgs`` — a **cache** of the businesses Visa (Logto) knows about. Logto is the source of truth;
  a row here that Logto does not have is an incident, never a merge conflict, so ``sync`` never
  deletes and reports the difference instead.
* ``org_members`` — the same cache for membership, so the console can name an owner without a
  Logto round-trip per page view.
* ``session_org`` — the spine. One row per HQ conversation, written when the connector sees the
  session start, naming the org and the device that authenticated it. A session with **no** row
  is *unattributed*: every usage view must say so out loud rather than fold it into a total.

Integrity rules, enforced by triggers so no code path and no hand-run ``sqlite3`` can break them:

* a ``session_org`` row is never deleted and never re-pointed at another org or device — the
  attribution of a conversation is a fact about the past, not a mutable setting;
* ``orgs.id`` is the Logto organization id, so a local row can never invent a business.
"""
from __future__ import annotations

SCHEMA = """
CREATE TABLE IF NOT EXISTS orgs (
    id             TEXT PRIMARY KEY,              -- Logto organization id
    slug           TEXT NOT NULL DEFAULT '',
    name           TEXT NOT NULL DEFAULT '',
    host           TEXT NOT NULL DEFAULT '',      -- https://hq.<domain>, from the org description
    plan           TEXT NOT NULL DEFAULT '',      -- '' = Visa has not said; never invented
    status         TEXT NOT NULL DEFAULT 'active',
    owner_visa_sub TEXT NOT NULL DEFAULT '',
    owner_email    TEXT NOT NULL DEFAULT '',
    synced_at      INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS orgs_slug ON orgs (slug) WHERE slug != '';
CREATE UNIQUE INDEX IF NOT EXISTS orgs_host ON orgs (host) WHERE host != '';

CREATE TABLE IF NOT EXISTS org_members (
    org_id    TEXT NOT NULL,
    visa_sub  TEXT NOT NULL,
    email     TEXT NOT NULL DEFAULT '',
    role      TEXT NOT NULL DEFAULT '',           -- owner | staff | viewer (Logto hq-* role)
    added_at  INTEGER NOT NULL DEFAULT 0,
    added_by  TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (org_id, visa_sub)
);
CREATE INDEX IF NOT EXISTS org_members_sub ON org_members (visa_sub);

CREATE TABLE IF NOT EXISTS session_org (
    session_id TEXT PRIMARY KEY,
    org_id     TEXT NOT NULL,
    device_id  TEXT NOT NULL,
    started_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS session_org_org ON session_org (org_id, started_at);

CREATE TRIGGER IF NOT EXISTS session_org_no_delete BEFORE DELETE ON session_org
BEGIN SELECT RAISE(ABORT, 'session attribution is never deleted'); END;

CREATE TRIGGER IF NOT EXISTS session_org_immutable BEFORE UPDATE ON session_org
WHEN NEW.session_id IS NOT OLD.session_id
  OR NEW.org_id IS NOT OLD.org_id
  OR NEW.device_id IS NOT OLD.device_id
  OR NEW.started_at IS NOT OLD.started_at
BEGIN SELECT RAISE(ABORT, 'session attribution is immutable'); END;
"""

# Columns added after the first release (``CREATE TABLE IF NOT EXISTS`` never alters).
_ADDED = (
    ("orgs", "synced_at", "INTEGER NOT NULL DEFAULT 0"),
)


def migrate(conn) -> None:
    for table, name, decl in _ADDED:
        have = {row[1] for row in conn.execute(f"PRAGMA table_info({table})")}
        if name not in have:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {decl}")
