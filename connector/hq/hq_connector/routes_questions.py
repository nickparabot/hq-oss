"""HQ routes for blocking questions (Phase 1a, spec §4, gate items 8 and 9).

``GET /questions``            the open questions the Inbox pins (no countdown, real choices)
``GET /questions/{id}``       one question, with its checkpoint hash and call brief
``POST /questions/{id}/answer`` the ONLY resolve path (A1 condition 3): a paired device session
                              answering through the decision log, which then unblocks the card
``GET /questions/metrics``    gate item 9: median blocked -> answered, parked > 24 h, per-agent rate

There is no route that resolves a question from chat, voice, a push action or the dashboard: this
module adds none, and Phase 2 adds none either. Every answer is written as ``verified=false`` and
is shown with the unsigned label (A1 condition 1). Nothing here can satisfy an approval gate
(A1 condition 2): ``decisions`` records the human's answer, and the agent's own fail-closed gate
still runs.
"""
from __future__ import annotations

import logging
from typing import Any, Callable, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from . import audit as _audit
from . import board as _board
from .decisions import DecisionError, DecisionLog
from .questions import QUESTION_ID_RE, QuestionError, Questions, UNSIGNED_LABEL
from .ratelimit import SlidingWindowLimiter

_log = logging.getLogger("hq_connector")

answer_limiter = SlidingWindowLimiter(60, 600.0)  # per device
read_limiter = SlidingWindowLimiter(240, 600.0)  # per caller


def item_ref(question_id: str) -> str:
    return f"question:{question_id}"


def question_items(store, *, limit: int = 200) -> list[dict]:
    """Inbox rows for open questions. Read by ``/inbox`` beside needs_input cards and asks."""
    out: list[dict] = []
    for q in Questions(store).open(limit=limit):
        out.append({
            "item_ref": item_ref(q.id), "event_id": None, "kind": "question", "tier": "T1",
            "source": "question", "profile": q.profile,
            "opened_at": q.parked_at or q.created_at,
            "target": {"type": "question", "question_id": q.id, "board": q.board,
                       "task_id": q.task_id},
            "question": {"text": q.question, "options": list(q.options),
                         "recommended": q.recommended, "category": q.category,
                         "type": q.qtype, "verified": False, "label": UNSIGNED_LABEL,
                         "task_id": q.task_id, "board": q.board, "agent": q.agent,
                         "allow_fact": q.allow_fact},
        })
    return out


def _err(exc: QuestionError) -> JSONResponse:
    return JSONResponse({"error": exc.code, **exc.extra}, status_code=exc.status)


def add_routes(router: APIRouter, provider, session, device_id_of) -> None:
    def store():
        return provider().store

    def device_session(request: Request):
        sess = session(request)
        device_id = device_id_of(sess)
        if device_id is None:
            raise HTTPException(status_code=403, detail="only a paired device can do this")
        return sess, device_id

    @router.get("/questions")
    async def questions_list(request: Request, state: str = "open", limit: int = 50) -> Any:
        _, device_id = device_session(request)
        if not read_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429,
                                headers={"Retry-After": "60"})
        if state not in ("open", "answered", "all"):
            raise HTTPException(status_code=422, detail="bad_state")
        q = Questions(store())
        rows = q.open(limit=limit) if state == "open" else q.answered(limit=limit)
        return {"questions": [r.as_dict(detail=(state != "open")) for r in rows],
                "label": UNSIGNED_LABEL, "verified": False}

    @router.get("/questions/metrics")
    async def questions_metrics(request: Request, days: int = 7) -> Any:
        _, device_id = device_session(request)
        if not read_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429,
                                headers={"Retry-After": "60"})
        return Questions(store()).metrics(days=max(1, min(days, 365)))

    @router.get("/questions/{question_id}")
    async def question_detail(question_id: str, request: Request) -> Any:
        _, device_id = device_session(request)
        if not read_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429,
                                headers={"Retry-After": "60"})
        if not QUESTION_ID_RE.match(question_id or ""):
            return JSONResponse({"error": "unknown_question"}, status_code=404)
        q = Questions(store()).get(question_id)
        if q is None:
            return JSONResponse({"error": "unknown_question"}, status_code=404)
        return {"question": q.as_dict(detail=True), "label": UNSIGNED_LABEL, "verified": False}

    @router.post("/questions/{question_id}/answer")
    async def question_answer(question_id: str, request: Request) -> Any:
        sess, device_id = device_session(request)
        if not QUESTION_ID_RE.match(question_id or ""):
            return JSONResponse({"error": "unknown_question"}, status_code=404)
        if not answer_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429,
                                headers={"Retry-After": "60"})
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        if not isinstance(body, dict) or set(body) - {"decision_id", "answer", "answer_kind",
                                                     "free_text"}:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        # Typed up front: a malformed body is the app's bug (400), not a decision mismatch (409),
        # and nothing below has to guess at a shape.
        if not isinstance(body.get("decision_id"), str) or not isinstance(body.get("answer"), str):
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        if body.get("answer_kind") not in (None, "option", "fact"):
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        if body.get("free_text") is not None and not isinstance(body["free_text"], str):
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        p = provider()
        questions = Questions(p.store)
        q = questions.get(question_id)
        if q is None:
            return JSONResponse({"error": "unknown_question"}, status_code=404)
        decisions = DecisionLog(p.store)
        decision = decisions.get(str(body.get("decision_id") or ""))
        answer = body.get("answer")
        kind = body.get("answer_kind")
        free_text = body.get("free_text")
        # AC-26, the same ordering as an ask: the decision record comes first, belongs to this
        # device, and says the same thing the route is about to deliver.
        if decision is None or decision.device_id != device_id:
            return JSONResponse({"error": "decision_required"}, status_code=409)
        if decision.item_kind != "question" or decision.item_ref != item_ref(question_id):
            return JSONResponse({"error": "decision_mismatch"}, status_code=409)
        if decision.chosen != (answer if isinstance(answer, str) else ""):
            return JSONResponse({"error": "decision_mismatch"}, status_code=409)
        if (decision.free_text or "") != (free_text if isinstance(free_text, str) else ""):
            return JSONResponse({"error": "decision_mismatch"}, status_code=409)

        def deliver(result: str, reason: str = "") -> None:
            try:
                decisions.add_delivery(decision.id, result=result, reason=reason,
                                       device_id=device_id)
            except DecisionError as exc:  # a closed record on an idempotent retry: keep the first
                _log.debug("hq-connector: delivery not appended: %s", exc.code)

        device = p.store.get_device(device_id)
        label = device.label if device else ""
        try:
            answered, created = questions.answer(
                question_id, answer=answer, answer_kind=kind if isinstance(kind, str) else None,
                free_text=free_text, device_id=device_id, owner_label=label,
                decision_id=decision.id,
                # 1a has no separate HQ session id: the decision record is the correlator the app
                # writes in the same device session (the bearer token is opaque to Hermes).
                hq_session_id=decision.id)
        except QuestionError as exc:
            if exc.code in ("already_answered", "not_open"):
                deliver("superseded", exc.code)
            elif exc.code == "answer_log_failed":
                deliver("failed", exc.code)
                _audit.audit("question_answer_log_failed", device_id=device_id,
                             question_id=question_id, outcome="failed",
                             ip=_audit.client_ip(request))
            else:
                deliver("failed", exc.code)
            return _err(exc)

        if created:
            # The mirror's question was just answered, so resolve it here rather than waiting for the
            # guard's sweep: `unresolved(q:{id})` holds exactly while `state='open'`, and this is the
            # write that keeps that true on the path a human actually takes.
            from .outbox import Outbox
            Outbox(p.store).resolve_by_dedupe(f"q:{question_id}", "answered")

        comment_posted: Optional[bool] = None
        unblocked: Optional[bool] = None
        if created or (decision.delivery_result == "failed"):
            body_text = (f"Answered via HQ ({label}, unsigned, pre-1-sec): "
                         f"{answered.answer}"
                         + (f"\n\nNote (not an instruction): {answered.free_text}"
                            if answered.free_text else ""))
            comment_posted = _board.post_decision_comment(answered.board, answered.task_id,
                                                          body_text)
            if not comment_posted:
                deliver("failed", "comment_failed")
                return JSONResponse({"error": "comment_failed", "question": answered.as_dict()},
                                    status_code=502)
            unblocked = _board.unblock_task(answered.board, answered.task_id)
            if not unblocked:
                # The answer is recorded and the comment is on the card; a card that cannot be
                # unblocked is an operator problem, not a reason to lose the answer.
                _audit.audit("question_unblock_failed", device_id=device_id,
                             question_id=question_id, board=answered.board,
                             task_id=answered.task_id, outcome="failed")
        deliver("ok")
        _audit.audit("question_answer_delivered", device_id=device_id, decision_id=decision.id,
                     question_id=question_id, result=answered.answer_kind,
                     profile=answered.profile or None, ip=_audit.client_ip(request))
        return {"question": answered.as_dict(detail=True), "created": created,
                "comment_posted": comment_posted if comment_posted is not None else True,
                "unblocked": unblocked if unblocked is not None else True,
                "label": UNSIGNED_LABEL, "verified": False}


__all__ = ["add_routes", "question_items", "item_ref", "answer_limiter", "read_limiter"]
