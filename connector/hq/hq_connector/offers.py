"""Offer cards: an agent asking "shall I start this?" (spec 2026-11-12-hq-offer-card-spec).

HQ's vocabulary was entirely reactive — ``needs_input`` ("a worker is stopped"), an ask ("ready to
merge, waiting"), a question ("parked, waiting"). Every one of those means *someone is waiting*.
An offer is the missing verb: nothing is waiting, but here is work I could do.

What is deliberate here, and why:

* **A new item kind, not ``needs_input``.** An offer means "this card has not started"; reusing the
  blocking flag would make every board view and the dispatcher report a false state (spec §2.4).
* **A closed action vocabulary.** ``action`` is an enum of two — ``start_card`` and ``create_card``.
  There is no command field and no "and then", so an agent cannot express "just merge it". Accept
  performs **one** board write through Hermes' ``kanban_db`` API, never raw SQL, and the work then
  hits the gates it always hits (§7.1, AC-OF-26).
* **No evidence, no offer.** The evidence ref must resolve at raise time, so an offer can never
  become "chat with extra steps" (§5).
* **Expiry is derived at read** (72 h), silent: nothing is written, nothing nags (§4.1).
* **Every answer is a normal decision record** (``decisions.py``) with ``item_kind = "offer"``, and
  the offer log beside it records what the agent offered and how often (§5).

``accepted`` here means "one board write succeeded". It approves nothing: no merge, deploy, publish,
spend or egress call exists on this path, by construction.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

from . import board as _board
from .audit import audit
from .outbox import Outbox
from .store import hermes_root

_log = logging.getLogger("hq_connector")

OFFER_ID_RE = re.compile(r"^off_[A-Za-z0-9_-]{16}$")
PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
BOARD_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
TASK_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$")
BRIEF_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$")

TRIGGERS = ("quiet_card", "follow_up")
ACTIONS = ("start_card", "create_card")
DECLINE_REASONS = ("not_now", "wrong_approach", "already_done", "never")
SOURCES = ("agent", "connector")
OPEN_STATES = frozenset({"open", "snoozed"})

MAX_ASK = 140
MAX_WHY = 200
MAX_CARD_TITLE = 120
MAX_NOTE = 140
MAX_REASON = 40
MAX_TEXT = 400

OFFER_TTL_S = 72 * 3600           # §4.1: optional work should survive a weekend, not a week
DEFAULT_QUIET_HOURS = 48          # §6.1: floor 24 h, so a board cannot be configured to spam
QUIET_HOURS_FLOOR = 24
CARD_OFFER_COOLDOWN_S = 7 * 86400  # one offer per card per 7 days, even across profiles
CEILING_PER_BACKEND_24H = 5
CEILING_OPEN = 3
CEILING_PER_PROFILE_24H = 2
BREAKER_DECLINES_24H = 3
BREAKER_NEVER_30D = 3
PAUSE_DECLINE_S = 24 * 3600
PAUSE_NEVER_S = 30 * 86400
SUPPRESS_DEFAULT_S = 14 * 86400
PUSH_PER_BACKEND_S = 24 * 3600

ACCEPT_FOOTER = "Accepting starts the work. It approves nothing."

# O-5: the four reasons and what each teaches. The scope decides when the same offer may return.
_SUPPRESS_SCOPE = {
    "not_now": ("until", SUPPRESS_DEFAULT_S),
    "wrong_approach": ("until", SUPPRESS_DEFAULT_S),
    "already_done": ("forever", None),
    "never": ("forever", None),
}

# §7.3: no secrets, repo strings, paths or config values in the payload. This is a refusal, not a
# redaction: text that looks like any of those never becomes a stored offer.
_LEAK = (
    re.compile(r"(?i)\b(password|passwd|secret|api[_-]?key|apikey|token|credential|private key)\b"),
    re.compile(r"(?i)\b[a-z_][a-z0-9_]*\s*=\s*\S{6,}"),         # KEY=value config values
    re.compile(r"(^|\s)(/home/|/etc/|/var/|~/)"),                # filesystem paths
    re.compile(r"\b(ghp_|gho_|xox[abp]-|sk-[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{12,})"),
    re.compile(r"\b[0-9a-fA-F]{32,}\b|\b[A-Za-z0-9_-]{40,}\b"),  # long opaque tokens
    re.compile(r"-----BEGIN "),
)


class OfferError(Exception):
    """Refusal with a stable ``code`` the tool, the CLI and the route return as-is."""

    def __init__(self, code: str, status: int = 422, **extra: Any):
        super().__init__(code)
        self.code = code
        self.status = status
        self.extra = extra


# ---- policy ----------------------------------------------------------------------------------

@dataclass(frozen=True)
class OffersPolicy:
    enabled: bool = False
    quiet_after_hours: int = DEFAULT_QUIET_HOURS


def load_policy() -> OffersPolicy:
    """``hq.offers`` of the connector's root ``config.yaml`` (§4.3 kill switch, §6.1 quiet window).

    Off by default: the class (a) detector reads a board, so it is opt-in like every other scanning
    surface in this connector.
    """
    from .config import root_config
    try:
        cfg = root_config()
    except Exception:
        return OffersPolicy()
    section = cfg.get("hq") if isinstance(cfg, dict) else None
    section = section.get("offers") if isinstance(section, dict) else None
    if not isinstance(section, dict) or section.get("enabled") is not True:
        return OffersPolicy()
    hours = section.get("quiet_after_hours", DEFAULT_QUIET_HOURS)
    try:
        hours = int(hours)
    except (TypeError, ValueError):
        hours = DEFAULT_QUIET_HOURS
    return OffersPolicy(True, max(QUIET_HOURS_FLOOR, min(hours, 24 * 30)))


def current_profile() -> str:
    from .questions import current_profile as _cp
    return _cp()


def worker_profile() -> str:
    """The offering profile: the worker's own identity, never a claim (O-10 / P1-6)."""
    for var in ("HERMES_KANBAN_ASSIGNEE", "HERMES_PROFILE"):
        value = (os.environ.get(var) or "").strip()
        if value:
            return value
    return current_profile()


def profile_exists(profile: str) -> bool:
    """Is the offering profile still installed? (AC-OF-16: a dead profile's offer is withdrawn.)

    A single-profile install (no ``profiles/`` dir at all) has nothing to compare against, so the
    answer there is "assume it exists" rather than refusing every accept.
    """
    if profile in ("", "default"):
        return True
    try:
        root = hermes_root() / "profiles"
        if not root.is_dir():
            return True
        return (root / profile).is_dir()
    except OSError:
        return True


# ---- helpers ---------------------------------------------------------------------------------

def _now() -> int:
    return int(time.time())


def _text(value: Any, name: str, max_len: int, *, required: bool = True) -> str:
    if value is None and not required:
        return ""
    if not isinstance(value, str) or (required and not value.strip()):
        raise OfferError("offer_shape", field=name)
    value = value.replace("\r\n", "\n").strip()
    if len(value) > max_len:
        raise OfferError("offer_shape", field=name, max=max_len)
    if "\n" in value:
        raise OfferError("offer_shape", field=name, reason="one line")
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise OfferError("offer_shape", field=name)
    return value


def _looks_redacted(text: str) -> bool:
    return any(pattern.search(text) for pattern in _LEAK)


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def fingerprint(profile: str, trigger: str, evidence_ref: str, action: str) -> str:
    """``sha256(profile || trigger || evidence || action)``: stable, opaque, never shown (O-5)."""
    return _sha("\x00".join([profile, trigger, evidence_ref, action]))


def action_line(action: str, board: str = "", task_id: str = "") -> str:
    """The one fixed line every card renders (§3.1). If this can't be rendered, the payload is wrong."""
    if action == "start_card":
        return f"Accept: start {board or 'board'} · {task_id} now"
    return "Accept: create a card and start it"


def next_morning_8(now: int) -> int:
    """First snooze: until 08:00 local tomorrow, the same primitive decisions already use."""
    lt = time.localtime(now)
    tomorrow = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday + 1, 8, 0, 0, 0, 0, -1))
    return int(tomorrow)


# ---- the record ------------------------------------------------------------------------------

@dataclass(frozen=True)
class Offer:
    seq: int
    id: str
    profile: str
    offer_source: str
    trigger: str
    evidence_type: str
    evidence_ref: str
    evidence_label: str
    ask: str
    why: str
    action: str
    card_board: str
    card_task_id: str
    card_title: str
    created_at: int
    expires_at: int
    state: str
    fingerprint: str
    dedupe_key: str
    answered_at: Optional[int]
    answer: Optional[str]
    reason: Optional[str]
    note: Optional[str]
    snooze_count: int
    snooze_until: Optional[int]
    decision_id: str
    answered_by: str
    owner_label: str
    delivery: str
    card_created: str
    superseded_reason: str

    def state_at(self, now: Optional[int] = None) -> str:
        now = _now() if now is None else now
        if self.state in OPEN_STATES and now > self.expires_at:
            return "expired"
        return self.state

    def as_dict(self, now: Optional[int] = None) -> dict:
        return {
            "id": self.id, "profile": self.profile, "offer_source": self.offer_source,
            "trigger": self.trigger,
            "evidence": {"type": self.evidence_type, "ref": self.evidence_ref,
                         "label": self.evidence_label},
            "ask": self.ask, "why": self.why, "action": self.action,
            "card": ({"board": self.card_board, "task_id": self.card_task_id}
                     if self.action == "start_card" else None),
            "card_title": self.card_title or None,
            "created_at": self.created_at, "expires_at": self.expires_at,
            "state": self.state_at(now),
            "action_line": action_line(self.action, self.card_board, self.card_task_id),
            "answer": self.answer, "reason": self.reason, "note": self.note,
            "snooze_count": self.snooze_count,
            "snoozed_until": self.snooze_until if self.state_at(now) == "snoozed" else None,
            "card_created": self.card_created or None,
            "superseded_reason": self.superseded_reason or None,
        }

    def as_item(self, now: Optional[int] = None) -> dict:
        """The Needs you row (spec §8.1). Offers never enter the badge or the T1 count."""
        return {
            "item_ref": f"offer:{self.id}", "event_id": None, "kind": "offer", "tier": "O",
            "source": "offer", "profile": self.profile,
            "opened_at": self.created_at,
            "snoozed_until": self.snooze_until if self.state == "snoozed" else None,
            "target": {"type": "offer", "offer_id": self.id},
            "offer": self.as_dict(now),
        }


_COLUMNS = (
    "seq, id, profile, offer_source, trigger, evidence_type, evidence_ref, evidence_label, ask, why,"
    " action, card_board, card_task_id, card_title, created_at, expires_at, state, fingerprint,"
    " dedupe_key, answered_at, answer, reason, note, snooze_count, snooze_until, decision_id,"
    " answered_by, owner_label, delivery, card_created, superseded_reason"
)


def _row(r: sqlite3.Row) -> Offer:
    return Offer(
        seq=int(r["seq"]), id=r["id"], profile=r["profile"], offer_source=r["offer_source"],
        trigger=r["trigger"], evidence_type=r["evidence_type"], evidence_ref=r["evidence_ref"],
        evidence_label=r["evidence_label"] or "", ask=r["ask"], why=r["why"] or "",
        action=r["action"], card_board=r["card_board"] or "", card_task_id=r["card_task_id"] or "",
        card_title=r["card_title"] or "", created_at=int(r["created_at"]),
        expires_at=int(r["expires_at"]), state=r["state"], fingerprint=r["fingerprint"],
        dedupe_key=r["dedupe_key"], answered_at=r["answered_at"], answer=r["answer"],
        reason=r["reason"], note=r["note"], snooze_count=int(r["snooze_count"] or 0),
        snooze_until=r["snooze_until"], decision_id=r["decision_id"] or "",
        answered_by=r["answered_by"] or "", owner_label=r["owner_label"] or "",
        delivery=r["delivery"] or "", card_created=r["card_created"] or "",
        superseded_reason=r["superseded_reason"] or "")


class Offers:
    def __init__(self, store, *, boards: Optional[list[str]] = None):
        self._store = store
        self._boards = boards

    # -- evidence ---------------------------------------------------------------------------

    def _resolve_evidence(self, ref: Any, *, profile: str) -> tuple[str, str, str]:
        """``(type, ref, label)``. A ref that does not resolve is a refusal, never a broken link."""
        if not isinstance(ref, str) or not ref.strip():
            raise OfferError("evidence_required", 422)
        ref = ref.strip()
        if ref.startswith("task:"):
            parts = ref.split(":")
            if len(parts) != 3 or not BOARD_RE.match(parts[1]) or not TASK_RE.match(parts[2]):
                raise OfferError("evidence_unreadable", 422, ref=ref[:200])
            detail = _board.task_detail(parts[1], parts[2])
            if detail is None:
                raise OfferError("evidence_unreadable", 422, ref=ref[:200])
            quiet_d = max(0, (_now() - detail["last_activity"]) // 86400)
            label = f"Board · {parts[1]} · {parts[2]}" + (f" · quiet {quiet_d} d" if quiet_d else "")
            return "task", ref, label
        if ref.startswith("brief:"):
            brief_id = ref.split(":", 1)[1]
            if not BRIEF_ID_RE.match(brief_id) or len(ref.split(":")) != 2:
                raise OfferError("evidence_unreadable", 422, ref=ref[:200])
            label = ""
            try:
                from .briefs import BriefLog
                brief = BriefLog(self._store).get(brief_id)
                if brief is not None:
                    label = f"Brief · {getattr(brief, 'title', '') or brief_id}"
            except Exception:
                brief = None
            if not label:
                raise OfferError("evidence_unreadable", 422, ref=ref[:200])
            return "brief", ref, label[:200]
        raise OfferError("evidence_required", 422, allowed=["task:<board>:<task_id>", "brief:<id>"])

    def _evidence_blocked(self, evidence_type: str, ref: str) -> str:
        """§7.1 rule 4: an offer must never route around a pending gate or a stopped card."""
        if evidence_type != "task":
            return ""
        board, task_id = ref.split(":")[1], ref.split(":")[2]
        if _board.is_open_needs_input(board, task_id):
            return "needs_input"
        try:
            with self._store._conn() as conn:
                row = conn.execute(
                    "SELECT a.id FROM asks a WHERE a.board = ? AND a.task_id = ? AND a.expires_at > ?"
                    " AND NOT EXISTS (SELECT 1 FROM ask_events e WHERE e.ask_id = a.id"
                    " AND e.type IN ('answered', 'withdrawn'))",
                    (board, task_id, _now())).fetchone()
        except sqlite3.Error:
            row = None
        return "open_ask" if row is not None else ""

    def _evidence_moved_on(self, offer: Offer) -> str:
        """§7.3: has the object the offer was about completed, closed or been reassigned?"""
        if offer.evidence_type != "task":
            return ""
        detail = _board.task_detail(offer.card_board or offer.evidence_ref.split(":")[1],
                                    offer.card_task_id or offer.evidence_ref.split(":")[2])
        if detail is None:
            return "gone"
        if detail["status"] in ("done", "archived", "cancelled"):
            return "closed"
        if detail["assignee"] and detail["assignee"] != offer.profile:
            return "reassigned"
        if _board.is_open_needs_input(detail["board"], detail["task_id"]):
            return "needs_input"
        return ""

    # -- raise ------------------------------------------------------------------------------

    def raise_offer(self, *, profile: Optional[str] = None, trigger: Any = "follow_up",
                    evidence: Any = None, ask: Any = None, why: Any = None,
                    action: Any = "create_card", card: Any = None, card_title: Any = None,
                    offer_source: str = "agent", board: Optional[str] = None,
                    now: Optional[int] = None) -> tuple[Offer, bool]:
        """Create one offer. Returns ``(offer, duplicate)`` — a duplicate is never an error (§4.2)."""
        policy = load_policy()
        if not policy.enabled:
            raise OfferError("offers_disabled", 409)
        prof = (profile or worker_profile()).strip()
        if not PROFILE_RE.match(prof):
            raise OfferError("offer_shape", field="profile")
        now = _now() if now is None else now
        if self.paused(prof, now=now):
            self._refuse(prof, "offer_paused")
            raise OfferError("offer_paused", 409, profile=prof)
        if trigger not in TRIGGERS:
            raise OfferError("offer_shape", field="trigger", allowed=list(TRIGGERS))
        if action not in ACTIONS:
            raise OfferError("offer_shape", field="action", allowed=list(ACTIONS))
        text_ask = _text(ask, "ask", MAX_ASK)
        text_why = _text(why, "why", MAX_WHY, required=False)
        title = _text(card_title, "card_title", MAX_CARD_TITLE, required=False)
        if _looks_redacted(text_ask) or _looks_redacted(text_why) or _looks_redacted(title):
            self._refuse(prof, "offer_redacted")
            raise OfferError("offer_redacted", 422)
        if action == "start_card":
            body = card if isinstance(card, dict) else {}
            card_board = str(body.get("board") or board or "").strip()
            card_task = str(body.get("task_id") or "").strip()
            if not BOARD_RE.match(card_board) or not TASK_RE.match(card_task):
                raise OfferError("offer_shape", field="card")
            # The card row is the evidence: a start_card offer's evidence ref IS the card.
            evidence_ref = f"task:{card_board}:{card_task}"
            if evidence is not None and str(evidence).strip() != evidence_ref:
                raise OfferError("offer_shape", field="evidence")
            title = title or ""
        else:
            card_board, card_task = "", ""
            evidence_ref = str(evidence or "").strip()
        evidence_type, evidence_ref, evidence_label = self._resolve_evidence(evidence_ref, profile=prof)
        if action == "create_card" and not title:
            # The card title is what Accept creates; without it the action line lies.
            title = text_ask[:MAX_CARD_TITLE]
        blocked = self._evidence_blocked(evidence_type, evidence_ref)
        if blocked:
            self._refuse(prof, f"evidence_{blocked}")
            raise OfferError("evidence_unreadable", 422, reason=blocked)
        fp = fingerprint(prof, trigger, evidence_ref, action)
        with self._store._conn(write=True) as conn:
            # §4.2 rule 2 (unique on dedupe_key) and the class (a) 7-day-per-card rule.
            existing = conn.execute("SELECT * FROM offers WHERE dedupe_key = ?", (fp,)).fetchone()
            if existing is not None:
                return _row(existing), True
            if trigger == "quiet_card":
                # One offer per card per 7 days, even across profiles: the card is the object.
                for row in conn.execute(
                        "SELECT * FROM offers WHERE evidence_ref = ? AND created_at > ?"
                        " ORDER BY created_at DESC", (evidence_ref, now - CARD_OFFER_COOLDOWN_S)):
                    return _row(row), True
            # §4.2 rule 1: one open (or snoozed) offer per (profile, trigger) — coalesce, don't stack.
            open_row = conn.execute(
                "SELECT * FROM offers WHERE profile = ? AND trigger = ? AND state IN ('open', 'snoozed')",
                (prof, trigger)).fetchone()
            if open_row is not None:
                return _row(open_row), True
            raised = conn.execute(
                "SELECT COUNT(*) FROM offers WHERE offer_source = ? AND created_at > ?",
                (offer_source, now - 86400)).fetchone()[0]
            open_now = conn.execute(
                "SELECT COUNT(*) FROM offers WHERE state IN ('open', 'snoozed') AND expires_at >= ?",
                (now,)).fetchone()[0]
            per_profile = conn.execute(
                "SELECT COUNT(*) FROM offers WHERE profile = ? AND created_at > ?",
                (prof, now - 86400)).fetchone()[0]
            if raised >= CEILING_PER_BACKEND_24H or open_now >= CEILING_OPEN \
                    or per_profile >= CEILING_PER_PROFILE_24H:
                raise OfferError("offer_ceiling", 409,
                                 limits={"backend_24h": CEILING_PER_BACKEND_24H,
                                         "open": CEILING_OPEN,
                                         "profile_24h": CEILING_PER_PROFILE_24H})
            offer_id = "off_" + secrets.token_urlsafe(12)
            conn.execute(
                "INSERT INTO offers (id, profile, offer_source, trigger, evidence_type, evidence_ref,"
                " evidence_label, ask, why, action, card_board, card_task_id, card_title, created_at,"
                " expires_at, state, fingerprint, dedupe_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,"
                " 'open', ?, ?)",
                (offer_id, prof, offer_source, trigger, evidence_type, evidence_ref, evidence_label,
                 text_ask, text_why, action, card_board, card_task, title, now, now + OFFER_TTL_S,
                 fp, fp))
            self._event(conn, offer_id, "raised", now,
                        {"trigger": trigger, "action": action, "evidence": evidence_ref})
            row = conn.execute(f"SELECT {_COLUMNS} FROM offers WHERE id = ?", (offer_id,)).fetchone()
        audit("offer_raised", profile=prof, offer_id=offer_id, trigger=trigger, result=action,
              evidence=evidence_ref)
        self._push_once(now)
        return _row(row), False

    def _refuse(self, profile: str, code: str) -> None:
        """§4.3: refusals are counted per profile, not stored with their text."""
        try:
            with self._store._conn(write=True) as conn:
                conn.execute("INSERT INTO offer_refusals (profile, code, at) VALUES (?,?,?)",
                             (profile, code[:40], _now()))
        except sqlite3.Error as exc:  # pragma: no cover - never lose the refusal for the counter
            _log.debug("hq-connector: offer refusal write failed: %s", type(exc).__name__)

    def _event(self, conn, offer_id: str, kind: str, at: int, detail: Optional[dict] = None) -> None:
        conn.execute("INSERT INTO offer_events (offer_id, kind, at, detail) VALUES (?,?,?,?)",
                     (offer_id, kind, at, json.dumps(detail or {}, separators=(",", ":"), sort_keys=True)))

    def _push_once(self, now: int) -> Optional[str]:
        """O-12: at most one batched, content-free offer push per backend per rolling 24 h."""
        try:
            with self._store._conn() as conn:
                recent = conn.execute(
                    "SELECT 1 FROM push_events WHERE kind = 'offer' AND created_at > ? LIMIT 1",
                    (now - PUSH_PER_BACKEND_S,)).fetchone()
            if recent is not None:
                return None
            return Outbox(self._store).add("offer", dedupe_key=f"offer:{now}", now=now)
        except Exception as exc:  # pragma: no cover - a push must never break a raise
            _log.debug("hq-connector: offer push failed: %s", type(exc).__name__)
            return None

    # -- answer -----------------------------------------------------------------------------

    def answer(self, offer_id: str, *, choice: Any, reason: Any = None, note: Any = None,
               snooze: Any = None, device_id: str = "", owner_label: str = "",
               decision_id: str = "", now: Optional[int] = None) -> tuple[Offer, bool, dict]:
        """Record the human's answer. First writer wins; a repeat returns the same row.

        Returns ``(offer, created, extra)``; ``extra`` carries the delivery result and, for an
        accepted ``create_card`` offer, the card id it created.
        """
        if not OFFER_ID_RE.match(offer_id or ""):
            raise OfferError("unknown_offer", 404)
        offer = self.get(offer_id)
        if offer is None:
            raise OfferError("unknown_offer", 404)
        now = _now() if now is None else now
        if offer.state not in OPEN_STATES:
            same = offer.answer == _answer_value(choice, reason, snooze)
            if same:
                return offer, False, {"delivery": offer.delivery or "ok",
                                      "card_id": offer.card_created or None}
            raise OfferError("already_answered", 409, state=offer.state_at(now))
        if choice == "snooze" and offer.snooze_count >= 2:
            # O-6: "This offer has been snoozed twice. Accept or decline it." The third snooze is
            # refused even when the second one's +3 days would have pushed the offer past its TTL.
            raise OfferError("snooze_limit", 409, snooze_count=offer.snooze_count)
        if now > offer.expires_at:
            raise OfferError("expired", 409, expires_at=offer.expires_at)

        if choice == "accept":
            return self._accept(offer, now=now, device_id=device_id, owner_label=owner_label,
                                decision_id=decision_id)
        if choice == "decline":
            return self._decline(offer, reason=reason, note=note, now=now,
                                 device_id=device_id, owner_label=owner_label,
                                 decision_id=decision_id)
        if choice == "snooze":
            return self._snooze(offer, snooze=snooze, now=now, device_id=device_id,
                                owner_label=owner_label, decision_id=decision_id)
        raise OfferError("offer_shape", field="choice", allowed=["accept", "decline", "snooze"])

    def _accept(self, offer: Offer, *, now: int, device_id: str, owner_label: str,
                decision_id: str) -> tuple[Offer, bool, dict]:
        if not profile_exists(offer.profile):
            self._close(offer.id, state="failed", answer="accept", now=now, device_id=device_id,
                        owner_label=owner_label, decision_id=decision_id,
                        superseded="profile_unavailable", delivery="failed")
            raise OfferError("profile_unavailable", 409, profile=offer.profile)
        moved = self._evidence_moved_on(offer)
        if moved:
            self._close(offer.id, state="failed", answer="accept", now=now, device_id=device_id,
                        owner_label=owner_label, decision_id=decision_id,
                        superseded=moved, delivery="superseded")
            raise OfferError("superseded", 409, reason=moved)
        stamp = time.strftime("%Y-%m-%d %H:%M", time.gmtime(now)) + " UTC"
        who = owner_label or "owner"
        if offer.action == "start_card":
            result = _board.start_card(
                offer.card_board, offer.card_task_id,
                comment=f"Offer accepted via HQ ({who}, {stamp}).")
            if result is None:
                self._event_after(offer.id, "failed", now, {"action": "start_card"})
                raise OfferError("board_write_failed", 502, retryable=True)
            card_id = offer.card_task_id
        else:
            body = "\n".join([
                offer.ask,
                "",
                f"Why now: {offer.why}" if offer.why else "",
                f"Evidence: {offer.evidence_ref}",
                f"Accepted via HQ ({who}, {stamp}). Offer {offer.id}"
                + (f" · decision {decision_id}" if decision_id else ""),
                "",
                ACCEPT_FOOTER,
            ]).strip()
            card_id = _board.create_card(offer.card_board or "", title=offer.card_title or offer.ask,
                                        body=body, assignee=offer.profile)
            if not card_id:
                self._event_after(offer.id, "failed", now, {"action": "create_card"})
                raise OfferError("board_write_failed", 502, retryable=True)
            result = {"board": offer.card_board or "", "task_id": card_id}
        offer = self._close(offer.id, state="accepted", answer="accept", now=now,
                            device_id=device_id, owner_label=owner_label,
                            decision_id=decision_id, delivery="ok", card_created=card_id)
        audit("offer_accepted", offer_id=offer.id, profile=offer.profile, result=offer.action,
              task_id=card_id or None, device_id=device_id or None)
        return offer, True, {"delivery": "ok", "card": result, "card_id": card_id or None}

    def _decline(self, offer: Offer, *, reason: Any, note: Any, now: int, device_id: str,
                 owner_label: str, decision_id: str) -> tuple[Offer, bool, dict]:
        why = str(reason or "").strip()
        if why not in DECLINE_REASONS:
            raise OfferError("offer_shape", field="reason", allowed=list(DECLINE_REASONS))
        text = _text(note, "note", MAX_NOTE, required=False) if note else ""
        scope, seconds = _SUPPRESS_SCOPE[why]
        until = now + int(seconds) if scope == "until" and seconds else None
        with self._store._conn(write=True) as conn:
            conn.execute("INSERT INTO offer_suppressions (fingerprint, profile, reason, scope, until,"
                         " created_at) VALUES (?,?,?,?,?,?)",
                         (offer.fingerprint, offer.profile, why, scope, until, now))
        offer = self._close(offer.id, state="declined", answer=f"decline:{why}", reason=why,
                            note=text, now=now, device_id=device_id, owner_label=owner_label,
                            decision_id=decision_id, delivery="ok")
        self._maybe_pause(offer.profile, now)
        audit("offer_declined", offer_id=offer.id, profile=offer.profile, reason=why,
              device_id=device_id or None)
        return offer, True, {"delivery": "ok", "suppression": {"scope": scope, "until": until}}

    def _snooze(self, offer: Offer, *, snooze: Any, now: int, device_id: str, owner_label: str,
                decision_id: str) -> tuple[Offer, bool, dict]:
        try:
            count = int(snooze or (offer.snooze_count + 1))
        except (TypeError, ValueError):
            raise OfferError("offer_shape", field="snooze")
        if count not in (1, 2):
            raise OfferError("offer_shape", field="snooze", allowed=[1, 2])
        if count <= offer.snooze_count:
            raise OfferError("already_snoozed", 409, snooze_count=offer.snooze_count)
        until = next_morning_8(now) if count == 1 else now + 3 * 86400
        with self._store._conn(write=True) as conn:
            cur = conn.execute(
                "UPDATE offers SET state = 'snoozed', snooze_count = ?, snooze_until = ?,"
                " answer = ?, answered_at = ?, answered_by = ?, owner_label = ?, decision_id = ?,"
                " delivery = 'ok' WHERE id = ? AND state IN ('open', 'snoozed')",
                (count, until, f"snooze:{count}", now, device_id, owner_label, decision_id,
                 offer.id))
            if cur.rowcount != 1:
                raise OfferError("not_open", 409)
            self._event(conn, offer.id, "snoozed", now, {"snooze": count, "until": until})
            row = conn.execute(f"SELECT {_COLUMNS} FROM offers WHERE id = ?",
                               (offer.id,)).fetchone()
        return _row(row), True, {"delivery": "ok", "snoozed_until": until, "snooze": count}

    def _close(self, offer_id: str, *, state: str, answer: str, now: int, device_id: str,
               owner_label: str, decision_id: str, delivery: str = "ok",
               reason: str = "", note: str = "", card_created: str = "",
               superseded: str = "") -> Offer:
        with self._store._conn(write=True) as conn:
            conn.execute(
                "UPDATE offers SET state = ?, answer = ?, reason = ?, note = ?, answered_at = ?,"
                " answered_by = ?, owner_label = ?, decision_id = ?, delivery = ?, card_created = ?,"
                " superseded_reason = ?, snooze_until = NULL WHERE id = ?"
                " AND state IN ('open', 'snoozed')",
                (state, answer, reason or None, note or None, now, device_id, owner_label,
                 decision_id, delivery, card_created or "", superseded or "", offer_id))
            self._event(conn, offer_id, state if not superseded else "superseded", now,
                        {"answer": answer, "delivery": delivery,
                         **({"reason": superseded} if superseded else {})})
            row = conn.execute(f"SELECT {_COLUMNS} FROM offers WHERE id = ?",
                               (offer_id,)).fetchone()
        # The push that announced the group is done only when nothing is left open: it announces
        # the group ("2 offers waiting"), not the item (O-12).
        try:
            with self._store._conn() as conn:
                still_open = conn.execute(
                    "SELECT COUNT(*) FROM offers WHERE state IN ('open', 'snoozed')"
                    " AND expires_at >= ?", (now,)).fetchone()[0]
            if not still_open:
                Outbox(self._store).resolve_prefix("offer:", "closed")
        except Exception:  # pragma: no cover
            pass
        return _row(row)

    def _event_after(self, offer_id: str, kind: str, at: int, detail: dict) -> None:
        try:
            with self._store._conn(write=True) as conn:
                self._event(conn, offer_id, kind, at, detail)
        except sqlite3.Error:  # pragma: no cover
            pass

    def _maybe_pause(self, profile: str, now: int) -> None:
        """§4.3: 3 declines in 24 h pauses 24 h; 3 ``never`` in 30 days pauses 30 days."""
        with self._store._conn(write=True) as conn:
            declines = conn.execute(
                "SELECT COUNT(*) FROM offers WHERE profile = ? AND state = 'declined'"
                " AND answered_at > ?", (profile, now - 86400)).fetchone()[0]
            nevers = conn.execute(
                "SELECT COUNT(*) FROM offers WHERE profile = ? AND state = 'declined'"
                " AND reason = 'never' AND answered_at > ?",
                (profile, now - 30 * 86400)).fetchone()[0]
            if declines >= BREAKER_DECLINES_24H:
                conn.execute("INSERT INTO offer_pauses (profile, until, why, created_at)"
                             " VALUES (?,?,?,?)",
                             (profile, now + PAUSE_DECLINE_S, "declines_24h", now))
            elif nevers >= BREAKER_NEVER_30D:
                conn.execute("INSERT INTO offer_pauses (profile, until, why, created_at)"
                             " VALUES (?,?,?,?)",
                             (profile, now + PAUSE_NEVER_S, "never_30d", now))

    def paused(self, profile: str, *, now: Optional[int] = None) -> bool:
        now = _now() if now is None else now
        try:
            with self._store._conn() as conn:
                row = conn.execute("SELECT 1 FROM offer_pauses WHERE profile = ? AND until > ?"
                                   " LIMIT 1", (profile, now)).fetchone()
            return row is not None
        except sqlite3.Error:
            return False

    def suppress(self, offer_id: str) -> bool:
        """Is this fingerprint suppressed right now? (Declined offers carry the answer already.)"""
        offer = self.get(offer_id)
        if offer is None:
            return False
        try:
            with self._store._conn() as conn:
                row = conn.execute(
                    "SELECT 1 FROM offer_suppressions WHERE fingerprint = ?"
                    " AND (scope = 'forever' OR until IS NULL OR until > ?) LIMIT 1",
                    (offer.fingerprint, _now())).fetchone()
            return row is not None
        except sqlite3.Error:
            return False

    # -- withdraw ---------------------------------------------------------------------------

    def withdraw(self, offer_id: str, *, reason: Any = "", now: Optional[int] = None) -> Offer:
        """AC-OF-17: an agent pulls back an unopened offer. Nothing is delivered."""
        offer = self.get(offer_id)
        if offer is None:
            raise OfferError("unknown_offer", 404)
        if offer.state not in OPEN_STATES:
            raise OfferError("already_answered", 409, state=offer.state_at(now))
        text = _text(reason, "reason", MAX_REASON, required=False) or ""
        return self._close(offer.id, state="withdrawn", answer="withdraw", now=_now() if now is None else now,
                           device_id="", owner_label="", decision_id="", delivery="ok",
                           superseded=text)

    # -- reads ------------------------------------------------------------------------------

    def get(self, offer_id: str) -> Optional[Offer]:
        with self._store._conn() as conn:
            row = conn.execute(f"SELECT {_COLUMNS} FROM offers WHERE id = ?",
                               (offer_id,)).fetchone()
        return _row(row) if row else None

    def open(self, *, limit: int = 50, now: Optional[int] = None) -> list[Offer]:
        """Open and snoozed offers that have not expired, oldest first (the group's order)."""
        now = _now() if now is None else now
        with self._store._conn() as conn:
            rows = conn.execute(
                f"SELECT {_COLUMNS} FROM offers WHERE state IN ('open', 'snoozed')"
                " AND expires_at >= ? ORDER BY created_at, seq LIMIT ?",
                (now, max(1, min(int(limit), 200)))).fetchall()
        return [_row(r) for r in rows]

    def list(self, *, state: str = "all", limit: int = 50) -> list[Offer]:
        sql = f"SELECT {_COLUMNS} FROM offers"
        args: tuple = ()
        if state == "open":
            sql += " WHERE state IN ('open', 'snoozed') AND expires_at >= ?"
            args = (_now(),)
        sql += " ORDER BY created_at DESC, seq DESC LIMIT ?"
        args = args + (max(1, min(int(limit), 200)),)
        with self._store._conn() as conn:
            return [_row(r) for r in conn.execute(sql, args).fetchall()]

    def events(self, offer_id: str) -> list[dict]:
        with self._store._conn() as conn:
            rows = conn.execute("SELECT kind, at, detail FROM offer_events WHERE offer_id = ?"
                                " ORDER BY seq", (offer_id,)).fetchall()
        out = []
        for r in rows:
            try:
                detail = json.loads(r["detail"] or "{}")
            except ValueError:
                detail = {}
            out.append({"kind": r["kind"], "at": int(r["at"]), "detail": detail})
        return out

    def metrics(self, *, days: int = 14, now: Optional[int] = None) -> dict:
        now = _now() if now is None else now
        since = now - max(1, days) * 86400
        with self._store._conn() as conn:
            rows = [dict(r) for r in conn.execute(
                "SELECT profile, state, answer, reason, created_at, answered_at, expires_at"
                " FROM offers WHERE created_at >= ?", (since,)).fetchall()]
            refusals = [dict(r) for r in conn.execute(
                "SELECT profile, code, COUNT(*) AS n FROM offer_refusals WHERE at >= ?"
                " GROUP BY profile, code", (since,)).fetchall()]
        answered = [r for r in rows if r["answered_at"] and r["state"] in ("accepted", "declined")]
        accepted = [r for r in answered if r["state"] == "accepted"]
        expired = [r for r in rows if r["state"] in OPEN_STATES and r["expires_at"] < now]
        deltas = sorted(int(r["answered_at"] - r["created_at"]) for r in answered)
        median = 0
        if deltas:
            mid = len(deltas) // 2
            median = deltas[mid] if len(deltas) % 2 else (deltas[mid - 1] + deltas[mid]) // 2
        mix: dict[str, int] = {}
        for r in answered:
            if r["state"] == "declined" and r["reason"]:
                mix[r["reason"]] = mix.get(r["reason"], 0) + 1
        per_profile: dict[str, int] = {}
        for r in rows:
            per_profile[r["profile"]] = per_profile.get(r["profile"], 0) + 1
        return {
            "window_days": days, "raised": len(rows), "answered": len(answered),
            "accepted": len(accepted),
            "acceptance_rate": round(len(accepted) / len(answered), 3) if answered else 0.0,
            "expired": len(expired),
            "expired_rate": round(len(expired) / len(rows), 3) if rows else 0.0,
            "median_raise_to_answer_s": median,
            "decline_reasons": mix, "per_profile": per_profile,
            "refusals": refusals,
        }

    def counts(self, *, now: Optional[int] = None) -> dict:
        now = _now() if now is None else now
        with self._store._conn() as conn:
            open_now = conn.execute("SELECT COUNT(*) FROM offers WHERE state IN ('open', 'snoozed')"
                                    " AND expires_at >= ?", (now,)).fetchone()[0]
            snoozed = conn.execute("SELECT COUNT(*) FROM offers WHERE state = 'snoozed'"
                                   " AND expires_at >= ?", (now,)).fetchone()[0]
        return {"open": int(open_now), "snoozed": int(snoozed),
                "awake": int(open_now) - int(snoozed)}

    # -- class (a): the board watch ---------------------------------------------------------

    def detect_quiet_cards(self, *, now: Optional[int] = None) -> list[Offer]:
        """§6.1: offer the cards that could run now and have not moved for the quiet window.

        Detected here rather than by an agent: the sender already ticks, the board read is
        read-only, and nothing new leaves the box. Every bound in §4.3 still applies — a scan that
        finds ten cards still raises at most the ceilings allow.
        """
        policy = load_policy()
        if not policy.enabled:
            return []
        now = _now() if now is None else now
        out: list[Offer] = []
        for detail in _board.quiet_cards(policy.quiet_after_hours, self._boards, now=now):
            days = max(0, (now - detail["last_activity"]) // 86400)
            title = (detail["title"] or detail["task_id"]).strip()
            ask = f"Pick up {detail['task_id']} now?"[:MAX_ASK]
            why = (f"Quiet {days} d in {detail['status']}. Nothing is waiting on you."
                   if days else "Nothing is waiting on you.")[:MAX_WHY]
            if _looks_redacted(title):
                continue
            try:
                offer, duplicate = self.raise_offer(
                    profile=detail["assignee"], trigger="quiet_card",
                    evidence=f"task:{detail['board']}:{detail['task_id']}", ask=ask, why=why,
                    action="start_card", card={"board": detail["board"],
                                               "task_id": detail["task_id"]},
                    offer_source="connector", now=now)
            except OfferError:
                continue
            if not duplicate:
                out.append(offer)
        return out


def _answer_value(choice: Any, reason: Any, snooze: Any) -> str:
    if choice == "decline":
        return f"decline:{reason}"
    if choice == "snooze":
        return f"snooze:{snooze}"
    return "accept"


__all__ = [
    "ACCEPT_FOOTER", "ACTIONS", "DECLINE_REASONS", "OFFER_ID_RE", "OFFER_TTL_S", "Offer",
    "OfferError", "Offers", "OffersPolicy", "action_line", "fingerprint", "load_policy",
    "next_morning_8", "profile_exists", "worker_profile",
]
