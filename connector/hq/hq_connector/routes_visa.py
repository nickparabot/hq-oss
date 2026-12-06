"""HQ D11 C-V2 routes: pairing with Muchiround Visa, and owner approval of a new device.

* ``POST pair/visa/challenge`` (token route, ``hq-visa-pair+jwt`` stage ``challenge``): a single-use
  registration challenge bound to the new device key (SR-38). The phone puts
  ``nonce = b64url(SHA-256("hq-visa-reg-v1" || c || jkt))`` in its Visa authorize request.
* ``POST pair/visa`` (token route, stage ``register``): body ``{visa_token, id_token}``. The JWS is
  signed by the NEW device key and carries ``ath = b64url(SHA-256(visa_token))`` and the challenge
  as ``nonce``. Both Visa tokens are verified offline (C-V1, static JWKS file), their ``jti``s burned.
  The device is created here: the FIRST owner phone of a tenant whose org MFA is ops-attested
  (``hq.visa.first_owner_auto_adopt`` + a recorded ``provision.py mfa verify`` date) is created
  **active** in this one request (SR-43 / PO-1, ``approved_by='visa:first-owner'``, audit
  ``first_owner_adopted``); every other phone is created PENDING — staff/viewer/an owner's next phone
  for an owner phone's Class 3 signature (SR-41), and a first owner on a tenant with no attestation
  for ops ``hermes hq devices confirm`` (the fallback, unchanged).
* ``POST pair/visa`` (token route, stage ``link``): SR-43's second half — the SAME path and body, but
  the JWS names an identity for an ALREADY PAIRED device and is signed by that device's registered
  transport key. An owner seat is attached at once; staff/viewer is held pending the owner's
  signature. ``store.link_visa_device`` owns the decision from its own row.
* ``POST devices/{id}/confirm-by-owner`` (device bearer): an active owner device approves or denies
  a pending Visa device with its Class 3 approval-key signature (``approvals.py``).

Roles on the connector's OWN routes are enforced here and in ``role_of`` callers (viewer read-only,
staff can't approve). Every other Hermes route still gives any active device full operator scope
until SR-8 ships; staff/viewer are NOT a security boundary before then (Security delta 3.6).
"""
from __future__ import annotations

import hmac
import logging
import time
from typing import Any, Callable, Optional

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from . import audit as _audit
from .constants import (
    DEVICE_TYP, MAX_TOKEN_LIFETIME_S, OWNER_CONFIRMS_PER_10_MIN, PROVIDER_NAME, RECOVERY_DELAY_S,
    VISA_CHALLENGES_PER_MIN, VISA_REDEEM_GLOBAL_PER_MIN, VISA_REDEEM_PER_SUB_PER_MIN)
from .jws import b64url_encode
from .provider import TokenRejected
from .ratelimit import SlidingWindowLimiter
from .store import RedeemError

_log = logging.getLogger("hq_connector")

visa_challenge_limiter = SlidingWindowLimiter(VISA_CHALLENGES_PER_MIN, 60.0)  # process-wide
visa_redeem_global_limiter = SlidingWindowLimiter(VISA_REDEEM_GLOBAL_PER_MIN, 60.0)  # process-wide
visa_redeem_sub_limiter = SlidingWindowLimiter(VISA_REDEEM_PER_SUB_PER_MIN, 60.0)  # per Visa sub
owner_confirm_limiter = SlidingWindowLimiter(OWNER_CONFIRMS_PER_10_MIN, 600.0)  # per approving device

LIMITERS = (visa_challenge_limiter, visa_redeem_global_limiter, visa_redeem_sub_limiter, owner_confirm_limiter)

# Role ladder for the connector's own routes (spec v1.1 section 3.1). "operator" = a dashboard
# operator session or a CLI/QR-paired device: full scope, as before D11.
OPERATOR = "operator"
STAFF_DECISION_KINDS = ("clarify",)  # spec 3.1: staff answer clarify; never approval/sudo/needs_input/merge/deploy


def role_of(provider_obj, sess, device_id: Optional[str]) -> str:
    if device_id is None or getattr(sess, "provider", None) != PROVIDER_NAME:
        return OPERATOR
    device = provider_obj.store.get_device(device_id)
    return (device.role if device is not None and device.role else OPERATOR)


def role_error() -> JSONResponse:
    return JSONResponse({"error": "role"}, status_code=403)


def _rate_limited(event: str, ip: str, **fields) -> JSONResponse:
    _audit.audit(event, outcome="429", reason="rate_limited", ip=ip, **fields)
    return JSONResponse({"error": "rate_limited"}, status_code=429, headers={"Retry-After": "60"})


def _bearer(request: Request) -> str:
    value = request.headers.get("authorization", "")
    scheme, _, token = value.partition(" ")
    return token.strip() if scheme.lower() == "bearer" else ""


def _principal_ok(request: Request, stage: str) -> bool:
    principal = getattr(request.state, "token_principal", None)
    return (principal is not None and principal.provider == PROVIDER_NAME
            and f"hq-visa-pair:{stage}" in principal.scopes)


def add_routes(router: APIRouter, provider: Callable[[], Any], session: Callable[[Request], Any],
               device_id_of: Callable[[Any], Optional[str]]) -> None:

    def verifier_or_404(p, ip: str, event: str):
        from .visa import VisaError
        try:
            return p.visa_verifier()
        except VisaError:
            _audit.audit(event, outcome="rejected", reason="visa_disabled", ip=ip)
            return None

    @router.post("/pair/visa/challenge")
    async def visa_challenge(request: Request) -> Any:
        if not _principal_ok(request, "challenge"):
            raise HTTPException(status_code=401, detail="Unauthorized")
        ip = _audit.client_ip(request)
        if not visa_challenge_limiter.allow("*"):
            return _rate_limited("visa_challenge", ip)
        p = provider()
        if verifier_or_404(p, ip, "visa_challenge") is None:
            return JSONResponse({"error": "visa_disabled"}, status_code=404)
        try:
            claims = p.parse_visa_pair_token(_bearer(request), stage="challenge")
        except TokenRejected as exc:
            _audit.audit("visa_challenge", outcome="rejected", reason=exc.reason, ip=ip)
            raise HTTPException(status_code=401, detail="Unauthorized")
        jkt = claims.key.thumbprint
        if not p.store.consume_jti(f"visa-pair:{jkt}", claims.jti, token_exp=claims.exp):
            _audit.audit("visa_challenge", outcome="rejected", reason="jti_replay", ip=ip)
            raise HTTPException(status_code=401, detail="Unauthorized")
        try:
            challenge, expires = p.store.create_visa_challenge(jkt=jkt)
        except RedeemError as exc:
            return _rate_limited("visa_challenge", ip) if exc.status == 429 else JSONResponse(
                {"error": exc.code}, status_code=exc.status)
        _audit.audit("visa_challenge", outcome="ok", ip=ip)
        return JSONResponse(status_code=201, headers={"Cache-Control": "no-store"}, content={
            "challenge": b64url_encode(challenge), "expires_at": expires,
            "nonce_rule": "b64url(SHA-256('hq-visa-reg-v1' || challenge || jkt))"})

    @router.post("/pair/visa")
    async def pair_visa(request: Request) -> Any:
        # Two halves of SR-43 share this route: stage "register" (a new phone joins) and stage
        # "link" (an ALREADY PAIRED device attests to its own Visa identity). Same path, same body,
        # same bearer shape — the signed stage decides which, so the edge allowlist needs no row.
        link = _principal_ok(request, "link")
        if not link and not _principal_ok(request, "register"):
            raise HTTPException(status_code=401, detail="Unauthorized")
        ip = _audit.client_ip(request)
        if not visa_redeem_global_limiter.allow("*"):
            return _rate_limited("visa_pair", ip)
        p = provider()
        verifier = verifier_or_404(p, ip, "visa_pair")
        if verifier is None:
            return JSONResponse({"error": "visa_disabled"}, status_code=404)
        try:
            claims = p.parse_visa_pair_token(_bearer(request), stage="link" if link else "register")
        except TokenRejected as exc:
            _audit.audit("visa_pair", outcome="rejected", reason=exc.reason, ip=ip)
            raise HTTPException(status_code=401, detail="Unauthorized")
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict) or set(body) != {"visa_token", "id_token"} or not all(
                isinstance(body[k], str) for k in body):
            _audit.audit("visa_pair", outcome="rejected", reason="invalid_request", ip=ip)
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        from .visa import VisaError, ath, registration_nonce
        jkt = claims.key.thumbprint
        # 1. The device-signed JWS names THIS tenant token (DPoP-style binding; spike 7.2).
        try:
            bound = hmac.compare_digest(ath(body["visa_token"]).encode(), claims.ath.encode())
        except (UnicodeEncodeError, ValueError):
            bound = False
        if not bound:
            _audit.audit("visa_pair", outcome="rejected", reason="ath_mismatch", ip=ip)
            return JSONResponse({"error": "visa_token", "reason": "ath"}, status_code=401)
        # 2. The pair JWS itself is single use.
        if not p.store.consume_jti(f"visa-pair:{jkt}", claims.jti, token_exp=claims.exp):
            _audit.audit("visa_pair", outcome="rejected", reason="jti_replay", ip=ip)
            raise HTTPException(status_code=401, detail="Unauthorized")
        # 3. The connector challenge: burned on first presentation, and only for the key it was minted for.
        try:
            p.store.consume_visa_challenge(claims.challenge or b"", jkt=jkt)
        except RedeemError as exc:
            _audit.audit("visa_pair", outcome="rejected", reason=exc.code, ip=ip)
            return JSONResponse({"error": exc.code}, status_code=exc.status)
        # 4. Both Visa tokens, offline (C-V1 rules), the ID token's nonce bound to challenge + jkt,
        #    and both Visa jtis burned in the same replay cache.
        consume = lambda ns, jti, exp: p.store.consume_jti(ns, jti, token_exp=exp)  # noqa: E731
        try:
            tt, it = verifier.verify_registration(
                body["visa_token"], body["id_token"], expected_nonce=registration_nonce(claims.challenge, jkt),
                consume_jti=consume)
        except VisaError as exc:
            if exc.code in ("kid_unknown", "kid_unsupported"):
                # Spec v1.1 2.2 / AC-102: an ops alert, the user gets "Muchiround has been told".
                _log.error("hq-connector: visa_jwks_unknown_kid: %s", exc)
                _audit.audit("visa_jwks_unknown_kid", outcome="alert", reason=exc.code, ip=ip)
            _audit.audit("visa_pair", outcome="rejected", reason=exc.code, ip=ip)
            return JSONResponse({"error": "visa_token", "reason": exc.code}, status_code=401)
        if not visa_redeem_sub_limiter.allow(tt.sub):
            return _rate_limited("visa_pair", ip, sub=tt.sub)
        if link:
            # SR-43 link step: the JWS key is an existing device's transport key, so the store
            # decides from its own row. An owner seat applies now; staff/viewer waits for an owner
            # phone (SR-41) — recorded on that same row, not on a new device.
            try:
                device, applied = p.store.link_visa_device(
                    key=claims.key, approval_key=claims.approval_key, role=tt.role, visa_sub=tt.sub,
                    visa_org=tt.organization_id, email=it.email, visa_name=it.name)
            except RedeemError as exc:
                _audit.audit("visa_link_acquired", outcome="rejected", reason=exc.code, sub=tt.sub,
                             org=tt.organization_id, role=tt.role, client_id=tt.client_id,
                             auth_time=it.auth_time, ip=ip)
                return JSONResponse({"error": exc.code}, status_code=exc.status)
            _audit.audit("visa_link_acquired", outcome="ok", device_id=device.id, label=device.label,
                         status=device.status, role=device.role or device.link_role, sub=tt.sub,
                         org=tt.organization_id, client_id=tt.client_id, auth_time=it.auth_time,
                         approver="self" if applied else "owner", ip=ip)
            return JSONResponse(status_code=201, headers={"Cache-Control": "no-store"}, content={
                "device_id": device.id, "status": device.status, "label": device.label,
                "applied": applied, "role": device.role or None,
                "link_role": device.role if applied else device.link_role,
                "approver": "" if applied else "owner",
                "pending_until": None if applied else device.link_until,
                "backend_origin": p.settings.public_origin,
                "token": {"typ": DEVICE_TYP, "alg": "ES256", "max_lifetime_s": MAX_TOKEN_LIFETIME_S},
            })
        now = int(time.time())
        try:
            device = p.store.register_visa_device(
                key=claims.key, approval_key=claims.approval_key, name=claims.name, role=tt.role,
                visa_sub=tt.sub, visa_org=tt.organization_id, email=it.email, visa_name=it.name,
                first_owner_auto_adopt=p.settings.visa.auto_adopts_first_owner, now=now)
        except RedeemError as exc:
            _audit.audit("visa_pair", outcome="rejected", reason=exc.code, sub=tt.sub, org=tt.organization_id,
                         role=tt.role, client_id=tt.client_id, auth_time=it.auth_time, ip=ip)
            return JSONResponse({"error": exc.code}, status_code=exc.status)
        # SR-43 / PO-1 (C-c): both records carry the store's clock, so the audit line and the
        # device_paired event written in that transaction have the same timestamp and device id.
        _audit.audit("visa_pair", outcome="ok", ts=now, device_id=device.id, label=device.label,
                     status=device.status, sub=tt.sub, org=tt.organization_id, role=tt.role,
                     client_id=tt.client_id, auth_time=it.auth_time, approver=device.approver, ip=ip)
        if device.first_owner_adopted:
            _audit.audit("first_owner_adopted", outcome="ok", ts=now, device_id=device.id, sub=tt.sub,
                         org=tt.organization_id, role=tt.role, auth_time=it.auth_time, ip=ip)
        if device.approver == "recovery":
            # AC-104 T0: the ops channel is told the moment a recovery starts, so a business
            # whose Visa account was stolen cannot be taken over quietly. T+72 h is logged the
            # same way, where the phone is activated (provider.authenticate_device_token).
            _audit.audit("owner_recovery_started", device_id=device.id, label=device.label,
                         org=device.visa_org, sub=tt.sub, until=device.pending_until, ip=ip)
            _log.error("hq-connector: owner_recovery_started: org=%s device=%s label=%r sub=%s until=%s "
                       "(%d h)", device.visa_org, device.id, device.label, tt.sub, device.pending_until,
                       RECOVERY_DELAY_S // 3600)
        return JSONResponse(status_code=201, headers={"Cache-Control": "no-store"}, content={
            "device_id": device.id, "status": device.status, "label": device.label, "role": device.role,
            # SR-43 compat: a shipped app refuses a 201 without ``approver`` and a numeric
            # ``pending_until`` (src/visa/pair.ts), so both stay on an ACTIVE first-owner row too.
            # ``first_owner`` is additive: an app that knows it shows the first-owner done copy.
            "approver": device.approver, "pending_until": device.pending_until,
            "first_owner": device.first_owner_adopted,
            "backend_origin": p.settings.public_origin,
            "token": {"typ": DEVICE_TYP, "alg": "ES256", "max_lifetime_s": MAX_TOKEN_LIFETIME_S},
        })

    @router.post("/devices/{device_id}/confirm-by-owner")
    async def confirm_by_owner(device_id: str, request: Request) -> Any:
        sess = session(request)
        me = device_id_of(sess)
        ip = _audit.client_ip(request)
        p = provider()
        if me is None or role_of(p, sess, me) != "owner":
            # Operators confirm first-owner phones with `hermes hq devices confirm`; CLI-paired,
            # staff and viewer devices can never approve a phone (spec 3.1, SR-41).
            _audit.audit("device_owner_confirm", outcome="rejected", reason="role", device_id=device_id,
                         approver=me, ip=ip)
            return role_error()
        if not owner_confirm_limiter.allow(me):
            return _rate_limited("device_owner_confirm", ip, approver=me)
        try:
            body = await request.json()
        except ValueError:
            body = None
        if not isinstance(body, dict) or set(body) != {"decision", "challenge", "signature"}:
            return JSONResponse({"error": "invalid_request"}, status_code=400)
        try:
            device, approver = p.store.confirm_by_owner(
                device_id, approver_device_id=me, decision=body["decision"], challenge=body["challenge"],
                signature=body["signature"], origin=p.settings.public_origin, visa_org=p.settings.visa.organization_id)
        except RedeemError as exc:
            _audit.audit("device_owner_confirm", outcome="rejected", reason=exc.code, device_id=device_id,
                         approver=me, ip=ip)
            return JSONResponse({"error": exc.code}, status_code=exc.status)
        _audit.audit("device_owner_confirm", outcome="ok", device_id=device.id, label=device.label,
                     status=device.status, sub=device.visa_sub, org=device.visa_org, role=device.role,
                     approver=approver.id, ip=ip)
        if device.status == "revoked":
            from .sockets import on_revoked
            on_revoked(device.id)
        return device.public_dict()
