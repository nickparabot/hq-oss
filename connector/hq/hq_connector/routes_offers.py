"""HQ routes for offer cards (spec 2026-11-12-hq-offer-card-spec §8.1).

``GET  /offers``              open + snoozed offers, newest last, with the group's counts
``GET  /offers/{id}``         one offer, with its append-only event log
``POST /offers/{id}/answer``  the only resolve path: a paired device's ``accept | decline | snooze``

The shape is deliberately the questions route's shape (AC-26 ordering, AC-27 copy): the app writes
the decision record **first** through ``POST /decisions`` with ``item_kind = "offer"``, and this
route refuses an answer whose record is missing, belongs to another device, or says something else.
The record is then closed with ``ok | superseded | expired | failed``.

What this route can do is exactly one board write (``start_card`` / ``create_card``). There is no
merge, deploy, publish, spend or egress call reachable from here (AC-OF-26).
"""
from __future__ import annotations

import logging
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from . import audit as _audit
from .decisions import DecisionError, DecisionLog
from .offers import OFFER_ID_RE, OfferError, Offers, load_policy
from .ratelimit import SlidingWindowLimiter

_log = logging.getLogger("hq_connector")

answer_limiter = SlidingWindowLimiter(60, 600.0)  # per device
read_limiter = SlidingWindowLimiter(240, 600.0)  # per caller


def offer_item_ref(offer_id: str) -> str:
    return f"offer:{offer_id}"


def offer_items(store) -> list[dict]:
    """Inbox rows for open offers (``/inbox`` beside needs_input cards, asks and questions)."""
    return [o.as_item() for o in Offers(store).open()]


def _err(exc: OfferError) -> JSONResponse:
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

    @router.get("/offers")
    async def offers_list(request: Request) -> Any:
        _, device_id = device_session(request)
        if not read_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429,
                                headers={"Retry-After": "60"})
        offers = Offers(store())
        rows = offers.open()
        return {"offers": [o.as_dict() for o in rows], "counts": offers.counts(),
                "enabled": load_policy().enabled}

    @router.get("/offers/metrics")
    async def offers_metrics(request: Request, days: int = 14) -> Any:
        _, device_id = device_session(request)
        if not read_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429,
                                headers={"Retry-After": "60"})
        return Offers(store()).metrics(days=max(1, min(days, 365)))

    @router.get("/offers/{offer_id}")
    async def offer_detail(offer_id: str, request: Request) -> Any:
        _, device_id = device_session(request)
        if not read_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429,
                                headers={"Retry-After": "60"})
        if not OFFER_ID_RE.match(offer_id or ""):
            return JSONResponse({"error": "unknown_offer"}, status_code=404)
        offers = Offers(store())
        offer = offers.get(offer_id)
        if offer is None:
            return JSONResponse({"error": "unknown_offer"}, status_code=404)
        return {"offer": offer.as_dict(), "events": offers.events(offer_id)}

    @router.post("/offers/{offer_id}/answer")
    async def offer_answer(offer_id: str, request: Request) -> Any:
        _sess, device_id = device_session(request)
        if not OFFER_ID_RE.match(offer_id or ""):
            return JSONResponse({"error": "unknown_offer"}, status_code=404)
        if not answer_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429,
                                headers={"Retry-After": "60"})
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        if not isinstance(body, dict) or set(body) - {"decision_id", "choice", "reason", "note",
                                                     "snooze"}:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        if not isinstance(body.get("decision_id"), str) or not isinstance(body.get("choice"), str):
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        for key in ("reason", "note"):
            if body.get(key) is not None and not isinstance(body[key], str):
                return JSONResponse({"error": "invalid_request"}, status_code=400)
        if body.get("snooze") is not None and body["snooze"] not in (1, 2):
            return JSONResponse({"error": "invalid_request"}, status_code=400)

        p = provider()
        offers = Offers(p.store)
        offer = offers.get(offer_id)
        if offer is None:
            return JSONResponse({"error": "unknown_offer"}, status_code=404)
        decisions = DecisionLog(p.store)
        decision = decisions.get(str(body.get("decision_id") or ""))
        choice = body.get("choice")
        # AC-26: the record comes first, belongs to this device, and says the same thing this route
        # is about to deliver. A mismatch writes nothing.
        if decision is None or decision.device_id != device_id:
            return JSONResponse({"error": "decision_required"}, status_code=409)
        if decision.item_kind != "offer" or decision.item_ref != offer_item_ref(offer_id):
            return JSONResponse({"error": "decision_mismatch"}, status_code=409)
        expected = decision.chosen or ""
        payload = {"accept": "accept", "decline": f"decline:{body.get('reason') or ''}",
                   "snooze": f"snooze:{body.get('snooze') or ''}"}.get(str(choice or ""))
        if payload is None or expected != payload:
            return JSONResponse({"error": "decision_mismatch"}, status_code=409)
        if (decision.free_text or "") != (body.get("note") or ""):
            return JSONResponse({"error": "decision_mismatch"}, status_code=409)

        def deliver(result: str, reason: str = "") -> None:
            try:
                decisions.add_delivery(decision.id, result=result, reason=reason,
                                       device_id=device_id)
            except DecisionError as exc:  # a closed record on an idempotent retry: keep the first
                _log.debug("hq-connector: offer delivery not appended: %s", exc.code)

        device = p.store.get_device(device_id)
        label = device.label if device else ""
        try:
            answered, created, extra = offers.answer(
                offer_id, choice=choice, reason=body.get("reason"), note=body.get("note"),
                snooze=body.get("snooze"), device_id=device_id, owner_label=label,
                decision_id=decision.id)
        except OfferError as exc:
            if exc.code in ("already_answered", "not_open"):
                deliver("superseded", exc.code)
            elif exc.code == "expired":
                deliver("expired", exc.code)
            elif exc.code == "superseded":
                deliver("superseded", str(exc.extra.get("reason") or exc.code))
            else:  # board write failed, profile gone, bad shape: nothing was delivered
                deliver("failed", exc.code)
            if exc.code == "superseded":
                # AC-OF-15: the human sees "That work has moved on", not a generic refusal.
                fresh = offers.get(offer_id)
                return JSONResponse({"error": "superseded", **exc.extra,
                                     "offer": fresh.as_dict() if fresh is not None else None},
                                    status_code=409)
            return _err(exc)
        deliver("ok")
        _audit.audit("offer_answered", device_id=device_id, decision_id=decision.id,
                     offer_id=offer_id, result=str(choice), profile=answered.profile or None,
                     ip=_audit.client_ip(request))
        return {"offer": answered.as_dict(), "created": created,
                "delivery": extra.get("delivery", "ok"),
                "card": extra.get("card"), "card_id": extra.get("card_id"),
                "snoozed_until": extra.get("snoozed_until")}


__all__ = ["add_routes", "answer_limiter", "offer_item_ref", "offer_items", "read_limiter"]
