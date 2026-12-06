"""``offers``, ``offer_events``, ``offer_suppressions``, ``offer_pauses``, ``offer_refusals``.

An offer is an agent saying "nothing is waiting, but here is work I could do" (spec
``product/deliverables/2026-11-12-hq-offer-card-spec.md`` §8.1). It is a new item kind, not a
``needs_input`` card and not an ask, so it gets its own tables in the same ``hq.db`` as ``asks``
and ``task_questions``.

Integrity rules, enforced by triggers so no code path and no hand-run ``sqlite3`` can break them:

* an offer row is never deleted;
* its identity is immutable (profile, trigger, evidence, ask, why, action, created_at, expires_at);
* an answer is write-once: once answered, the state, the answer and the snooze counter can never be
  rewritten (first writer wins, exactly like ``task_questions``).

``offer_events`` is the append-only transition log: what this agent offered and how often, without
the human touching it. The decision log (``decisions.py``) stays the audit for *answers*.
"""
from __future__ import annotations

SCHEMA = """
CREATE TABLE IF NOT EXISTS offers (
    seq                  INTEGER PRIMARY KEY AUTOINCREMENT,
    id                   TEXT NOT NULL UNIQUE,
    profile              TEXT NOT NULL,
    offer_source         TEXT NOT NULL CHECK (offer_source IN ('agent', 'connector')),
    trigger              TEXT NOT NULL CHECK (trigger IN ('quiet_card', 'follow_up')),
    evidence_type        TEXT NOT NULL CHECK (evidence_type IN ('task', 'brief', 'session')),
    evidence_ref         TEXT NOT NULL,
    evidence_label       TEXT NOT NULL DEFAULT '',
    ask                  TEXT NOT NULL,
    why                  TEXT NOT NULL DEFAULT '',
    action               TEXT NOT NULL CHECK (action IN ('start_card', 'create_card')),
    card_board           TEXT NOT NULL DEFAULT '',
    card_task_id         TEXT NOT NULL DEFAULT '',
    card_title           TEXT NOT NULL DEFAULT '',
    created_at           INTEGER NOT NULL,
    expires_at           INTEGER NOT NULL,
    state                TEXT NOT NULL CHECK (state IN
                            ('open', 'snoozed', 'accepted', 'declined', 'expired', 'withdrawn', 'failed')),
    fingerprint          TEXT NOT NULL,
    dedupe_key           TEXT NOT NULL,
    answered_at          INTEGER,
    answer               TEXT,
    reason               TEXT,
    note                 TEXT,
    snooze_count         INTEGER NOT NULL DEFAULT 0,
    snooze_until         INTEGER,
    decision_id          TEXT NOT NULL DEFAULT '',
    answered_by          TEXT NOT NULL DEFAULT '',
    owner_label          TEXT NOT NULL DEFAULT '',
    delivery             TEXT NOT NULL DEFAULT '',
    card_created         TEXT NOT NULL DEFAULT '',
    superseded_reason    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS offers_state ON offers (state, created_at);
CREATE INDEX IF NOT EXISTS offers_profile ON offers (profile, created_at);
-- O-8 rule 1: one open (or snoozed) offer per (profile, trigger). Coalescing, not stacking.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_open ON offers (profile, trigger)
    WHERE state IN ('open', 'snoozed');
-- O-8 rule 2: one offer per (profile, trigger, evidence, action) across all states.
CREATE UNIQUE INDEX IF NOT EXISTS offers_dedupe ON offers (dedupe_key);

-- Append-only transition log. One row per raise and per state change.
CREATE TABLE IF NOT EXISTS offer_events (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    offer_id   TEXT NOT NULL,
    kind       TEXT NOT NULL,
    at         INTEGER NOT NULL,
    detail     TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS offer_events_offer ON offer_events (offer_id, seq);

-- O-5: a decline teaches. The fingerprint is sha256(profile|trigger|evidence|action) and is never
-- shown to anyone; the scope decides when (or whether) the same offer may return.
CREATE TABLE IF NOT EXISTS offer_suppressions (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    fingerprint  TEXT NOT NULL,
    profile      TEXT NOT NULL,
    reason       TEXT NOT NULL,
    scope        TEXT NOT NULL CHECK (scope IN ('until', 'forever')),
    until        INTEGER,
    created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS offer_suppressions_fp ON offer_suppressions (fingerprint, until);

-- O-9: a profile that keeps tripping the breaker is paused (and says so in the next brief).
CREATE TABLE IF NOT EXISTS offer_pauses (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    profile     TEXT NOT NULL,
    until       INTEGER NOT NULL,
    why         TEXT NOT NULL,
    created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS offer_pauses_profile ON offer_pauses (profile, until);

-- Refusals are counted, never stored with their text: an offer that could not be raised does not
-- exist (§4.3). Counting is what shows a profile hitting the ceiling.
CREATE TABLE IF NOT EXISTS offer_refusals (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    profile     TEXT NOT NULL,
    code        TEXT NOT NULL,
    at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS offer_refusals_profile ON offer_refusals (profile, at);

CREATE TRIGGER IF NOT EXISTS offers_no_delete BEFORE DELETE ON offers
BEGIN SELECT RAISE(ABORT, 'offers are never deleted'); END;

CREATE TRIGGER IF NOT EXISTS offer_events_no_delete BEFORE DELETE ON offer_events
BEGIN SELECT RAISE(ABORT, 'offer events are never deleted'); END;

CREATE TRIGGER IF NOT EXISTS offer_events_immutable BEFORE UPDATE ON offer_events
BEGIN SELECT RAISE(ABORT, 'offer events are append-only'); END;

CREATE TRIGGER IF NOT EXISTS offers_identity_immutable BEFORE UPDATE ON offers
WHEN NEW.profile IS NOT OLD.profile
  OR NEW.trigger IS NOT OLD.trigger
  OR NEW.evidence_ref IS NOT OLD.evidence_ref
  OR NEW.evidence_type IS NOT OLD.evidence_type
  OR NEW.ask IS NOT OLD.ask
  OR NEW.why IS NOT OLD.why
  OR NEW.action IS NOT OLD.action
  OR NEW.created_at IS NOT OLD.created_at
  OR NEW.expires_at IS NOT OLD.expires_at
  OR NEW.dedupe_key IS NOT OLD.dedupe_key
BEGIN SELECT RAISE(ABORT, 'an offer is immutable'); END;

-- First writer wins: once an offer has been answered (accepted/declined/withdrawn/failed), its
-- answer and state can never change again. A snooze is a state, not an answer: an open or snoozed
-- offer may be snoozed again (1 -> 2), which is why only terminal states are frozen here.
CREATE TRIGGER IF NOT EXISTS offers_first_writer BEFORE UPDATE ON offers
WHEN OLD.state NOT IN ('open', 'snoozed')
 AND (NEW.answer IS NOT OLD.answer OR NEW.answered_at IS NOT OLD.answered_at
      OR NEW.state IS NOT OLD.state OR NEW.decision_id IS NOT OLD.decision_id)
BEGIN SELECT RAISE(ABORT, 'an offer answer is write-once'); END;
"""

# Columns added after the first release. ``CREATE TABLE IF NOT EXISTS`` never alters an existing
# table, so every later column is also listed here and added by ``migrate``.
_ADDED = (
    ("card_created", "TEXT NOT NULL DEFAULT ''"),
    ("superseded_reason", "TEXT NOT NULL DEFAULT ''"),
)


def migrate(conn) -> None:
    have = {row[1] for row in conn.execute("PRAGMA table_info(offers)")}
    for name, decl in _ADDED:
        if name not in have:
            conn.execute(f"ALTER TABLE offers ADD COLUMN {name} {decl}")
