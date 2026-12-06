"""C2 routes (PRD S7): ``/inbox``, ``/events/<e>``, push registration, decision log.

All are device-authenticated REST behind the normal dashboard gate (hq-device bearer on the HQ
hostname). New edge-allowlist rows are listed in the PR body ("For Nick/Anton"); ``GET inbox``
and ``GET events/<id>`` are already in addendum-1 row 2.

Content rule: everything here travels over device-authenticated TLS, never through the relay.
The push only says "fetch ``/events/<e>``".
"""
from __future__ import annotations

import logging
import re
import time
from typing import Any, Callable, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from . import audit as _audit
from . import board as _board
from .decisions import DecisionError, DecisionLog, ITEM_KINDS, validate
from .outbox import ASK_KINDS, CHANNELS, KINDS, MANDATORY_CHANNELS, Outbox, room_kind
from .outcomes import fault_label, outcome_family, outcome_label
from .push import PLATFORMS, PushRegistry, normalise_channels, valid_token
from .ratelimit import SlidingWindowLimiter
from .relay_client import load_credentials

_log = logging.getLogger("hq_connector")

EVENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
DECISION_PATH_RE = re.compile(r"^dec_[A-Za-z0-9_-]{22}$")
PROFILE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

registration_limiter = SlidingWindowLimiter(20, 3600.0)  # per device; relay allows 30/h per backend
decision_limiter = SlidingWindowLimiter(120, 600.0)  # per device


def relay_backend_id() -> Optional[str]:
    try:
        creds = load_credentials()
    except Exception:
        return None
    return creds.backend_id if creds else None


def _json_body(raw: Any) -> dict:
    if not isinstance(raw, dict):
        raise HTTPException(status_code=400, detail="invalid_request")
    return raw


def add_routes(router: APIRouter, provider: Callable[[], Any], session: Callable[[Request], Any],
               device_id_of: Callable[[Any], Optional[str]], *, wake: Callable[[], None] = lambda: None,
               ensure_sender: Callable[[], None] = lambda: None) -> None:

    def device_session(request: Request):
        sess = session(request)
        device_id = device_id_of(sess)
        if device_id is None:
            raise HTTPException(status_code=403, detail="only a paired device can do this")
        return sess, device_id

    # ---- inbox (PRD 8.1, AC-21 sources for this backend) ------------------------------------------

    @router.get("/inbox")
    async def inbox(request: Request) -> Any:
        session(request)
        ensure_sender()
        p = provider()
        items: list[dict] = []
        outbox = Outbox(p.store)
        # A room row with no close recorded is a fault, not an aged row: mark it for the client and
        # signal it server-side. Rooms are live-or-absent, so an old unresolved room row means the
        # close path failed — rendering it like its neighbours would teach the reader the leg works.
        room_faults = outbox.note_room_faults()
        events = outbox.open_requests()
        # The room-ness of a wait is a fact about the **wait**, resolved here from the link in one
        # batched read — never a property of which hook won the insert (the plain hook and the room
        # observer share the `hi:{request_id}` key, so either may have written the row). Without
        # this, the same wait would render as a room approval or a plain one depending on process
        # order. The predicate is the row's own `resolved_at IS NULL` (it came from
        # `open_requests()`), so a link whose wait has ended cannot surface here.
        #
        # This serves the *destination* as of this read, and the client must resolve its tap from a
        # fresh fetch — never from the target cached at first paint. Label and destination resolve
        # separately on purpose: a target frozen at render would let a tap inside the accepted
        # label-flip window land session-shaped, which is the wrong-destination case the flip was
        # accepted to avoid.
        linked = outbox.rooms_for([ev.ref_id for ev in events if ev.ref_type == "request"])
        for ev in events:
            room_id = ev.ref_id if ev.ref_type == "room" else linked.get(ev.ref_id)
            kind = room_kind(ev.kind) if room_id else ev.kind
            spec = KINDS[kind]
            item = {
                "item_ref": f"event:{ev.id}", "event_id": ev.id, "kind": kind, "tier": spec.tier,
                "source": "room" if room_id else "session", "profile": ev.profile,
                "opened_at": ev.created_at,
                "target": ({"type": "room", "room_id": room_id} if room_id
                           else {"type": "session", "session_id": ev.session_id}),
            }
            if ev.id in room_faults:
                # A closed set with a named fallback (`fault_label`): the client never renders a raw
                # value it does not know, which is the version-boundary rule on a third surface.
                item["fault"] = "no_close_recorded"
                item["fault_label"] = fault_label("no_close_recorded")
            items.append(item)
        for card in _board.needs_input():
            items.append({
                "item_ref": f"task:{card.board}:{card.task_id}", "event_id": None, "kind": "needs_input",
                "tier": "T0", "source": "kanban", "profile": card.assignee, "opened_at": card.blocked_at,
                "target": {"type": "task", "board": card.board, "task_id": card.task_id},
                "task": card.as_dict(),
            })
        from .routes_integrations import ask_items  # C3: merge/deploy asks (only if the integration is on)
        items.extend(ask_items(p))
        from .routes_questions import question_items  # 1a: open blocking questions (hq.db)
        items.extend(question_items(p.store))
        from .routes_offers import offer_items  # offers: agent-initiated work (spec §8.1)
        items.extend(offer_items(p.store))
        items.sort(key=lambda i: (0 if i["tier"] == "T1" else 1, i["opened_at"], i["item_ref"]))
        t1 = sum(1 for i in items if i["tier"] == "T1")
        return {"backend_id": relay_backend_id(), "generated_at": int(time.time()), "items": items,
                "counts": {"open": len(items), "t1": t1, "t0": len(items) - t1},
                "note": ("Session prompts (approval, sudo, clarify) carry no text here: open the "
                         "session socket and read open_requests for the live prompt.")}

    # ---- event detail (the push's fetch target, SR-15, AC-41) ------------------------------------

    @router.get("/events/{event_id}")
    async def event_detail(event_id: str, request: Request) -> Any:
        session(request)
        if not EVENT_ID_RE.match(event_id):
            raise HTTPException(status_code=404, detail="event_gone")
        p = provider()
        ev = Outbox(p.store).get(event_id)
        if ev is None:
            return JSONResponse({"error": "event_gone"}, status_code=404)
        spec = KINDS.get(ev.kind)
        state = "resolved" if ev.resolved_at is not None else "open"
        target: dict[str, Any]
        if ev.kind == "question":  # 1a: the question card itself
            from .questions import Questions
            q = Questions(p.store).get(ev.ref_id)
            target = {"type": "question", "question_id": ev.ref_id}
            state = "open" if q is not None and q.state == "open" else "resolved"
        elif ev.kind in ASK_KINDS:  # C3: fetch /asks/<ask_id> for the detail
            from .asks import AskLog
            from .integrations import load_integrations
            ask = AskLog(p.store, load_integrations()).get(ev.ref_id)
            target = {"type": "ask", "ask_id": ev.ref_id}
            state = "open" if ask is not None and ask.state() == "open" else "resolved"
        elif ev.ref_type == "room":  # C-6: the room deep link, and its target carries the room id
            target = {"type": "room", "room_id": ev.ref_id}
        elif ev.ref_type == "request" and (link := Outbox(p.store).rooms_for([ev.ref_id]).get(ev.ref_id)):
            # The link, not the row's shape: the same wait resolves to the room's target whether the
            # room observer or the plain hook wrote the row — both key on `hi:{request_id}`, so the
            # stored row is one row and this is the only place its room-ness is decided.
            target = {"type": "room", "room_id": link}
        elif ev.ref_type == "request":
            target = {"type": "session", "session_id": ev.session_id}
        elif ev.ref_type == "task":
            target = {"type": "task", "board": ev.board, "task_id": ev.ref_id}
            if state == "open" and not _board.is_open_needs_input(ev.board, ev.ref_id):
                state = "resolved"
        elif ev.ref_type == "device":
            target = {"type": "device", "device_id": ev.ref_id}
            state = "info"
        elif ev.kind == "offer":  # offers: the group's own count, never an item action
            from .offers import Offers
            counts = Offers(p.store).counts()
            target = {"type": "offers", "open": counts["open"]}
            state = "open" if counts["open"] else "resolved"
        elif ev.kind == "brief":  # A8: fetch /briefs/<id> for the brief itself
            target = {"type": "brief", "brief_id": ev.ref_id}
            state = "info"
        else:
            target = {"type": "none"}
            state = "info"
        from .routes_integrations import ask_items
        from .routes_questions import question_items
        # AC-RM10 clause 4: the header number is a TRUE count, not a capped list length. The
        # open_requests() share is a COUNT(*); needs_input/ask_items/question_items still cap their
        # lists at 200, so their share is the remaining gap to close (named on the card).
        open_decisions = (Outbox(p.store).count_open_requests() + len(_board.needs_input())
                          + len(ask_items(p)) + len(question_items(p.store)))
        return {
            "v": 1, "event_id": ev.id, "backend_id": relay_backend_id(),
            "kind": room_kind(ev.kind) if target.get("type") == "room" else ev.kind,
            "channel": ev.channel, "tier": spec.tier if spec else "",
            "priority": ev.delivered_priority if ev.delivered_priority is not None else ev.priority,
            "created_at": ev.created_at, "profile": ev.profile, "target": target, "state": state,
            "resolution": ev.resolution or None,
            # The vocabulary a surface renders: never the raw token, never blank (outcomes.py), and
            # the family is the weight axis — the renderer does not decide it per screen.
            "resolution_label": outcome_label(ev.resolution),
            "resolution_family": outcome_family(ev.resolution),
            "silenced": ev.silenced, "rolled_up": ev.rolled_up,
            "open_decisions": open_decisions,
        }

    # ---- push registration (the phone hands its token to its own backend) ------------------------

    @router.get("/push/registration")
    async def push_get(request: Request) -> Any:
        _sess, device_id = device_session(request)
        reg = PushRegistry(provider().store).get(device_id)
        return {"backend_id": relay_backend_id(), "relay_enrolled": relay_backend_id() is not None,
                "registration": reg.public_dict() if reg else None,
                "channels_available": sorted(CHANNELS), "channels_mandatory": sorted(MANDATORY_CHANNELS)}

    @router.post("/push/registration")
    async def push_register(request: Request) -> Any:
        _sess, device_id = device_session(request)
        try:
            body = _json_body(await request.json())
        except ValueError:
            raise HTTPException(status_code=400, detail="invalid_request")
        if set(body) - {"token", "platform", "channels"}:
            raise HTTPException(status_code=400, detail="invalid_request")
        platform, token, channels = body.get("platform"), body.get("token"), body.get("channels")
        if platform not in PLATFORMS or not valid_token(platform, token):
            raise HTTPException(status_code=422, detail="bad_token")
        if channels is not None and (not isinstance(channels, list) or len(channels) > len(CHANNELS)
                                     or not all(isinstance(c, str) and c in CHANNELS for c in channels)):
            raise HTTPException(status_code=422, detail="bad_channels")
        if not registration_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429, headers={"Retry-After": "3600"})
        reg = PushRegistry(provider().store).upsert(device_id, token=token, platform=platform,
                                                    channels=normalise_channels(channels))
        _audit.audit("push_register", device_id=device_id, status=reg.state, ip=_audit.client_ip(request))
        wake()
        return JSONResponse(status_code=200, content={
            "backend_id": relay_backend_id(), "relay_enrolled": relay_backend_id() is not None,
            "registration": reg.public_dict()})

    @router.delete("/push/registration")
    async def push_unregister(request: Request) -> Any:
        _sess, device_id = device_session(request)
        removed = PushRegistry(provider().store).remove(device_id)
        _audit.audit("push_unregister", device_id=device_id, outcome="ok" if removed else "none",
                     ip=_audit.client_ip(request))
        wake()
        return {"removed": removed}

    # ---- decision log (AC-26) ------------------------------------------------------------------------

    @router.post("/decisions")
    async def decision_record(request: Request) -> Any:
        sess, device_id = device_session(request)
        from .routes_visa import STAFF_DECISION_KINDS, role_error, role_of
        role = role_of(provider(), sess, device_id)
        if role == "viewer":  # D11 spec 3.1: viewers decide nothing
            return role_error()
        if not decision_limiter.allow(device_id):
            return JSONResponse({"error": "rate_limited"}, status_code=429, headers={"Retry-After": "60"})
        try:
            raw = await request.json()
        except ValueError:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        p = provider()
        device = p.store.get_device(device_id)
        try:
            fields = validate(raw)
            if role == "staff" and fields["item_kind"] not in STAFF_DECISION_KINDS:
                return role_error()  # staff answer clarify only; approvals are the owner's (AC-23)
            decision, created = DecisionLog(p.store).record(
                fields, device_id=device_id, owner_label=device.label if device else "",
                backend_id=p.store.install_id())
        except DecisionError as exc:
            return JSONResponse({"error": exc.code}, status_code=exc.status)
        if created:
            _audit.audit("decision_recorded", device_id=device_id, decision_id=decision.id,
                         kind=decision.item_kind, profile=decision.profile or None, ip=_audit.client_ip(request))
        return JSONResponse(status_code=201 if created else 200, content=decision.as_dict())

    @router.post("/decisions/{decision_id}/delivery")
    async def decision_delivery(decision_id: str, request: Request) -> Any:
        sess, device_id = device_session(request)
        from .routes_visa import role_error, role_of
        if role_of(provider(), sess, device_id) == "viewer":
            return role_error()
        if not DECISION_PATH_RE.match(decision_id):
            return JSONResponse({"error": "unknown_decision"}, status_code=404)
        try:
            raw = _json_body(await request.json())
        except (ValueError, HTTPException):
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        if set(raw) - {"result", "reason"}:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        try:
            decision = DecisionLog(provider().store).add_delivery(
                decision_id, result=raw.get("result"), reason=raw.get("reason") or "", device_id=device_id)
        except DecisionError as exc:
            return JSONResponse({"error": exc.code}, status_code=exc.status)
        _audit.audit("decision_delivery", device_id=device_id, decision_id=decision.id,
                     result=decision.delivery_result, ip=_audit.client_ip(request))
        return decision.as_dict()

    @router.get("/decisions")
    async def decision_history(request: Request, profile: str = "", kind: str = "", before: int = 0,
                               limit: int = 50) -> Any:
        session(request)
        if profile and not PROFILE_RE.match(profile):
            raise HTTPException(status_code=422, detail="bad_profile")
        if kind and kind not in ITEM_KINDS:
            raise HTTPException(status_code=422, detail="bad_kind")
        rows = DecisionLog(provider().store).list(profile=profile or None, item_kind=kind or None,
                                                  before_seq=before or None, limit=limit)
        from .routes_integrations import with_outcome
        p = provider()
        return {"decisions": [with_outcome(p, d) for d in rows],
                "next_before": rows[-1].seq if len(rows) == max(1, min(limit, 200)) else None}

    @router.get("/decisions/{decision_id}")
    async def decision_one(decision_id: str, request: Request) -> Any:
        session(request)
        if not DECISION_PATH_RE.match(decision_id):
            return JSONResponse({"error": "unknown_decision"}, status_code=404)
        d = DecisionLog(provider().store).get(decision_id)
        if d is None:
            return JSONResponse({"error": "unknown_decision"}, status_code=404)
        from .routes_integrations import with_outcome
        return with_outcome(provider(), d)
