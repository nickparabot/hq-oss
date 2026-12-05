"""C3 routes (PRD S6): read-only integrations and merge/deploy asks, under ``/api/plugins/hq/``.

Device bearer (or operator session) behind the normal dashboard gate. New edge-allowlist rows
are listed in ``docs/protocol/connector-integrations.md`` ("Edge allowlist").

R6: none of these routes, and nothing they call, can merge or deploy. ``POST asks/<id>/answer``
records a DECISION for the asking agent; the agent runs its own gate.
"""
from __future__ import annotations

import logging
import re
from typing import Any, Callable, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from . import audit as _audit
from . import board as _board
from .asks import ASK_ID_RE, AskError, AskLog, decision_comment
from .decisions import DecisionError, DecisionLog
from .integrations import (
    REPO_RE, SHA_RE, DeployReader, GitHubReader, IntegrationError, load_integrations, public_summary)
from .ratelimit import SlidingWindowLimiter

_log = logging.getLogger("hq_connector")

answer_limiter = SlidingWindowLimiter(60, 600.0)  # per device
read_limiter = SlidingWindowLimiter(240, 600.0)  # per caller; each miss can spawn `gh`
OWNER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$")


def _err(exc: IntegrationError | AskError) -> JSONResponse:
    body = {"error": exc.code, **getattr(exc, "extra", {})}
    return JSONResponse(body, status_code=exc.status)


def ask_items(p, settings=None) -> list[dict]:
    """Inbox rows for open asks (AC-21: integration asks, only when the integration is on). Kanban
    review cards with a linked PR are turned into asks first (PRD 8.1 row 4)."""
    s = settings or load_integrations()
    log = AskLog(p.store, s)
    if s.github_enabled:
        try:
            log.sync_kanban(_board.review_cards())
        except Exception as exc:  # the inbox must not fail on a board read
            _log.warning("hq-connector: review-card sync failed: %s", type(exc).__name__)
    return [{
        "item_ref": a.item_ref, "event_id": None, "kind": a.kind, "tier": "T1", "source": "ask",
        "profile": a.profile, "opened_at": a.created_at,
        "target": {**a.target(), "type": "ask", "ask_id": a.id},
        "ask": {"title": a.title, "reason": a.reason, "recommended": a.recommended or None,
                "origin": a.source, "board": a.board or None, "task_id": a.task_id or None},
    } for a in log.open()]


def with_outcome(p, d) -> dict:
    """AC-30: a merge/deploy decision plus the agent's outcome, read beside the record. The
    decision record itself never changes."""
    out = d.as_dict()
    if d.item_kind in ("merge", "deploy"):
        out["agent_outcome"] = AskLog(p.store, load_integrations()).outcome_for_decision(d.id)
    return out


def add_routes(router: APIRouter, provider: Callable[[], Any], session: Callable[[Request], Any],
               device_id_of: Callable[[Any], Optional[str]]) -> None:

    def caller(request: Request) -> str:
        sess = session(request)
        key = device_id_of(sess) or f"op:{getattr(sess, 'user_id', '')}"
        if not read_limiter.allow(key):
            raise HTTPException(status_code=429, detail="rate_limited")
        return key

    # ---- integrations: read-only status (AC-51, 8.4) ------------------------------------------

    @router.get("/integrations")
    async def integrations_summary(request: Request) -> Any:
        session(request)
        s = load_integrations()
        return public_summary(s)

    @router.get("/integrations/github/prs")
    async def github_prs(request: Request, repo: str = "") -> Any:
        caller(request)
        s = load_integrations()
        reader = GitHubReader(s)
        repos = [repo] if repo else list(s.repos)
        if repo and not REPO_RE.match(repo):
            return JSONResponse({"error": "repo_not_allowed"}, status_code=404)
        out, errors = [], []
        try:
            for r in repos:
                try:
                    out.extend(reader.list_prs(r))
                except IntegrationError as exc:
                    if exc.code in ("github_disabled", "repo_not_allowed"):
                        raise
                    errors.append({"repo": r, "error": exc.code})
        except IntegrationError as exc:
            return _err(exc)
        return {"prs": out, "errors": errors}

    @router.get("/integrations/github/prs/{owner}/{name}/{number}")
    async def github_pr(owner: str, name: str, number: int, request: Request) -> Any:
        caller(request)
        if not OWNER_RE.match(owner) or not OWNER_RE.match(name):
            return JSONResponse({"error": "repo_not_allowed"}, status_code=404)
        try:
            return GitHubReader(load_integrations()).pr(f"{owner}/{name}", number)
        except IntegrationError as exc:
            return _err(exc)

    @router.get("/integrations/deploy/apps")
    async def deploy_apps(request: Request) -> Any:
        caller(request)
        try:
            return {"apps": DeployReader(load_integrations()).list()}
        except IntegrationError as exc:
            return _err(exc)

    @router.get("/integrations/deploy/apps/{app}")
    async def deploy_app(app: str, request: Request) -> Any:
        caller(request)
        try:
            return DeployReader(load_integrations()).status(app)
        except IntegrationError as exc:
            return _err(exc)

    # ---- asks (8.1 rows 4-5; AC-29, AC-30, AC-52) -------------------------------------------

    @router.get("/asks")
    async def asks_list(request: Request, state: str = "open", limit: int = 50) -> Any:
        session(request)
        if state not in ("open", "answered", "agent_done", "agent_declined", "withdrawn", "expired", "all"):
            raise HTTPException(status_code=422, detail="bad_state")
        log = AskLog(provider().store, load_integrations())
        rows = log.open() if state == "open" else log.list(state=None if state == "all" else state, limit=limit)
        return {"asks": [a.as_dict() for a in rows[:max(1, min(limit, 200))]]}

    @router.get("/asks/{ask_id}")
    async def ask_detail(ask_id: str, request: Request) -> Any:
        caller(request)
        s = load_integrations()
        ask = AskLog(provider().store, s).get(ask_id)
        if ask is None:
            return JSONResponse({"error": "unknown_ask"}, status_code=404)
        out = ask.as_dict()
        if ask.kind == "merge":
            try:
                out["pr"] = GitHubReader(s).pr(ask.repo, int(ask.pr_number or 0))
                out["pr_error"] = None
            except IntegrationError as exc:
                out["pr"], out["pr_error"] = None, exc.code
        else:
            try:
                out["deploy"] = DeployReader(s).status(ask.app)
                out["deploy_error"] = None
            except IntegrationError as exc:
                out["deploy"], out["deploy_error"] = None, exc.code
        return out

    @router.post("/asks/{ask_id}/answer")
    async def ask_answer(ask_id: str, request: Request) -> Any:
        sess = session(request)
        device_id = device_id_of(sess)
        if device_id is None:
            raise HTTPException(status_code=403, detail="only a paired device can do this")
        from .routes_visa import role_error, role_of
        if role_of(provider(), sess, device_id) not in ("owner", "operator"):
            return role_error()  # D11 spec 3.1: merge/deploy asks are the owner's to decide
        if not ASK_ID_RE.match(ask_id):
            return JSONResponse({"error": "unknown_ask"}, status_code=404)
        if not answer_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429, headers={"Retry-After": "60"})
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        if not isinstance(body, dict) or set(body) - {"decision_id", "answer", "text", "seen_sha"}:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        p = provider()
        s = load_integrations()
        asks, decisions = AskLog(p.store, s), DecisionLog(p.store)
        ask = asks.get(ask_id)
        if ask is None:
            return JSONResponse({"error": "unknown_ask"}, status_code=404)
        decision = decisions.get(str(body.get("decision_id") or ""))
        answer, text = str(body.get("answer") or ""), body.get("text") or ""
        # AC-26: the decision record must exist first, be this device's, and say the same thing.
        if decision is None or decision.device_id != device_id:
            return JSONResponse({"error": "decision_required"}, status_code=409)
        if (decision.item_kind, decision.item_ref, decision.chosen, decision.free_text or "") != (
                ask.kind, ask.item_ref, answer, text):
            return JSONResponse({"error": "decision_mismatch"}, status_code=409)
        device = p.store.get_device(device_id)
        label = device.label if device else ""

        def deliver(result: str, reason: str = "") -> None:
            try:
                decisions.add_delivery(decision.id, result=result, reason=reason, device_id=device_id)
            except DecisionError as exc:  # closed already (an idempotent retry): keep the first
                _log.debug("hq-connector: delivery not appended: %s", exc.code)

        # Security N-C3: no answer once the ask's integration is off (open() already hides it).
        try:
            asks.require_enabled(ask)
        except AskError as exc:
            deliver("failed", exc.code)
            return _err(exc)
        # SR-11: approving means approving exactly what was on screen.
        if answer == "approve":
            seen = body.get("seen_sha")
            expected = ask.head_sha if ask.kind == "merge" else ask.commit_sha
            if ask.kind == "deploy" and not expected:  # N-C2: an unbound (legacy) deploy ask
                deliver("failed", "commit_required")
                return JSONResponse({"error": "commit_required"}, status_code=409)
            if not (isinstance(seen, str) and SHA_RE.match(seen)):
                return JSONResponse({"error": "seen_sha_required"}, status_code=422)
            if expected and seen != expected:
                deliver("failed", "stale_view")
                return JSONResponse({"error": "stale_view"}, status_code=409)
            if ask.kind == "merge":
                try:
                    current = GitHubReader(s).head_sha(ask.repo, int(ask.pr_number or 0))
                except IntegrationError as exc:
                    deliver("failed", exc.code)
                    return _err(exc)
                if current != seen:
                    deliver("failed", "head_moved")
                    return JSONResponse({"error": "head_moved", "head_sha": current}, status_code=409)
        try:
            seen_sha = body.get("seen_sha") if isinstance(body.get("seen_sha"), str) else ""
            ask, created = asks.answer(ask_id, answer=answer, text=text, decision_id=decision.id,
                                       device_id=device_id, owner_label=label, sha=seen_sha)
        except AskError as exc:
            if exc.code in ("already_answered", "withdrawn"):
                deliver("superseded", exc.code)
            elif exc.code == "expired":
                deliver("expired")
            else:
                deliver("failed", exc.code)
            return _err(exc)
        comment = None
        if ask.board and ask.task_id and (created or decision.delivery_result == "failed"):
            ans = ask.answer_event()
            comment = _board.post_decision_comment(
                ask.board, ask.task_id, decision_comment(ask, owner_label=label, at=ans.at if ans else 0))
            if not comment:
                deliver("failed", "comment_failed")
                return JSONResponse({"error": "comment_failed", "ask": ask.as_dict()}, status_code=502)
        deliver("ok")
        _audit.audit("ask_answered", device_id=device_id, decision_id=decision.id, kind=ask.kind,
                     result=answer, profile=ask.profile or None, ip=_audit.client_ip(request))
        fresh = decisions.get(decision.id)
        return {"ask": ask.as_dict(), "decision": fresh.as_dict() if fresh else None, "comment_posted": comment}
