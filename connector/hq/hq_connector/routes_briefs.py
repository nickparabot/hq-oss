"""A8 routes (PRD S9, AC-53 to AC-55): the briefs feed, under ``/api/plugins/hq/``.

Read-only for the phone: ``GET briefs`` (the newest 30, summaries only) and ``GET briefs/<id>``
(one brief's Markdown). Publishing is the agent's or the operator's job on the box (CLI or the
``hq_brief_publish`` tool), never a phone's. New edge-allowlist rows are in
``docs/protocol/connector-briefs.md`` ("Edge allowlist").
"""
from __future__ import annotations

from typing import Any, Callable, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from .briefs import BRIEF_ID_RE, LIST_MAX, BriefLog
from .ratelimit import SlidingWindowLimiter

read_limiter = SlidingWindowLimiter(240, 600.0)  # per caller


def add_routes(router: APIRouter, provider: Callable[[], Any], session: Callable[[Request], Any],
               device_id_of: Callable[[Any], Optional[str]]) -> None:

    def caller(request: Request) -> None:
        sess = session(request)
        key = device_id_of(sess) or f"op:{getattr(sess, 'user_id', '')}"
        if not read_limiter.allow(key):
            raise HTTPException(status_code=429, detail="rate_limited")

    @router.get("/briefs")
    async def briefs_list(request: Request, limit: int = LIST_MAX) -> Any:
        caller(request)
        log = BriefLog(provider().store)
        return {"briefs": [b.summary() for b in log.list(limit=limit)], "count": log.count()}

    @router.get("/briefs/{brief_id}")
    async def brief_detail(brief_id: str, request: Request) -> Any:
        caller(request)
        if not BRIEF_ID_RE.match(brief_id):
            return JSONResponse({"error": "unknown_brief"}, status_code=404)
        brief = BriefLog(provider().store).get(brief_id)
        if brief is None:
            return JSONResponse({"error": "unknown_brief"}, status_code=404)
        return brief.as_dict()
