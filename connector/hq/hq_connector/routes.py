"""FastAPI routes mounted at ``/api/plugins/hq/`` (addendum-1 section 1.1 rows 1-3, SA-5).

Edge-allowlisted (device bearer): ``POST pair/redeem`` (token route), ``GET capabilities``,
``GET devices``, ``DELETE devices/{id}``; D11 C-V2 (routes_visa.py): ``POST pair/visa/challenge``
and ``POST pair/visa`` (token routes), ``POST devices/{id}/confirm-by-owner``. ``admin/*`` is never allowlisted on the HQ hostname and
additionally refuses device sessions, so a stolen device token cannot create pairings.
"""
from __future__ import annotations

import copy
import logging
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import audit as _audit
from . import rooms_status
from .config import Settings, config_findings, hermes_version, resolve_public_url, root_config
from .constants import (
    CLOCK_SKEW_S, CONNECTOR_NAME, CONNECTOR_VERSION, DEVICE_TYP, HERMES_RANGE, MAX_TOKEN_LIFETIME_S,
    MEDIA_FEATURE, PROJECTS_FEATURE, PAIR_TYP, PAIRING_TTL_S, PROVIDER_NAME, REDEEM_ATTEMPTS_PER_MIN,
    REDEEM_GLOBAL_PER_MIN, USER_ID_PREFIX, VISA_PAIR_TYP)
from .contract import backend_contract
from .integrations import load_integrations, public_summary
from .names import is_valid_name
from .provider import HqDeviceProvider, TokenRejected
from .ratelimit import SlidingWindowLimiter
from .routes_visa import OPERATOR, role_error, role_of
from .sockets import on_revoked
from .store import RedeemError

_log = logging.getLogger("hq_connector")

redeem_limiter = SlidingWindowLimiter(REDEEM_ATTEMPTS_PER_MIN, 60.0)  # per pairing_id
redeem_global_limiter = SlidingWindowLimiter(REDEEM_GLOBAL_PER_MIN, 60.0)  # process-wide


def _rate_limited(ip: str, pairing_id: Optional[str] = None) -> JSONResponse:
    _audit.audit("pair_redeem", outcome="429", reason="rate_limited", pairing_id=pairing_id, ip=ip)
    return JSONResponse({"error": "rate_limited"}, status_code=429, headers={"Retry-After": "60"})


def _in_range(version: str) -> Optional[bool]:
    """AC-14: strict check for the app (Hermes' own gate is permissive on unparseable versions)."""
    import re
    if not re.match(r"^v?\d+\.\d+\.\d+", version or ""):
        return None
    try:
        from hermes_cli.plugins_manifest import version_satisfies
        return bool(version_satisfies(HERMES_RANGE, version))
    except Exception:
        return None


def _session(request: Request):
    sess = getattr(request.state, "session", None)
    if sess is None:
        raise HTTPException(status_code=401, detail="Unauthorized")
    return sess


def _device_id_of(sess) -> Optional[str]:
    if getattr(sess, "provider", None) == PROVIDER_NAME and str(sess.user_id).startswith(USER_ID_PREFIX):
        return str(sess.user_id)[len(USER_ID_PREFIX):]
    return None


def _brief_count(p) -> int:
    if p is None:
        return 0
    try:
        from .briefs import BriefLog
        return BriefLog(p.store).count()
    except Exception:  # capabilities must answer even if the feed can't be read
        return 0


def _require_operator(request: Request):
    """Admin routes: a dashboard operator session, never a device."""
    sess = _session(request)
    if getattr(sess, "provider", None) == PROVIDER_NAME:
        raise HTTPException(status_code=403, detail="device sessions cannot use admin routes")
    return sess


def _bearer(request: Request) -> str:
    value = request.headers.get("authorization", "")
    scheme, _, token = value.partition(" ")
    return token.strip() if scheme.lower() == "bearer" else ""


class PairingCreate(BaseModel):
    label: str = Field(default="", max_length=64)
    profile: str = Field(default="", max_length=64)
    ttl_seconds: int = Field(default=PAIRING_TTL_S, ge=30, le=PAIRING_TTL_S)


class Confirm(BaseModel):
    approve: bool


class Rename(BaseModel):
    label: str = Field(min_length=1, max_length=64)


def build_router(get_provider: Callable[[], Optional[HqDeviceProvider]], *,
                 wake: Callable[[], None] = lambda: None,
                 ensure_sender: Callable[[], None] = lambda: None,
                 push_status: Callable[[], dict] = lambda: {}) -> APIRouter:
    router = APIRouter()

    def provider() -> HqDeviceProvider:
        p = get_provider()
        if p is None:
            raise HTTPException(status_code=503, detail="hq-connector is not enabled (see `hermes hq doctor`)")
        return p

    # ---- 1. pairing redemption: the SA-3 token route ------------------------------------------

    @router.post("/pair/redeem")
    async def pair_redeem(request: Request) -> Any:
        principal = getattr(request.state, "token_principal", None)
        # Token routes are global: another token provider's principal must not pass here (SA-3).
        if principal is None or principal.provider != PROVIDER_NAME or "hq-pair" not in principal.scopes:
            raise HTTPException(status_code=401, detail="Unauthorized")
        ip = _audit.client_ip(request)
        if not redeem_global_limiter.allow("*"):
            return _rate_limited(ip)
        p = provider()
        try:
            claims = p.parse_pair_token(_bearer(request))
        except TokenRejected as exc:
            _audit.audit("pair_redeem", outcome="rejected", reason=exc.reason, ip=ip)
            raise HTTPException(status_code=401, detail="Unauthorized")
        # Keyed by pairing so a stranger's self-signed junk can't hold a real pairing at 429 (N1).
        if not redeem_limiter.allow(claims.pairing_id):
            return _rate_limited(ip, pairing_id=claims.pairing_id)
        try:
            device, pairing = p.store.redeem(
                pairing_id=claims.pairing_id, key=claims.key, reported_name=claims.name, mac_ok=claims.mac_ok)
        except RedeemError as exc:
            _audit.audit("pair_redeem", outcome="rejected", reason=exc.code, pairing_id=claims.pairing_id, ip=ip)
            return JSONResponse({"error": exc.code}, status_code=exc.status)
        _audit.audit("pair_redeem", outcome="ok", pairing_id=pairing.id, device_id=device.id,
                     label=device.label, status=device.status, profile=device.profile or None, ip=ip)
        return JSONResponse(status_code=201, content={
            "device_id": device.id, "status": device.status, "label": device.label,
            "profile": device.profile, "backend_origin": p.settings.public_origin,
            "token": {"typ": DEVICE_TYP, "alg": "ES256", "max_lifetime_s": MAX_TOKEN_LIFETIME_S},
        })

    # ---- 2. device-authenticated REST ---------------------------------------------------------

    @router.get("/capabilities")
    async def capabilities(request: Request) -> Any:
        sess = _session(request)
        p = get_provider()
        cfg = root_config()
        public_url = resolve_public_url(cfg)
        findings = []
        if p is not None:
            findings = config_findings(p.settings, cfg) + p.runtime_findings()
        integ = load_integrations(cfg)
        findings = findings + list(integ.findings)
        from .provider import _dashboard_runtime
        rt = _dashboard_runtime()
        device_id = _device_id_of(sess)
        on_device = device_id is not None or getattr(sess, "provider", None) == PROVIDER_NAME
        version = hermes_version()
        role = role_of(p, sess, device_id) if p is not None else OPERATOR
        visa_on = bool(p is not None and p.settings.visa.usable)
        # P2 metering: which state this business is in, so the app can show the allowance and the
        # wall before a staff seat hits it. Only this device's own business — never another's.
        usage = None
        if p is not None and device_id:
            device = p.store.get_device(device_id)
            from . import get_wall
            wall = get_wall(p)
            if device is not None and device.visa_org and wall is not None:
                st = wall.state_for_org(device.visa_org)
                if st is not None:
                    usage = {"org_id": st["org_id"], "state": st["state"], "period": st["period"],
                             "pct": st["pct"], "token_allowance": st["token_allowance"],
                             "tokens_used": st["tokens_used"], "actions": st["actions"],
                             "projection": st["projection"], "seat_state": st["state"],
                             "message": st["message"]}
        return {
            "connector": {"name": CONNECTOR_NAME, "version": CONNECTOR_VERSION, "enabled": p is not None},
            "hermes": {"version": version, "supported_range": HERMES_RANGE, "in_range": _in_range(version)},
            "auth": {
                "providers": rt.get("providers", []),
                "auth_required": rt.get("auth_required"),
                "bind": rt.get("bound_host"),
                "public_url_host": (urlsplit(public_url).hostname if public_url else None),
                "public_origin": p.settings.public_origin if p else None,
                "deployment": p.settings.deployment if p else None,
                "scope": "operator",  # B.2.4: full operator scope in dogfood; shown in the app
                # D11: the role the CONNECTOR's own routes enforce for this session. Hermes-level
                # routes ignore it until SR-8, so the app says "read-only in the app" (SR-45).
                "role": role,
                "role_enforced": "connector_routes_only",
                "visa": {"enabled": visa_on,
                         "organization_id": p.settings.visa.organization_id if visa_on else None},
            },
            "protocol": {
                "device_token": {"typ": DEVICE_TYP, "alg": "ES256", "max_lifetime_s": MAX_TOKEN_LIFETIME_S,
                                 "clock_skew_s": CLOCK_SKEW_S},
                "pair_token": {"typ": PAIR_TYP, "alg": "ES256"},
                "visa_pair_token": {"typ": VISA_PAIR_TYP, "alg": "ES256"},
                "ws": {"ticket_route": "/api/auth/ws-ticket", "subprotocol": "hermes-gateway-v1"},
            },
            "self_check": {"ok": not any(f.level == "error" for f in findings),
                           # Security N-C1: a device gets level + code only. Messages can echo
                           # config values (gh path, repo strings, app keys); the operator reads
                           # them on the box (`hermes hq integrations`, doctor) or the dashboard.
                           "findings": [({"level": f.level, "code": f.code} if on_device else f.as_dict())
                                        for f in findings]},
            "session": {"device_id": device_id, "provider": getattr(sess, "provider", None)},
            "push": push_status(),
            # C3 (PRD S6): what this backend offers, so the app can show or hide surfaces. No URL,
            # token or file path for any integration ever appears here (R2, SR-1).
            "integrations": public_summary(integ),
            "contract": backend_contract(),
            "usage": usage,
            "features": {"inbox": True, "decisions": True, "push": True, "asks": True,
                         # 1a: the app pins question cards and answers them with a decision record.
                         "questions": True,
                         "integrations": integ.github_enabled or integ.deploy_enabled,
                         # A8 (AC-53): the app shows Briefs once the feed has at least one.
                         "briefs": _brief_count(p),
                         # M1 (SR-M-16): the app shows inline media only when this is present.
                         "media": copy.deepcopy(MEDIA_FEATURE),
                         # D9 (spec Part C): the app shows Projects only when this is present.
                         "projects": copy.deepcopy(PROJECTS_FEATURE),
                         # D11 (spec v1.1 Flow 2): "needs an update" when False.
                         "visa_pair": True,
                         # P2: the app shows the allowance/wall panel when this is true.
                         "metering": usage is not None,
                         # C-6: whether room needs-you can reach the queue on THIS backend, and
                         # why not when it can't. A room leg that refuses to enqueue is otherwise
                         # indistinguishable from calm.
                         "rooms": rooms_status()},
        }

    @router.get("/devices")
    async def list_devices(request: Request) -> Any:
        sess = _session(request)
        me = _device_id_of(sess)
        p = provider()
        role = role_of(p, sess, me)
        out = []
        for d in p.store.list_devices():
            if role in ("staff", "viewer") and d.id != me:
                continue  # spec 3.1: staff/viewer see and revoke only their own phones
            row = dict(d.public_dict(), current=(d.id == me))
            if role in ("owner", OPERATOR):
                join = d.join_request()  # SR-42: identity from the verified ID token, for the approver
                if join is not None:
                    row["join"] = join
            out.append(row)
        return {"devices": out}

    @router.delete("/devices/{device_id}")
    async def revoke_device(device_id: str, request: Request) -> Any:
        sess = _session(request)
        p = provider()
        me = _device_id_of(sess)
        if role_of(p, sess, me) in ("staff", "viewer") and device_id != me:
            return role_error()
        # A phone unpairing ITSELF goes through the last-owner guard (AC-104): losing the only
        # owner phone is a 72 h recovery, not a tap.
        return _revoke(p, device_id, by=str(sess.user_id), ip=_audit.client_ip(request))

    # ---- HQ D11 C-V2: Visa pairing + owner approval (routes_visa.py) -----------------------------

    from .routes_visa import add_routes as add_visa_routes
    add_visa_routes(router, provider, _session, _device_id_of)

    # ---- C2: inbox, events, push registration, decision log (routes_push.py) ---------------------

    from .routes_push import add_routes
    add_routes(router, provider, _session, _device_id_of, wake=wake, ensure_sender=ensure_sender)

    # ---- C3: read-only integrations and merge/deploy asks (routes_integrations.py) --------------

    from .routes_integrations import add_routes as add_integration_routes
    add_integration_routes(router, provider, _session, _device_id_of)

    # ---- A8: briefs feed (routes_briefs.py) ------------------------------------------------------

    from .routes_briefs import add_routes as add_brief_routes
    add_brief_routes(router, provider, _session, _device_id_of)

    # ---- M1: agent media by opaque id (routes_media.py; R-MEDIA-1) ------------------------------

    from .routes_media import add_routes as add_media_routes
    add_media_routes(router, provider, _session, _device_id_of)

    # ---- D9: HQ Projects (routes_projects.py; spec Part C) ----------------------------------------

    from .routes_projects import add_routes as add_project_routes
    add_project_routes(router, provider, _session, _device_id_of)

    # ---- 1a: non-expiring blocking questions (routes_questions.py; spec §4) -----------------------

    from .routes_questions import add_routes as add_question_routes
    add_question_routes(router, provider, _session, _device_id_of)

    # ---- offer cards (routes_offers.py; spec 2026-11-12-hq-offer-card-spec) -----------------------

    from .routes_offers import add_routes as add_offer_routes
    add_offer_routes(router, provider, _session, _device_id_of)

    # ---- admin (operator surface; never routed on the HQ hostname) -------------------------------

    @router.post("/admin/pairings")
    async def admin_create_pairing(body: PairingCreate, request: Request) -> Any:
        sess = _require_operator(request)
        p = provider()
        from .config import has_errors
        if has_errors(config_findings(p.settings) + p.runtime_findings()):
            raise HTTPException(status_code=409, detail="self-check failed; run `hermes hq doctor`")
        label = body.label.strip()
        if label and not is_valid_name(label):
            raise HTTPException(status_code=422, detail="bad label")
        from .pairing import pairing_uri
        new = p.store.create_pairing(label=label, profile=body.profile.strip(),
                                     created_by=str(sess.user_id), ttl_s=body.ttl_seconds,
                                     require_confirm=p.settings.require_confirmation)
        _audit.audit("pairing_created", pairing_id=new.pairing.id, label=body.label or None,
                     profile=body.profile or None, by=sess.user_id, ip=_audit.client_ip(request))
        # The secret leaves the server exactly once, to the authenticated issuing surface.
        return JSONResponse(status_code=201, headers={"Cache-Control": "no-store"}, content={
            "pairing_id": new.pairing.id, "expires_at": new.pairing.expires_at,
            "uri": pairing_uri(p.settings.public_origin, new), "manual_code": new.manual_code,
            "require_confirmation": new.pairing.require_confirm})

    @router.get("/admin/pairings/{pairing_id}")
    async def admin_pairing_status(pairing_id: str, request: Request) -> Any:
        _require_operator(request)
        p = provider()
        pairing = p.store.get_pairing(pairing_id)
        if pairing is None:
            raise HTTPException(status_code=404, detail="unknown pairing")
        device = p.store.get_device(pairing.device_id) if pairing.device_id else None
        return {"pairing_id": pairing.id, "state": pairing.state, "expires_at": pairing.expires_at,
                "failures": pairing.failures, "device": device.public_dict() if device else None}

    @router.post("/admin/devices/{device_id}/confirm")
    async def admin_confirm(device_id: str, body: Confirm, request: Request) -> Any:
        sess = _require_operator(request)
        p = provider()
        try:
            device = p.store.confirm_device(device_id, approve=body.approve, by=str(sess.user_id),
                                            auto_adopt_enabled=p.settings.visa.auto_adopts_first_owner)
        except KeyError:
            raise HTTPException(status_code=404, detail="unknown device")
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        _audit.audit("device_confirm", device_id=device.id, label=device.label, status=device.status,
                     by=sess.user_id, ip=_audit.client_ip(request))
        if device.status == "revoked":
            on_revoked(device.id)
            from .media import purge_device
            purge_device(p.store, device.id)
        return device.public_dict()

    @router.patch("/admin/devices/{device_id}")
    async def admin_rename(device_id: str, body: Rename, request: Request) -> Any:
        sess = _require_operator(request)
        label = body.label.strip()
        if not is_valid_name(label):
            raise HTTPException(status_code=422, detail="bad label")
        device = provider().store.rename_device(device_id, label)
        if device is None:
            raise HTTPException(status_code=404, detail="unknown device")
        _audit.audit("device_rename", device_id=device.id, label=device.label, by=sess.user_id)
        return device.public_dict()

    @router.delete("/admin/devices/{device_id}")
    async def admin_revoke(device_id: str, request: Request) -> Any:
        sess = _require_operator(request)
        # Ops break-glass: an operator session may remove a business's last owner phone (a lost
        # phone, before fingerprint sign-in even). The phone itself may not (routes/_revoke).
        return _revoke(provider(), device_id, by=str(sess.user_id), ip=_audit.client_ip(request),
                       allow_last_owner=True)

    return router


def _revoke(p: HqDeviceProvider, device_id: str, *, by: str, ip: str,
            allow_last_owner: bool = False) -> Any:
    try:
        device = p.store.revoke_device(device_id, by=by, allow_last_owner=allow_last_owner)
    except RedeemError as exc:
        # AC-104 / SR-41: the last owner phone of a business may not unpair itself. Ops may
        # (dashboard, `hermes hq devices revoke --force`), and the audit line names them.
        _audit.audit("device_revoke", outcome="rejected", reason=exc.code, device_id=device_id, by=by, ip=ip)
        return JSONResponse({"error": exc.code}, status_code=exc.status)
    if device is None:
        raise HTTPException(status_code=404, detail="unknown device")
    effects = on_revoked(device.id)
    from .media import purge_device
    purge_device(p.store, device.id)  # M1 SR-M-12 (also done inside the revoke transaction)
    _audit.audit("device_revoke", device_id=device.id, label=device.label, by=by, ip=ip,
                 count=effects["sockets_closed"])
    return {"device": device.public_dict(), **effects}


__all__ = ["build_router", "redeem_global_limiter", "redeem_limiter", "Settings"]
