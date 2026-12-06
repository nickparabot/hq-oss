"""Decision log (AC-26, PRD 8.1, SR-6): every answer given in HQ is recorded on the backend
BEFORE it is delivered, and the record is append-only.

Flow (app, A6/S8):

1. ``POST /api/plugins/hq/decisions`` with the item, the snapshot the human saw and the answer.
   The connector stamps ``decided_by`` from the authenticated device session (never from the
   body), ``decided_at`` from its own clock, and ``backend_id``. Retrying with the same
   ``client_ref`` returns the same record (idempotent), so a flaky network can't double-record.
2. The app delivers the answer (``approval.respond`` / clarify response on ``/api/ws``; comment and
   unblock on the Kanban API for ``needs_input``; a decision event for merge/deploy asks in C3).
3. ``POST /api/plugins/hq/decisions/<id>/delivery`` appends the outcome:
   ``ok | superseded | expired | failed`` (+ reason). ``failed`` may be followed by more attempts;
   after ``ok``, ``superseded`` or ``expired`` the record is closed (409).

There is no update or delete, in the API or in SQL (triggers in ``schema.py``). Phase (b)
shipping off-box (SR-27) reads ``seq`` in order.
"""
from __future__ import annotations

import json
import re
import secrets
import sqlite3
import time
from dataclasses import dataclass
from typing import Any, Optional

ITEM_KINDS = ("approval", "clarify", "sudo", "needs_input", "merge", "deploy",
              "question",  # 1a: a blocking question answered in the HQ Inbox
              "offer")  # an agent-initiated offer (offers.py): accept | decline:<reason> | snooze:<n>
RESULTS = ("ok", "superseded", "expired", "failed")
TERMINAL_RESULTS = frozenset({"ok", "superseded", "expired"})
CLIENT_REF_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
ITEM_REF_RE = re.compile(r"^[A-Za-z0-9_.:/#@-]{1,200}$")
PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
DECISION_ID_RE = re.compile(r"^dec_[A-Za-z0-9_-]{22}$")

MAX_QUESTION = 16000
MAX_OPTION = 500
MAX_OPTIONS = 20
MAX_CHOSEN = 500
MAX_FREE_TEXT = 4000
MAX_REASON = 300


class DecisionError(Exception):
    def __init__(self, code: str, status: int = 422):
        super().__init__(code)
        self.code = code
        self.status = status


@dataclass(frozen=True)
class Delivery:
    result: str
    reason: str
    device_id: str
    recorded_at: int

    def as_dict(self) -> dict:
        return {"result": self.result, "reason": self.reason, "device_id": self.device_id,
                "recorded_at": self.recorded_at}


@dataclass(frozen=True)
class Decision:
    seq: int
    id: str
    backend_id: str
    device_id: str
    owner_label: str
    client_ref: str
    item_kind: str
    item_ref: str
    profile: str
    question_snapshot: str
    options_snapshot: tuple[str, ...]
    recommended: Optional[str]
    chosen: str
    free_text: Optional[str]
    decided_at: int
    surface: str
    deliveries: tuple[Delivery, ...] = ()

    @property
    def delivery_result(self) -> Optional[str]:
        return self.deliveries[-1].result if self.deliveries else None

    @property
    def delivered_at(self) -> Optional[int]:
        for d in self.deliveries:
            if d.result == "ok":
                return d.recorded_at
        return None

    def as_dict(self) -> dict:
        last = self.deliveries[-1] if self.deliveries else None
        return {
            "decision_id": self.id, "seq": self.seq, "backend_id": self.backend_id,
            "item_kind": self.item_kind, "item_ref": self.item_ref, "profile": self.profile,
            "question_snapshot": self.question_snapshot, "options_snapshot": list(self.options_snapshot),
            "recommended": self.recommended, "chosen": self.chosen, "free_text": self.free_text,
            "decided_by": {"device_id": self.device_id, "owner_label": self.owner_label},
            "decided_at": self.decided_at, "delivered_at": self.delivered_at,
            "delivery_result": last.result if last else None, "delivery_reason": last.reason if last else None,
            "deliveries": [d.as_dict() for d in self.deliveries], "surface": self.surface,
        }


def _text(value: Any, name: str, max_len: int, *, required: bool = True, allow_newlines: bool = True) -> Optional[str]:
    if value is None and not required:
        return None
    if not isinstance(value, str) or (required and not value.strip()):
        raise DecisionError(f"bad_{name}")
    if len(value) > max_len:
        raise DecisionError(f"{name}_too_long")
    keep = "\n\t" if allow_newlines else ""
    if any((ord(c) < 32 and c not in keep) or ord(c) == 127 for c in value):
        raise DecisionError(f"bad_{name}")
    return value


def validate(body: dict) -> dict:
    """Check a POST /decisions body. Unknown keys are refused so the app can't believe it
    recorded a field the backend dropped."""
    allowed = {"client_ref", "item_kind", "item_ref", "profile", "question_snapshot", "options_snapshot",
               "recommended", "chosen", "free_text"}
    if not isinstance(body, dict) or set(body) - allowed:
        raise DecisionError("invalid_request", 400)
    client_ref = body.get("client_ref")
    if not isinstance(client_ref, str) or not CLIENT_REF_RE.match(client_ref):
        raise DecisionError("bad_client_ref")
    kind = body.get("item_kind")
    if kind not in ITEM_KINDS:
        raise DecisionError("bad_item_kind")
    item_ref = body.get("item_ref")
    if not isinstance(item_ref, str) or not ITEM_REF_RE.match(item_ref):
        raise DecisionError("bad_item_ref")
    profile = body.get("profile", "") or ""
    if profile and (not isinstance(profile, str) or not PROFILE_RE.match(profile)):
        raise DecisionError("bad_profile")
    question = _text(body.get("question_snapshot"), "question_snapshot", MAX_QUESTION)
    options = body.get("options_snapshot", [])
    if not isinstance(options, list) or len(options) > MAX_OPTIONS:
        raise DecisionError("bad_options_snapshot")
    options = [_text(o, "option", MAX_OPTION, allow_newlines=False) for o in options]
    recommended = _text(body.get("recommended"), "recommended", MAX_OPTION, required=False, allow_newlines=False)
    chosen = _text(body.get("chosen"), "chosen", MAX_CHOSEN, allow_newlines=False)
    free_text = _text(body.get("free_text"), "free_text", MAX_FREE_TEXT, required=False)
    # Approvals on the phone are once/deny only (A-5, B.6); sudo/secret prompts are deny only (D-2).
    if kind == "approval" and chosen not in ("once", "deny"):
        raise DecisionError("approval_choice_not_allowed")
    if kind == "sudo" and chosen != "deny":
        raise DecisionError("sudo_choice_not_allowed")
    # Merge/deploy asks (C3, AC-52): Approve, Request changes (text required) or Hold. Delivered as
    # a decision to the agent; never a merge or deploy call (R6).
    # An offer answer is one tap, and its vocabulary is closed (spec O-4, O-13): accept, one of the
    # four decline reasons, or snooze 1/2. "Approve"/"hold" are asks, never offers.
    if kind == "offer":
        if not item_ref.startswith("offer:") or chosen.split(":")[0] not in ("accept", "decline", "snooze"):
            raise DecisionError("offer_choice_not_allowed")
        if chosen.startswith("decline:") and chosen.split(":", 1)[1] not in (
                "not_now", "wrong_approach", "already_done", "never"):
            raise DecisionError("offer_choice_not_allowed")
        if chosen.startswith("snooze:") and chosen.split(":", 1)[1] not in ("1", "2"):
            raise DecisionError("offer_choice_not_allowed")
    if kind in ("merge", "deploy"):
        if chosen not in ("approve", "request_changes", "hold"):
            raise DecisionError("ask_choice_not_allowed")
        if not item_ref.startswith("ask:"):
            raise DecisionError("bad_item_ref")
        if chosen == "request_changes" and not (free_text or "").strip():
            raise DecisionError("free_text_required")
    return {"client_ref": client_ref, "item_kind": kind, "item_ref": item_ref, "profile": profile,
            "question_snapshot": question, "options_snapshot": options, "recommended": recommended,
            "chosen": chosen, "free_text": free_text}


class DecisionLog:
    def __init__(self, store):
        self.store = store

    def record(self, fields: dict, *, device_id: str, owner_label: str, backend_id: str,
               now: Optional[int] = None) -> tuple[Decision, bool]:
        """Append a record; returns ``(decision, created)``. Same ``(device, client_ref)`` again
        returns the existing record (created False) if it matches, else ``client_ref_reused``."""
        now = int(time.time()) if now is None else now
        with self.store._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM decisions WHERE device_id = ? AND client_ref = ?",
                               (device_id, fields["client_ref"])).fetchone()
            if row is not None:
                existing = _load(conn, row)
                if (existing.item_kind, existing.item_ref, existing.chosen) != (
                        fields["item_kind"], fields["item_ref"], fields["chosen"]):
                    raise DecisionError("client_ref_reused", 409)
                return existing, False
            decision_id = "dec_" + secrets.token_urlsafe(16)
            conn.execute(
                "INSERT INTO decisions (id, backend_id, device_id, owner_label, client_ref, item_kind, item_ref,"
                " profile, question_snapshot, options_snapshot, recommended, chosen, free_text, decided_at,"
                " surface) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'hq')",
                (decision_id, backend_id, device_id, owner_label[:64], fields["client_ref"], fields["item_kind"],
                 fields["item_ref"], fields["profile"], fields["question_snapshot"],
                 json.dumps(fields["options_snapshot"]), fields["recommended"], fields["chosen"],
                 fields["free_text"], now))
            row = conn.execute("SELECT * FROM decisions WHERE id = ?", (decision_id,)).fetchone()
            return _load(conn, row), True

    def add_delivery(self, decision_id: str, *, result: str, reason: str, device_id: str,
                     now: Optional[int] = None) -> Decision:
        if result not in RESULTS:
            raise DecisionError("bad_result")
        reason = _text(reason or "", "reason", MAX_REASON, required=False, allow_newlines=False) or ""
        now = int(time.time()) if now is None else now
        with self.store._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM decisions WHERE id = ?", (decision_id,)).fetchone()
            if row is None:
                raise DecisionError("unknown_decision", 404)
            decision = _load(conn, row)
            if decision.device_id != device_id:
                # Only the deciding device reports how its own delivery went.
                raise DecisionError("not_your_decision", 403)
            if decision.delivery_result in TERMINAL_RESULTS:
                if decision.delivery_result == result:
                    return decision  # idempotent retry of the same report
                raise DecisionError("delivery_closed", 409)
            conn.execute("INSERT INTO decision_deliveries (decision_id, result, reason, device_id, recorded_at)"
                         " VALUES (?, ?, ?, ?, ?)", (decision_id, result, reason, device_id, now))
            return _load(conn, row)

    def get(self, decision_id: str) -> Optional[Decision]:
        with self.store._conn() as conn:
            row = conn.execute("SELECT * FROM decisions WHERE id = ?", (decision_id,)).fetchone()
            return _load(conn, row) if row else None

    def list(self, *, profile: Optional[str] = None, item_kind: Optional[str] = None,
             before_seq: Optional[int] = None, limit: int = 50) -> list[Decision]:
        sql, params = "SELECT * FROM decisions WHERE 1=1", []
        if profile:
            sql += " AND profile = ?"
            params.append(profile)
        if item_kind:
            sql += " AND item_kind = ?"
            params.append(item_kind)
        if before_seq is not None:
            sql += " AND seq < ?"
            params.append(int(before_seq))
        sql += " ORDER BY seq DESC LIMIT ?"
        params.append(max(1, min(int(limit), 200)))
        with self.store._conn() as conn:
            return [_load(conn, r) for r in conn.execute(sql, params).fetchall()]


def _load(conn: sqlite3.Connection, row: sqlite3.Row) -> Decision:
    deliveries = tuple(
        Delivery(result=d["result"], reason=d["reason"], device_id=d["device_id"], recorded_at=d["recorded_at"])
        for d in conn.execute("SELECT * FROM decision_deliveries WHERE decision_id = ? ORDER BY seq",
                              (row["id"],)).fetchall())
    return Decision(
        seq=row["seq"], id=row["id"], backend_id=row["backend_id"], device_id=row["device_id"],
        owner_label=row["owner_label"], client_ref=row["client_ref"], item_kind=row["item_kind"],
        item_ref=row["item_ref"], profile=row["profile"], question_snapshot=row["question_snapshot"],
        options_snapshot=tuple(json.loads(row["options_snapshot"])), recommended=row["recommended"],
        chosen=row["chosen"], free_text=row["free_text"], decided_at=row["decided_at"],
        surface=row["surface"], deliveries=deliveries)
