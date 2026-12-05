"""Merge and deploy asks (C3 / PRD S6, 8.1 rows 4-5, 8.4; AC-29, AC-30, AC-52; R6).

An ask is an agent asking a human "may I merge / deploy?". The human's answer (Approve, Request
changes, Hold) is a **decision delivered to that agent**. The agent then runs its own gate (CI,
signoff, review rules) and merges or deploys itself, or declines. Nothing here, and nothing the app
can reach, calls a merge or deploy API (R6; ``tests/test_integrations_r6.py``).

Lifecycle (append-only, ``schema.py``)::

    open --answer--> answered(approve | request_changes | hold) --agent--> agent_done | agent_declined
    open --agent withdraws / card leaves review--> withdrawn
    open --expires_at passes--> expired (derived; nothing is written)

Sources:

* ``agent``: ``hermes hq ask merge|deploy ...`` (any profile, any process; prints the ask id).
  The agent reads the answer with ``hermes hq ask status|wait <id>`` and reports its gate's
  outcome with ``hermes hq ask done|declined <id>``.
* ``kanban``: a card in ``review`` whose body or comments link a PR in an allowlisted repo
  (PRD 8.1 row 4). The answer is also posted on the card as
  ``Decision via HQ (<owner label>, <UTC time>): ...`` so the reviewing worker sees it.

The connector refuses to raise an ask for an integration that is off (AC-21: "integration asks if
enabled").
"""
from __future__ import annotations

import logging
import re
import secrets
import sqlite3
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional

from .integrations import APP_NAME_RE, ENV_RE, REPO_RE, SHA_RE, IntegrationSettings, find_pr_links
from .outbox import enqueue

_log = logging.getLogger("hq_connector")

ASK_KINDS = ("merge", "deploy")
ANSWERS = ("approve", "request_changes", "hold")
RECOMMENDATIONS = ("approve", "request_changes", "hold", "")
OUTCOMES = ("done", "declined")
ASK_ID_RE = re.compile(r"^ask_[A-Za-z0-9_-]{16}$")
FULL_SHA_RE = re.compile(r"^[0-9a-f]{40}$")  # SR-11 / Security N-C2: a deploy ask binds one exact commit
ASK_TTL_S = 7 * 24 * 3600
MAX_TITLE = 300
MAX_REASON = 4000
MAX_TEXT = 4000
MAX_OUTCOME = 500

ANSWER_LABEL = {
    ("merge", "approve"): "Approve merge", ("merge", "request_changes"): "Request changes", ("merge", "hold"): "Hold",
    ("deploy", "approve"): "Approve deploy", ("deploy", "request_changes"): "Request changes", ("deploy", "hold"): "Hold",
}


class AskError(Exception):
    def __init__(self, code: str, status: int = 422, **extra: Any):
        super().__init__(code)
        self.code = code
        self.status = status
        self.extra = extra


@dataclass(frozen=True)
class AskEvent:
    type: str
    answer: str
    text: str
    sha: str
    decision_id: str
    device_id: str
    owner_label: str
    at: int

    def as_dict(self) -> dict:
        return {"type": self.type, "answer": self.answer or None, "text": self.text or None,
                "decision_id": self.decision_id or None, "by": self.owner_label or None, "at": self.at}


@dataclass(frozen=True)
class Ask:
    seq: int
    id: str
    kind: str
    source: str
    profile: str
    board: str
    task_id: str
    repo: str
    pr_number: Optional[int]
    head_sha: str
    app: str
    environment: str
    commit_sha: str
    title: str
    reason: str
    recommended: str
    created_at: int
    expires_at: int
    events: tuple[AskEvent, ...] = ()

    def answer_event(self) -> Optional[AskEvent]:
        return next((e for e in self.events if e.type == "answered"), None)

    def outcome_event(self) -> Optional[AskEvent]:
        return next((e for e in self.events if e.type in ("agent_done", "agent_declined")), None)

    def state(self, now: Optional[int] = None) -> str:
        now = int(time.time()) if now is None else now
        if any(e.type == "withdrawn" for e in self.events):
            return "withdrawn"
        outcome = self.outcome_event()
        if outcome is not None:
            return outcome.type
        if self.answer_event() is not None:
            return "answered"
        return "expired" if now >= self.expires_at else "open"

    @property
    def item_ref(self) -> str:
        return f"ask:{self.id}"

    def target(self) -> dict:
        if self.kind == "merge":
            return {"type": "pr", "repo": self.repo, "number": self.pr_number, "head_sha": self.head_sha or None}
        return {"type": "deploy", "app": self.app, "environment": self.environment, "commit": self.commit_sha or None}

    def outcome(self) -> Optional[dict]:
        ev = self.outcome_event()
        if ev is None:
            return None
        if ev.type == "agent_declined":
            return {"result": "declined", "reason": ev.text, "at": ev.at, "label": f"Agent declined: {ev.text}"}
        verb = "merged" if self.kind == "merge" else "deployed"
        return {"result": "done", "reason": ev.text or None, "at": ev.at, "label": f"Agent {verb}"}

    def as_dict(self, now: Optional[int] = None) -> dict:
        ans = self.answer_event()
        return {
            "ask_id": self.id, "item_ref": self.item_ref, "kind": self.kind, "tier": "T1", "source": self.source,
            "profile": self.profile, "board": self.board or None, "task_id": self.task_id or None,
            "target": self.target(), "title": self.title, "reason": self.reason,
            "recommended": self.recommended or None, "created_at": self.created_at, "expires_at": self.expires_at,
            "state": self.state(now),
            "answer": ({"answer": ans.answer, "label": ANSWER_LABEL[(self.kind, ans.answer)], "text": ans.text or None,
                        "sha": ans.sha or None, "decision_id": ans.decision_id, "by": ans.owner_label,
                        "at": ans.at} if ans else None),
            "agent_outcome": self.outcome(),
            "options": [ANSWER_LABEL[(self.kind, a)] for a in ANSWERS],
        }


def _text(value: Any, name: str, max_len: int, *, required: bool = False, newlines: bool = True) -> str:
    if value is None or value == "":
        if required:
            raise AskError(f"bad_{name}")
        return ""
    if not isinstance(value, str):
        raise AskError(f"bad_{name}")
    value = value.strip()
    if required and not value:
        raise AskError(f"bad_{name}")
    if len(value) > max_len:
        raise AskError(f"{name}_too_long")
    keep = "\n\t" if newlines else ""
    if any((ord(c) < 32 and c not in keep) or ord(c) == 127 for c in value):
        raise AskError(f"bad_{name}")
    return value


class AskLog:
    def __init__(self, store, integrations: IntegrationSettings, *, clock: Callable[[], float] = time.time):
        self.store = store
        self.s = integrations
        self.clock = clock

    def _now(self) -> int:
        return int(self.clock())

    # ---- create ------------------------------------------------------------------------------

    def create_merge(self, *, repo: str, pr_number: int, recommended: str, reason: str, title: str = "",
                     head_sha: str = "", profile: str = "", board: str = "", task_id: str = "",
                     source: str = "agent", dedupe_key: Optional[str] = None,
                     ttl_s: int = ASK_TTL_S) -> tuple[Ask, bool]:
        if not self.s.github_enabled:
            raise AskError("github_disabled", 409)
        if not isinstance(repo, str) or not REPO_RE.match(repo) or not self.s.repo_allowed(repo):
            raise AskError("repo_not_allowed")
        if not isinstance(pr_number, int) or not 0 < pr_number < 10_000_000:
            raise AskError("bad_pr_number")
        if head_sha and not SHA_RE.match(head_sha):
            raise AskError("bad_head_sha")
        return self._create("merge", source=source, profile=profile, board=board, task_id=task_id, repo=repo,
                            pr_number=pr_number, head_sha=head_sha, title=title, reason=reason,
                            recommended=recommended, ttl_s=ttl_s,
                            dedupe_key=dedupe_key or f"agent:{secrets.token_urlsafe(12)}")

    def create_deploy(self, *, app: str, recommended: str, reason: str, environment: str = "", commit_sha: str = "",
                      title: str = "", profile: str = "", board: str = "", task_id: str = "",
                      ttl_s: int = ASK_TTL_S) -> tuple[Ask, bool]:
        if not self.s.deploy_enabled:
            raise AskError("deploy_disabled", 409)
        cfg = self.s.app(app) if isinstance(app, str) and APP_NAME_RE.match(app) else None
        if cfg is None:
            raise AskError("app_not_allowed")
        environment = environment or cfg.environment
        if not ENV_RE.match(environment) or environment != cfg.environment:
            raise AskError("bad_environment")
        # Security N-C2 (SR-11): an Approve must bind to one exact commit, so a deploy ask without
        # a full 40-hex commit is refused here (and `--commit` is required on the CLI).
        if not commit_sha:
            raise AskError("commit_required")
        if not isinstance(commit_sha, str) or not FULL_SHA_RE.match(commit_sha):
            raise AskError("bad_commit")
        return self._create("deploy", source="agent", profile=profile, board=board, task_id=task_id, app=app,
                            environment=environment, commit_sha=commit_sha, title=title, reason=reason,
                            recommended=recommended, ttl_s=ttl_s,
                            dedupe_key=f"agent:{secrets.token_urlsafe(12)}")

    def _create(self, kind: str, *, source: str, dedupe_key: str, recommended: str, reason: str, title: str,
                ttl_s: int, profile: str = "", board: str = "", task_id: str = "", repo: str = "",
                pr_number: Optional[int] = None, head_sha: str = "", app: str = "", environment: str = "",
                commit_sha: str = "") -> tuple[Ask, bool]:
        if recommended not in RECOMMENDATIONS or (source == "agent" and not recommended):
            raise AskError("bad_recommended")  # PRD 8.1: the asking agent's recommendation is required
        reason = _text(reason, "reason", MAX_REASON, required=(source == "agent"))
        title = _text(title, "title", MAX_TITLE, newlines=False)
        if profile and not re.match(r"^[a-z0-9][a-z0-9_-]{0,63}$", profile):
            raise AskError("bad_profile")
        now = self._now()
        ttl_s = max(300, min(int(ttl_s), 30 * 24 * 3600))
        with self.store._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM asks WHERE dedupe_key = ?", (dedupe_key,)).fetchone()
            if row is not None:
                return _load(conn, row), False
            ask_id = "ask_" + secrets.token_urlsafe(12)
            conn.execute(
                "INSERT INTO asks (id, kind, source, dedupe_key, profile, board, task_id, repo, pr_number, head_sha,"
                " app, environment, commit_sha, title, reason, recommended, created_at, expires_at)"
                " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (ask_id, kind, source, dedupe_key[:256], profile, board[:64], task_id[:64], repo, pr_number, head_sha,
                 app, environment, commit_sha, title, reason, recommended, now, now + ttl_s))
            # Content-free push: ids only (R4). The phone fetches /events/<e> -> /asks/<id>.
            enqueue(conn, f"{kind}_ask", dedupe_key=f"ask:{ask_id}", profile=profile, ref_id=ask_id,
                    board=board, now=now)
            row = conn.execute("SELECT * FROM asks WHERE id = ?", (ask_id,)).fetchone()
            return _load(conn, row), True

    # ---- read --------------------------------------------------------------------------------

    def get(self, ask_id: str) -> Optional[Ask]:
        if not isinstance(ask_id, str) or not ASK_ID_RE.match(ask_id):
            return None
        with self.store._conn() as conn:
            row = conn.execute("SELECT * FROM asks WHERE id = ?", (ask_id,)).fetchone()
            return _load(conn, row) if row else None

    def list(self, *, state: Optional[str] = None, limit: int = 50) -> list[Ask]:
        now = self._now()
        with self.store._conn() as conn:
            rows = conn.execute("SELECT * FROM asks ORDER BY seq DESC LIMIT ?", (max(1, min(int(limit), 500)) * 4,)).fetchall()
            asks = [_load(conn, r) for r in rows]
        if state:
            asks = [a for a in asks if a.state(now) == state]
        return asks[:limit]

    def open(self) -> list[Ask]:
        """Open asks for integrations that are on, oldest first."""
        now = self._now()
        with self.store._conn() as conn:
            rows = conn.execute("SELECT * FROM asks WHERE expires_at > ? ORDER BY created_at, seq", (now,)).fetchall()
            asks = [_load(conn, r) for r in rows]
        on = {"merge": self.s.github_enabled, "deploy": self.s.deploy_enabled}
        return [a for a in asks if a.state(now) == "open" and on[a.kind]]

    def outcome_for_decision(self, decision_id: str) -> Optional[dict]:
        """AC-30: the agent's outcome for the ask a decision answered, read alongside the decision
        record (which itself is never changed)."""
        with self.store._conn() as conn:
            ev = conn.execute("SELECT ask_id FROM ask_events WHERE decision_id = ? AND type = 'answered'",
                              (decision_id,)).fetchone()
            if ev is None:
                return None
            row = conn.execute("SELECT * FROM asks WHERE id = ?", (ev["ask_id"],)).fetchone()
            ask = _load(conn, row) if row else None
        return ask.outcome() if ask else None

    def require_enabled(self, ask: "Ask") -> None:
        """409 ``github_disabled`` / ``deploy_disabled`` when the ask's integration is off (N-C3)."""
        if ask.kind == "merge" and not self.s.github_enabled:
            raise AskError("github_disabled", 409)
        if ask.kind == "deploy" and not self.s.deploy_enabled:
            raise AskError("deploy_disabled", 409)

    # ---- answer (from the phone, after the decision record exists: AC-26) -------------------

    def answer(self, ask_id: str, *, answer: str, text: str, decision_id: str, device_id: str,
               owner_label: str, sha: str = "") -> tuple[Ask, bool]:
        """Append the answer. Returns ``(ask, created)``; the same decision again is idempotent.
        Raises ``already_answered`` (409, AC-27), ``expired`` (410) or ``withdrawn`` (409)."""
        if answer not in ANSWERS:
            raise AskError("bad_answer")
        text = _text(text, "text", MAX_TEXT, required=(answer == "request_changes"))
        now = self._now()
        with self.store._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM asks WHERE id = ?", (ask_id,)).fetchone()
            if row is None:
                raise AskError("unknown_ask", 404)
            ask = _load(conn, row)
            # Security N-C3: once the integration is off the ask is hidden (``open()``); it can't be
            # answered either. Checked before idempotency so nothing is delivered for it.
            self.require_enabled(ask)
            prior = ask.answer_event()
            if prior is not None:
                if prior.decision_id == decision_id:
                    return ask, False
                raise AskError("already_answered", 409, answered_at=prior.at, surface="hq", by=prior.owner_label)
            state = ask.state(now)
            if state == "withdrawn":
                raise AskError("withdrawn", 409)
            if state == "expired":
                raise AskError("expired", 410)
            if answer == "approve" and ask.kind == "deploy" and not FULL_SHA_RE.match(ask.commit_sha or ""):
                raise AskError("commit_required", 409)  # N-C2: a legacy unbound deploy ask can't be approved
            conn.execute(
                "INSERT INTO ask_events (ask_id, type, answer, text, sha, decision_id, device_id, owner_label, at)"
                " VALUES (?, 'answered', ?, ?, ?, ?, ?, ?, ?)",
                (ask_id, answer, text, sha if SHA_RE.match(sha or "") else "", decision_id, device_id,
                 owner_label[:64], now))
            _resolve_push(conn, ask_id, f"answered_{answer}", now)
            return _load(conn, row), True

    # ---- agent side ----------------------------------------------------------------------------

    def report(self, ask_id: str, *, outcome: str, reason: str = "") -> Ask:
        """The agent's gate result after an answer (AC-30). Once only."""
        if outcome not in OUTCOMES:
            raise AskError("bad_outcome")
        reason = _text(reason, "reason", MAX_OUTCOME, required=(outcome == "declined"), newlines=False)
        now = self._now()
        with self.store._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM asks WHERE id = ?", (ask_id,)).fetchone()
            if row is None:
                raise AskError("unknown_ask", 404)
            ask = _load(conn, row)
            if ask.answer_event() is None:
                raise AskError("not_answered", 409)
            if ask.outcome_event() is not None:
                raise AskError("outcome_already_reported", 409)
            conn.execute("INSERT INTO ask_events (ask_id, type, text, at) VALUES (?, ?, ?, ?)",
                         (ask_id, f"agent_{outcome}", reason, now))
            return _load(conn, row)

    def withdraw(self, ask_id: str, *, reason: str = "") -> Ask:
        now = self._now()
        reason = _text(reason, "reason", MAX_OUTCOME, newlines=False)
        with self.store._conn(write=True) as conn:
            row = conn.execute("SELECT * FROM asks WHERE id = ?", (ask_id,)).fetchone()
            if row is None:
                raise AskError("unknown_ask", 404)
            ask = _load(conn, row)
            if ask.state(now) != "open":
                raise AskError("not_open", 409)
            conn.execute("INSERT INTO ask_events (ask_id, type, text, at) VALUES (?, 'withdrawn', ?, ?)",
                         (ask_id, reason, now))
            _resolve_push(conn, ask_id, "withdrawn", now)
            return _load(conn, row)

    # ---- Kanban review cards (PRD 8.1 row 4) -------------------------------------------------

    def sync_kanban(self, cards: list[dict]) -> None:
        """``cards``: review cards ``{board, task_id, title, assignee, text}``. Each linked PR in an
        allowlisted repo becomes an open ask (once); asks whose card left review are withdrawn."""
        if not self.s.github_enabled:
            return
        live: set[str] = set()
        for c in cards:
            for repo, number in find_pr_links(c.get("text") or ""):
                if not self.s.repo_allowed(repo):
                    continue
                key = f"kanban:{c['board']}:{c['task_id']}:{repo.lower()}#{number}"
                live.add(key)
                try:
                    self.create_merge(repo=repo, pr_number=number, recommended="", reason="", source="kanban",
                                      title=(c.get("title") or "")[:MAX_TITLE].replace("\n", " "),
                                      profile=c.get("assignee") or "", board=c["board"], task_id=c["task_id"],
                                      dedupe_key=key)
                except AskError as exc:
                    _log.debug("hq-connector: kanban ask skipped: %s", exc.code)
                break  # one ask per card: the first linked PR
        for ask in self.open():
            if ask.source == "kanban" and self._dedupe(ask.id) not in live:
                try:
                    self.withdraw(ask.id, reason="card left review")
                except AskError:
                    pass

    def _dedupe(self, ask_id: str) -> str:
        with self.store._conn() as conn:
            row = conn.execute("SELECT dedupe_key FROM asks WHERE id = ?", (ask_id,)).fetchone()
        return row["dedupe_key"] if row else ""


def _resolve_push(conn: sqlite3.Connection, ask_id: str, resolution: str, now: int) -> None:
    conn.execute(
        "UPDATE push_events SET resolved_at = ?, resolution = ?,"
        " state = CASE WHEN state = 'pending' THEN 'cancelled' ELSE state END"
        " WHERE dedupe_key = ? AND resolved_at IS NULL", (now, resolution[:32], f"ask:{ask_id}"))


def _load(conn: sqlite3.Connection, row: sqlite3.Row) -> Ask:
    events = tuple(
        AskEvent(type=e["type"], answer=e["answer"], text=e["text"], sha=e["sha"], decision_id=e["decision_id"],
                 device_id=e["device_id"], owner_label=e["owner_label"], at=e["at"])
        for e in conn.execute("SELECT * FROM ask_events WHERE ask_id = ? ORDER BY seq", (row["id"],)).fetchall())
    return Ask(seq=row["seq"], id=row["id"], kind=row["kind"], source=row["source"], profile=row["profile"],
               board=row["board"], task_id=row["task_id"], repo=row["repo"], pr_number=row["pr_number"],
               head_sha=row["head_sha"], app=row["app"], environment=row["environment"],
               commit_sha=row["commit_sha"], title=row["title"], reason=row["reason"],
               recommended=row["recommended"], created_at=row["created_at"], expires_at=row["expires_at"],
               events=events)


def decision_comment(ask: Ask, *, owner_label: str, at: int) -> str:
    """The Kanban comment that delivers an answer to the reviewing worker (PRD 8.1, AC-25 form)."""
    ans = ask.answer_event()
    assert ans is not None
    when = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(at))
    label = ANSWER_LABEL[(ask.kind, ans.answer)]
    what = f"{ask.repo}#{ask.pr_number}" if ask.kind == "merge" else f"{ask.app} ({ask.environment})"
    sha = ans.sha or ask.head_sha or ask.commit_sha
    line = f"Decision via HQ ({owner_label or 'HQ'}, {when}): {label} of {what}" + (f" at {sha[:12]}" if sha else "") + "."
    if ans.text:
        line += f"\n\n{ans.text}"
    if ans.answer == "approve":
        verb = "merge" if ask.kind == "merge" else "deploy"
        # Security N-C4: the approval binds one head; say so in full, not as a 12-char prefix.
        line += (f"\n\nApproved: {verb} only this exact head {sha}. If it has moved, ask again."
                 if sha else "")
        line += ("\n\nThis is a decision, not a merge: you own the gate. Run it; if it refuses, report "
                 f"`hermes hq ask declined {ask.id} --reason \"...\"`, else `hermes hq ask done {ask.id}`.")
    return line
