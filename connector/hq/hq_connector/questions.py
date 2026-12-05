"""Non-expiring blocking questions (Phase 1a, spec §3/§4; scope PR #245 §0).

What this module owns:

* the policy that decides whether a question is ``blocking`` (spec §3: the category decides, not
  the agent; an agent may override with a one-line ``blocking_reason``, and every override is
  counted);
* creating a question with its **resume checkpoint** and the **call-brief fields captured at park
  time** (gate item 7: Phase 3 must never re-prompt);
* the park transition (``pending_park`` -> ``open``) driven by ``kanban_schedule``;
* the **bounded answer** (P1-3): a stored option, or a quoted fact of at most 280 characters.
  Everything longer is a non-injected note;
* the append-only **accept log outside hq.db** (A1 condition 4) and the reconciliation that
  compares it with the answered rows;
* the metrics gate item 9 needs (median blocked -> answered, parked > 24 h, blocking rate).

Phase 1a answers are **unsigned**: ``verified`` is always 0 and every read path labels them
``answered via HQ (unsigned, pre-1-sec)`` (A1 condition 1). An answer is not an authorization
(A1 condition 2): nothing here touches an approval gate.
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

from .audit import audit
from .questions_schema import SCHEMA as QUESTIONS_SCHEMA
from .store import hermes_root

_log = logging.getLogger("hq_connector")

QUESTION_ID_RE = re.compile(r"^q_[A-Za-z0-9_-]{20}$")

# spec §3: the server-side policy decides what is blocking.
CATEGORIES = ("prod", "spend", "external_publish", "legal", "security", "data_destruction",
              "missing_fact", "other")
DEFAULT_BLOCKING_CATEGORIES = ("prod", "spend", "external_publish", "legal", "security",
                               "data_destruction", "missing_fact")

MAX_QUESTION = 4000
MAX_OPTION = 500
MAX_OPTIONS = 10
MAX_FACT = 280          # P1-3: the only free text that is ever injected
MAX_FREE_TEXT = 4000    # kept as a note, never injected
MAX_BLOCKING_REASON = 400
MAX_CHECKPOINT = 20000
MAX_BRIEF_BYTES = 8000
MAX_BRIEF_CONTEXT = 3
MAX_BRIEF_BULLET = 500
MAX_BRIEF_FIELD = 300
MAX_QUESTIONS_PER_ASK = 3

# Call brief (spec §6.2). Captured at park time so Phase 3 never re-prompts (gate item 7).
BRIEF_FIELDS = ("agent", "voice_id", "question", "context", "options", "recommendation",
                "cost_of_waiting", "voice_resolvable")

UNSIGNED_LABEL = "answered via HQ (unsigned, pre-1-sec)"


class QuestionError(Exception):
    """Refusal with a stable ``code`` the tool, the CLI and the route can return as-is."""

    def __init__(self, code: str, status: int = 422, **extra: Any):
        super().__init__(code)
        self.code = code
        self.status = status
        self.extra = extra


# ---- policy (spec §3) ------------------------------------------------------------------------

@dataclass(frozen=True)
class Policy:
    enabled: bool = False
    blocking_categories: frozenset[str] = frozenset()

    def is_blocking_category(self, category: str) -> bool:
        return category in self.blocking_categories


def _profile_config_path(profile: Optional[str]) -> Path:
    root = hermes_root()
    if not profile or profile == "default":
        return root / "config.yaml"
    return root / "profiles" / profile / "config.yaml"


def current_profile() -> str:
    raw = os.environ.get("HERMES_HOME", "").strip()
    if raw:
        home = Path(os.path.expanduser(raw))
        if home.parent.name == "profiles":
            return home.name
    return "default"


def load_policy(profile: Optional[str] = None) -> Policy:
    """``hq.blocking_questions`` of the asking profile's own ``config.yaml``.

    ``enabled`` is off unless a profile opts in, which is what makes the canary (linus first)
    a config change rather than a code change.
    """
    from .config import _load_yaml
    try:
        cfg = _load_yaml(_profile_config_path(profile or current_profile()))
    except Exception:
        return Policy()
    section = cfg.get("hq") if isinstance(cfg, dict) else None
    section = section.get("blocking_questions") if isinstance(section, dict) else None
    if not isinstance(section, dict) or section.get("enabled") is not True:
        return Policy(False, frozenset())
    cats = section.get("blocking_categories")
    if not isinstance(cats, list) or not all(isinstance(c, str) for c in cats):
        cats = list(DEFAULT_BLOCKING_CATEGORIES)
    known = [c for c in (str(x).strip().lower() for x in cats) if c in CATEGORIES]
    return Policy(True, frozenset(known))


# ---- worker identity (P1-6) ------------------------------------------------------------------

@dataclass(frozen=True)
class WorkerIdentity:
    profile: str
    agent: str
    board: str
    task_id: str
    run_id: str
    session_id: str

    def as_dict(self) -> dict:
        return {"profile": self.profile, "agent": self.agent, "board": self.board,
                "task_id": self.task_id, "run_id": self.run_id}


def worker_identity(**kw: Any) -> Optional[WorkerIdentity]:
    """Identity of the calling worker, from the environment the dispatcher set, never from args.

    ``HERMES_KANBAN_TASK`` is the authoritative marker: no worker context, no question.
    """
    task_id = (os.environ.get("HERMES_KANBAN_TASK") or "").strip()
    if not task_id:
        return None
    profile = (os.environ.get("HERMES_KANBAN_ASSIGNEE") or os.environ.get("HERMES_PROFILE")
               or current_profile() or "default").strip()
    return WorkerIdentity(
        profile=profile,
        agent=(os.environ.get("HERMES_KANBAN_ASSIGNEE") or profile).strip(),
        board=(os.environ.get("HERMES_KANBAN_BOARD") or "default").strip() or "default",
        task_id=task_id,
        run_id=(os.environ.get("HERMES_KANBAN_RUN_ID") or "").strip(),
        session_id=str(kw.get("session_id") or "").strip(),
    )


# ---- helpers ---------------------------------------------------------------------------------

def _now() -> int:
    return int(time.time())


def _norm(text: str) -> str:
    return re.sub(r"\s+", " ", str(text or "")).strip().casefold()


def fingerprint(question: str, options: list[str]) -> str:
    """Identity of a question for the loop check: normalised text plus normalised options.

    Two questions that a human would read the same share a fingerprint, so re-asking an answered
    one is refused and a third park on it routes the card to ``needs_input`` (P9).
    """
    joined = "\x00".join([_norm(question)] + [_norm(o) for o in options])
    return hashlib.sha256(joined.encode("utf-8")).hexdigest()


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _text(value: Any, name: str, max_len: int, *, required: bool = True,
          allow_newlines: bool = True) -> Optional[str]:
    if value is None and not required:
        return None
    if not isinstance(value, str) or (required and not value.strip()):
        raise QuestionError(f"bad_{name}")
    if len(value) > max_len:
        raise QuestionError(f"{name}_too_long", max=max_len)
    keep = "\n\t" if allow_newlines else ""
    if any((ord(c) < 32 and c not in keep) or ord(c) == 127 for c in value):
        raise QuestionError(f"bad_{name}")
    return value.strip() if name != "question" else value.strip()


def _options(value: Any) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list) or len(value) > MAX_OPTIONS:
        raise QuestionError("bad_options", max=MAX_OPTIONS)
    out: list[str] = []
    for item in value:
        opt = _text(item, "option", MAX_OPTION, allow_newlines=False)
        if opt in out:
            raise QuestionError("duplicate_option")
        out.append(opt)
    return out


def brief_json(brief: Any, *, agent: str, question: str, options: list[str],
               recommended: Optional[str]) -> str:
    """The §6.2 call brief, validated and bounded. Recorded at park time, never re-prompted."""
    if brief is None:
        brief = {}
    if not isinstance(brief, dict):
        raise QuestionError("bad_brief")
    unknown = set(brief) - set(BRIEF_FIELDS)
    if unknown:
        raise QuestionError("bad_brief", unknown=sorted(unknown))
    out: dict[str, Any] = {"agent": agent, "question": question, "options": list(options)}
    if recommended:
        out["recommendation"] = recommended
    context = brief.get("context") or []
    if not isinstance(context, list) or len(context) > MAX_BRIEF_CONTEXT:
        raise QuestionError("bad_brief_context", max=MAX_BRIEF_CONTEXT)
    bullets = [_text(c, "brief_context", MAX_BRIEF_BULLET, allow_newlines=False) for c in context]
    if bullets:
        out["context"] = [b for b in bullets if b]
    for key in ("voice_id", "cost_of_waiting"):
        value = brief.get(key)
        if value is not None:
            out[key] = _text(value, f"brief_{key}", MAX_BRIEF_FIELD, allow_newlines=False,
                             required=False) or ""
    if "voice_resolvable" in brief:
        if not isinstance(brief["voice_resolvable"], bool):
            raise QuestionError("bad_brief")
        out["voice_resolvable"] = brief["voice_resolvable"]
    if "recommendation" in brief and brief["recommendation"] is not None:
        out["recommendation"] = _text(brief["recommendation"], "brief_recommendation",
                                      MAX_BRIEF_FIELD, allow_newlines=False, required=False) or ""
    blob = json.dumps(out, separators=(",", ":"), sort_keys=True)
    if len(blob.encode("utf-8")) > MAX_BRIEF_BYTES:
        raise QuestionError("brief_too_long", max=MAX_BRIEF_BYTES)
    return blob


def _checkpoint(value: Any) -> tuple[str, str, str]:
    """``(checkpoint, sha256, kind)``. A path to an existing file is hashed as a file (P1-4)."""
    text = _text(value, "checkpoint", MAX_CHECKPOINT)
    assert text is not None
    candidate = Path(os.path.expanduser(text))
    try:
        if "\n" not in text and candidate.is_file():
            return text, _sha(candidate.read_text(encoding="utf-8", errors="replace")), "file"
    except OSError:
        pass
    return text, _sha(text), "text"


def verify_checkpoint(q: "Question") -> tuple[bool, str]:
    """P1-4: is the checkpoint the worker will resume from still the one it wrote?"""
    if not q.checkpoint_sha:
        return False, "no checkpoint"
    try:
        if q.checkpoint_kind == "file":
            path = Path(os.path.expanduser(q.checkpoint))
            if not path.is_file():
                return False, "checkpoint file is gone"
            actual = _sha(path.read_text(encoding="utf-8", errors="replace"))
        else:
            actual = _sha(q.checkpoint)
    except OSError as exc:
        return False, f"checkpoint unreadable ({type(exc).__name__})"
    return (actual == q.checkpoint_sha), ("" if actual == q.checkpoint_sha else "checkpoint changed")


@dataclass(frozen=True)
class Question:
    seq: int
    id: str
    board: str
    task_id: str
    profile: str
    agent: str
    session_id: str
    run_id: str
    category: str
    qtype: str
    category_blocking: bool
    blocking_reason: str
    question: str
    options: tuple[str, ...]
    recommended: Optional[str]
    allow_fact: bool
    checkpoint: str
    checkpoint_sha: str
    checkpoint_kind: str
    brief: dict
    fingerprint: str
    state: str
    created_at: int
    parked_at: Optional[int]
    answered_at: Optional[int]
    answer: Optional[str]
    answer_kind: Optional[str]
    free_text: Optional[str]
    verified: bool
    answer_decision_id: str
    answered_by: str
    owner_label: str
    resumed_run_id: str

    @property
    def is_open(self) -> bool:
        return self.state in ("pending_park", "open")

    def bounded_answer(self) -> Optional[str]:
        """P1-3: what may be injected on resume. Nothing else is ever injected."""
        if self.answer_kind == "option":
            return self.answer
        if self.answer_kind == "fact":
            return f'"{self.answer}"'
        return None

    def as_dict(self, *, detail: bool = False) -> dict:
        out = {
            "question_id": self.id, "board": self.board, "task_id": self.task_id,
            "profile": self.profile, "agent": self.agent, "category": self.category,
            "type": self.qtype, "blocking_reason": self.blocking_reason or None,
            "question": self.question, "options": list(self.options),
            "recommended": self.recommended, "state": self.state,
            # 1a app (HQ Inbox): what answer shapes this question takes. A fact is offered only
            # when the worker allowed one and gave no options (P1-3).
            "allow_fact": self.allow_fact,
            "created_at": self.created_at, "parked_at": self.parked_at,
            "answered_at": self.answered_at, "answer": self.answer,
            "answer_kind": self.answer_kind, "verified": self.verified,
            "answer_label": UNSIGNED_LABEL if self.state == "answered" else None,
            "answered_by": self.owner_label or None,
            "waiting": self.state == "open",
        }
        if detail:
            out["free_text"] = self.free_text
            out["checkpoint_sha"] = self.checkpoint_sha
            out["brief"] = self.brief
            out["resumed"] = bool(self.resumed_run_id)
        return out


def _row(r: sqlite3.Row) -> Question:
    try:
        options = tuple(json.loads(r["options"] or "[]"))
    except ValueError:
        options = ()
    try:
        brief = json.loads(r["brief_json"] or "{}")
    except ValueError:
        brief = {}
    return Question(
        seq=r["seq"], id=r["id"], board=r["board"], task_id=r["task_id"], profile=r["profile"],
        agent=r["agent"], session_id=r["session_id"], run_id=r["run_id"], category=r["category"],
        qtype=r["qtype"], category_blocking=bool(r["category_blocking"]),
        blocking_reason=r["blocking_reason"], question=r["question"], options=options,
        recommended=r["recommended"], allow_fact=bool(r["allow_fact"]), checkpoint=r["checkpoint"],
        checkpoint_sha=r["checkpoint_sha"], checkpoint_kind=r["checkpoint_kind"],
        brief=brief if isinstance(brief, dict) else {}, fingerprint=r["fingerprint"],
        state=r["state"], created_at=int(r["created_at"]), parked_at=r["parked_at"],
        answered_at=r["answered_at"], answer=r["answer"], answer_kind=r["answer_kind"],
        free_text=r["free_text"], verified=bool(r["verified"]),
        answer_decision_id=r["answer_decision_id"], answered_by=r["answered_by"],
        owner_label=r["owner_label"], resumed_run_id=r["resumed_run_id"] or "")


# ---- accept log (A1 condition 4) -------------------------------------------------------------

def answer_log_path() -> Path:
    override = os.environ.get("HQ_QUESTION_LOG", "").strip()
    if override:
        return Path(os.path.expanduser(override))
    return hermes_root() / "hq" / "question-answers.log"


def _append_accept(q: Question, *, user: str, hq_session_id: str, at: int) -> None:
    """One line per accepted answer, outside hq.db, so a row written any other way shows up."""
    path = answer_log_path()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    line = json.dumps({"question_id": q.id, "user": user, "hq_session_id": hq_session_id,
                       "ts": at, "answer_kind": q.answer_kind, "board": q.board,
                       "task_id": q.task_id}, separators=(",", ":"), sort_keys=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, (line + "\n").encode("utf-8"))
    finally:
        os.close(fd)


def read_answer_log() -> list[dict]:
    path = answer_log_path()
    if not path.is_file():
        return []
    out: list[dict] = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            out.append({"question_id": "", "unparseable": True})
            continue
        if isinstance(rec, dict) and isinstance(rec.get("question_id"), str):
            out.append(rec)
        else:
            out.append({"question_id": "", "unparseable": True})
    return out


# ---- the log ---------------------------------------------------------------------------------

class Questions:
    def __init__(self, store):
        self._store = store

    # -- writes ---------------------------------------------------------------------------

    def create(self, *, identity: WorkerIdentity, policy: Policy, question: str,
               options: Any = None, recommended: Any = None, category: str = "other",
               blocking: Optional[bool] = None, blocking_reason: Any = None,
               checkpoint: Any = None, brief: Any = None, allow_fact: bool = True,
               now: Optional[int] = None) -> Question:
        if not policy.enabled:
            raise QuestionError("blocking_questions_disabled", 409)
        cat = str(category or "other").strip().lower()
        if cat not in CATEGORIES:
            raise QuestionError("bad_category", categories=list(CATEGORIES))
        opts = _options(options)
        text = _text(question, "question", MAX_QUESTION)
        assert text is not None
        if len(opts) == 0 and not allow_fact:
            raise QuestionError("no_answer_possible")
        rec = _text(recommended, "recommended", MAX_OPTION, required=False, allow_newlines=False)
        if rec and opts and rec not in opts:
            raise QuestionError("recommended_not_an_option")
        reason = _text(blocking_reason, "blocking_reason", MAX_BLOCKING_REASON,
                       required=False, allow_newlines=False) or ""
        category_blocking = policy.is_blocking_category(cat)
        override = False
        if category_blocking:
            qtype = "blocking"
        elif blocking:
            if not reason:
                raise QuestionError("blocking_reason_required")
            qtype, override = "blocking", True
        else:
            qtype = "advisory"
        cp, cp_sha, cp_kind = _checkpoint(checkpoint)
        brief_blob = brief_json(brief, agent=identity.agent, question=text, options=opts,
                                recommended=rec)
        fp = fingerprint(text, opts)
        now = _now() if now is None else now
        qid = "q_" + secrets.token_urlsafe(15)
        with self._store._conn(write=True) as conn:
            history = conn.execute(
                "SELECT state FROM task_questions WHERE board = ? AND task_id = ? AND fingerprint = ?"
                " ORDER BY seq", (identity.board, identity.task_id, fp)
            ).fetchall()
            if any(r["state"] in ("open", "pending_park") for r in history):
                raise QuestionError("already_open")  # the card is already waiting on this
            if any(r["state"] == "answered" for r in history):
                raise QuestionError("already_answered")
            if len(history) >= 2:
                # P9: the third park on one fingerprint is over-escalation, not a question.
                raise QuestionError("loop_breaker", 409)
            conn.execute(
                "INSERT INTO task_questions (id, board, task_id, profile, agent, session_id, run_id,"
                " category, qtype, category_blocking, blocking_reason, question, options,"
                " recommended, allow_fact, checkpoint, checkpoint_sha, checkpoint_kind, brief_json,"
                " fingerprint, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,"
                " ?, ?, ?, ?, ?, ?, 'pending_park', ?)",
                (qid, identity.board, identity.task_id, identity.profile, identity.agent,
                 identity.session_id, identity.run_id, cat, qtype, 1 if category_blocking else 0,
                 reason, text, json.dumps(opts, separators=(",", ":")), rec,
                 1 if allow_fact else 0, cp, cp_sha, cp_kind, brief_blob, fp, now))
            row = conn.execute("SELECT * FROM task_questions WHERE id = ?", (qid,)).fetchone()
        audit("question_asked", profile=identity.profile, kind=cat, result=qtype,
              question_id=qid, task_id=identity.task_id, board=identity.board,
              reason=(reason or None))
        if override:
            audit("question_override", profile=identity.profile, question_id=qid,
                  task_id=identity.task_id, board=identity.board, reason=reason)
        return _row(row)

    def mark_parked(self, question_ids: list[str], *, now: Optional[int] = None) -> int:
        """``pending_park`` -> ``open`` when the worker's ``kanban_schedule`` succeeded."""
        if not question_ids:
            return 0
        now = _now() if now is None else now
        marks = ",".join("?" for _ in question_ids)
        with self._store._conn(write=True) as conn:
            cur = conn.execute(
                f"UPDATE task_questions SET state = 'open', parked_at = ? WHERE state = 'pending_park'"
                f" AND id IN ({marks})", (now, *question_ids))
            return cur.rowcount

    def orphan(self, question_ids: list[str], *, now: Optional[int] = None) -> int:
        """``open`` -> ``orphaned``: the card this question was parked on stopped waiting on it.

        Connector-authored and deliberately narrow: the caller must have READ the end
        (``board.task_wait_state(...) == "ended"``). An unreadable board leaves the row open and in
        the bucket — an error path may not resolve a wait, because a failed read returns the same
        empty answer as a clean one.
        """
        if not question_ids:
            return 0
        marks = ",".join("?" for _ in question_ids)
        with self._store._conn(write=True) as conn:
            cur = conn.execute(
                f"UPDATE task_questions SET state = 'orphaned' WHERE state = 'open'"
                f" AND id IN ({marks})", (*question_ids,))
            return cur.rowcount

    def cancel(self, question_ids: list[str]) -> int:
        if not question_ids:
            return 0
        marks = ",".join("?" for _ in question_ids)
        with self._store._conn(write=True) as conn:
            cur = conn.execute(
                f"UPDATE task_questions SET state = 'cancelled' WHERE state = 'pending_park'"
                f" AND id IN ({marks})", tuple(question_ids))
            return cur.rowcount

    def answer(self, question_id: str, *, answer: Any, answer_kind: Optional[str] = None,
               free_text: Any = None, device_id: str = "", owner_label: str = "",
               decision_id: str = "", hq_session_id: str = "",
               now: Optional[int] = None) -> tuple[Question, bool]:
        """Record the human's answer. First writer wins; an idempotent retry returns the same row.

        ``answer`` is a stored option or a fact of at most ``MAX_FACT`` characters (P1-3).
        ``free_text`` is a note: stored, never injected.
        """
        if not QUESTION_ID_RE.match(question_id or ""):
            raise QuestionError("unknown_question", 404)
        q = self.get(question_id)
        if q is None:
            raise QuestionError("unknown_question", 404)
        if q.state == "answered":
            same = (q.answer == (answer or "").strip()
                    and (answer_kind is None or q.answer_kind == answer_kind))
            if same:
                return q, False
            raise QuestionError("already_answered", 409)
        if q.state in ("pending_park", "cancelled"):
            raise QuestionError("not_open", 409)
        text = _text(answer, "answer", MAX_FACT if answer_kind != "option" else MAX_OPTION,
                     allow_newlines=False)
        assert text is not None
        kind = answer_kind
        if kind is None:
            kind = "option" if text in q.options else "fact"
        if kind not in ("option", "fact"):
            raise QuestionError("bad_answer_kind")
        if kind == "option":
            if not q.options:
                raise QuestionError("question_has_no_options")
            if text not in q.options:
                raise QuestionError("answer_not_an_option")
            text = text
        else:
            if not q.allow_fact:
                raise QuestionError("fact_not_allowed")
            if len(text) > MAX_FACT:
                raise QuestionError("answer_too_long", max=MAX_FACT)
        note = _text(free_text, "free_text", MAX_FREE_TEXT, required=False) if free_text else None
        now = _now() if now is None else now
        with self._store._conn(write=True) as conn:
            cur = conn.execute(
                "UPDATE task_questions SET state = 'answered', answered_at = ?, answer = ?,"
                " answer_kind = ?, free_text = ?, verified = 0, answer_decision_id = ?,"
                " answered_by = ?, owner_label = ? WHERE id = ? AND state = 'open'",
                (now, text, kind, note, decision_id, device_id, owner_label, question_id))
            if cur.rowcount != 1:
                fresh = conn.execute("SELECT * FROM task_questions WHERE id = ?",
                                     (question_id,)).fetchone()
                if fresh is not None and fresh["state"] == "answered":
                    return _row(fresh), False
                raise QuestionError("not_open", 409)
            row = conn.execute("SELECT * FROM task_questions WHERE id = ?",
                               (question_id,)).fetchone()
        answered = _row(row)
        # A1 condition 4: the line goes outside hq.db; a failure here is an incident, not a
        # silently unaudited answer, so it is raised and the reconciliation catches the row.
        try:
            _append_accept(answered, user=f"hq:{device_id}" if device_id else "hq",
                           hq_session_id=hq_session_id or decision_id, at=now)
        except OSError as exc:
            _log.error("hq-connector: question accept log write failed: %s", type(exc).__name__)
            raise QuestionError("answer_log_failed", 500) from exc
        try:  # the push that announced the question is done
            from .outbox import Outbox
            Outbox(self._store).resolve_by_dedupe(f"q:{question_id}", "answered")
        except Exception as exc:  # pragma: no cover - a push row must never block an answer
            _log.debug("hq-connector: question push resolve failed: %s", type(exc).__name__)
        audit("question_answered", question_id=question_id, device_id=device_id or None,
              decision_id=decision_id or None, profile=answered.profile or None,
              result=kind, task_id=answered.task_id, board=answered.board)
        return answered, True

    def mark_resumed(self, question_id: str, run_id: str) -> None:
        try:
            with self._store._conn(write=True) as conn:
                conn.execute("UPDATE task_questions SET resumed_run_id = ? WHERE id = ?",
                             (run_id or "", question_id))
        except Exception as exc:  # pragma: no cover - never break a prompt
            _log.warning("hq-connector: resumed marker failed: %s", type(exc).__name__)

    # -- reads ----------------------------------------------------------------------------

    def get(self, question_id: str) -> Optional[Question]:
        with self._store._conn() as conn:
            row = conn.execute("SELECT * FROM task_questions WHERE id = ?",
                               (question_id,)).fetchone()
        return _row(row) if row else None

    def _rows(self, sql: str, args: tuple = ()) -> list[Question]:
        with self._store._conn() as conn:
            rows = conn.execute(sql, args).fetchall()
        return [_row(r) for r in rows]

    def open_for_task(self, board: str, task_id: str) -> list[Question]:
        """Questions still waiting on a human for this card (``pending_park`` or ``open``)."""
        return self._rows(
            "SELECT * FROM task_questions WHERE board = ? AND task_id = ?"
            " AND state IN ('pending_park', 'open') ORDER BY seq", (board, task_id))

    def answered_for_task(self, board: str, task_id: str) -> list[Question]:
        return self._rows(
            "SELECT * FROM task_questions WHERE board = ? AND task_id = ? AND state = 'answered'"
            " ORDER BY answered_at DESC, seq DESC LIMIT 20", (board, task_id))

    def open(self, *, limit: int = 200) -> list[Question]:
        return self._rows(
            "SELECT * FROM task_questions WHERE state = 'open' ORDER BY COALESCE(parked_at,"
            " created_at) LIMIT ?", (max(1, min(int(limit), 500)),))

    def answered(self, *, since: Optional[int] = None, limit: int = 1000) -> list[Question]:
        if since is None:
            return self._rows("SELECT * FROM task_questions WHERE state = 'answered'"
                              " ORDER BY answered_at DESC LIMIT ?", (limit,))
        return self._rows("SELECT * FROM task_questions WHERE state = 'answered' AND answered_at"
                          " >= ? ORDER BY answered_at DESC LIMIT ?", (since, limit))

    def has_any_open(self, board: str) -> bool:
        return bool(self._rows("SELECT * FROM task_questions WHERE board = ? AND state = 'open'"
                               " LIMIT 1", (board,)))

    def open_task_ids(self, board: str) -> set[str]:
        return {q.task_id for q in self._rows(
            "SELECT * FROM task_questions WHERE board = ? AND state = 'open'", (board,))}

    # -- metrics (gate item 9) --------------------------------------------------------------

    def metrics(self, *, days: int = 7, now: Optional[int] = None) -> dict:
        now = _now() if now is None else now
        since = now - max(1, days) * 86400
        with self._store._conn() as conn:
            answered = [r for r in conn.execute(
                "SELECT agent, profile, category, parked_at, created_at, answered_at FROM"
                " task_questions WHERE state = 'answered' AND answered_at >= ?"
                " ORDER BY answered_at", (since,)).fetchall()]
            asked = [r for r in conn.execute(
                "SELECT agent, qtype, category, created_at FROM task_questions WHERE created_at"
                " >= ?", (since,)).fetchall()]
            parked = [r for r in conn.execute(
                "SELECT parked_at, created_at FROM task_questions WHERE state = 'open'").fetchall()]
        deltas = sorted((r["answered_at"] - (r["parked_at"] or r["created_at"])) for r in answered)
        median = 0
        if deltas:
            mid = len(deltas) // 2
            median = deltas[mid] if len(deltas) % 2 else (deltas[mid - 1] + deltas[mid]) // 2
        stale = sum(1 for r in parked
                    if now - (r["parked_at"] or r["created_at"]) > 24 * 3600)
        per_agent: dict[str, dict[str, Any]] = {}
        for r in asked:
            row = per_agent.setdefault(str(r["agent"] or ""), {"asked": 0, "blocking": 0,
                                                               "answered": 0})
            row["asked"] += 1
            if r["qtype"] == "blocking":
                row["blocking"] += 1
        for r in answered:
            per_agent.setdefault(str(r["agent"] or ""), {"asked": 0, "blocking": 0,
                                                         "answered": 0})["answered"] += 1
        for row in per_agent.values():
            row["blocking_rate"] = round(row["blocking"] / row["asked"], 3) if row["asked"] else 0.0
        return {
            "window_days": days, "asked": len(asked), "answered": len(answered),
            "open": len(parked), "parked_over_24h": stale,
            "alert": stale > 5,  # gate item 9: alert above 5 parked > 24 h
            "median_blocked_to_answered_s": median,
            "per_agent": per_agent,
        }


# ---- reconciliation (A1 condition 4) ---------------------------------------------------------

def reconcile(store, *, now: Optional[int] = None) -> dict:
    """Every answered row must have a log line, and every log line an answered row."""
    log = read_answer_log()
    logged = [str(r["question_id"]) for r in log if isinstance(r.get("question_id"), str) and r["question_id"]]
    logged_set = set(logged)
    with store._conn() as conn:
        rows = conn.execute("SELECT id, state, task_id, board FROM task_questions"
                            " WHERE state = 'answered'").fetchall()
    answered_ids = {r["id"] for r in rows}
    missing = sorted(answered_ids - logged_set)
    orphan = sorted(logged_set - answered_ids)
    unparseable = sum(1 for r in log if r.get("unparseable"))
    # The same id twice in the log is a duplicate accept line: first writer wins, so it is a bug.
    dupes = sorted({qid for qid in logged if logged.count(qid) > 1})
    out = {
        "checked_at": _now() if now is None else now,
        "log_path": str(answer_log_path()),
        "answered_rows": len(answered_ids),
        "log_lines": len(log),
        "missing_log_line": missing,
        "orphan_log_line": orphan,
        "duplicate_log_line": dupes,
        "unparseable_lines": unparseable,
    }
    out["ok"] = not (missing or orphan or dupes or unparseable)
    return out


# ---- rollout check (gate item 10) ------------------------------------------------------------

def rollout_status(exclude: tuple[str, ...] = ("hqtest",)) -> dict:
    """Is the hq plugin loaded in every worker profile, with the ``hq_questions`` toolset?

    ``hermes hq doctor`` prints this: gate item 10 is that the plugin is enabled in all 11 worker
    profiles, because a profile that does not load it falls back to today's guessing behaviour.
    """
    from .config import _load_yaml
    root = hermes_root()
    rows: list[dict] = []
    pdir = root / "profiles"
    names = sorted(d.name for d in pdir.iterdir()
                   if d.is_dir() and not d.name.startswith(".")) if pdir.is_dir() else []
    for name in names:
        if name in exclude:
            continue
        base = pdir / name
        cfg = _load_yaml(base / "config.yaml")
        hq = cfg.get("hq") if isinstance(cfg, dict) else None
        enabled = cfg.get("plugins", {}).get("enabled") if isinstance(cfg, dict) else None
        enabled_list = [str(x) for x in enabled] if isinstance(enabled, list) else []
        toolsets = (cfg.get("platform_toolsets") or {}).get("cli") if isinstance(cfg, dict) else None
        toolset_list = [str(x) for x in toolsets] if isinstance(toolsets, list) else []
        feature = (hq.get("blocking_questions") if isinstance(hq, dict) else None) or {}
        problems: list[str] = []
        if "hq" not in enabled_list:
            problems.append("plugins.enabled does not include hq")
        if not (base / "plugins" / "hq").exists():
            problems.append("profiles/{}/plugins/hq is missing".format(name))
        if "hq_questions" not in toolset_list:
            problems.append("platform_toolsets.cli does not include hq_questions")
        rows.append({"profile": name, "plugin_enabled": not problems,
                     "feature_enabled": feature.get("enabled") is True, "problems": problems})
    return {"profiles": rows, "count": len(rows),
            "all_plugin_enabled": all(r["plugin_enabled"] for r in rows) if rows else False,
            "feature_enabled_in": [r["profile"] for r in rows if r["feature_enabled"]]}
