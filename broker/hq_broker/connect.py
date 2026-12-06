"""The connect flow, broker half (HQ Connect E3; spike §5; SR-C5, SR-C6, SR-C13 option a; spec
BR-4, BR-6, BR-31, AC-3, AC-4, AC-5, AC-9, AC-49, AC-51, AC-63).

    phone (enrolled owner device)                      broker
    POST /v1/connect/start {toolkit}  (device JWS) --> catalogue + allow-list + no live attempt
                                                       link(uid(T), auth_config) -> ca, redirect
                                    <-- {attempt_id, start_url=/c/<ticket>, expires_at}
    tab: GET /c/<ticket>                           --> burn ticket, set __Host-hqc cookie,
                                                       302 Visa /auth (prompt=none, max_age=600)
    tab: GET /v/visa?code&state                    --> cookie -> attempt; state; code -> refresh
                                                       -> org token for T's org + broker resource;
                                                       must be an owner (hqc:connect), fresh
                                                       302 Composio redirect_url
    Google consent, Composio
    tab: GET /v/oauth?session_uri=                 --> cookie -> attempt (owner_ok);
                                                       complete_auth(uid(T), session_uri);
                                                       same ca and toolkit as link(); listed for
                                                       uid(T), ACTIVE, PRIVATE -> connection on
                                    <-- 302 App Link /app/connect/done?a=<attempt> (or a page)

`hqc connect-link <tenant> <toolkit>` mints the same attempt with origin "ops" (no device): the
person who opens it still has to pass the Visa owner check in the tab (AC-51 -> AC-49).

Refusals in the tab all get the same neutral page (no oracle), a `security.*` Activity row and,
where a Composio account was started, its deletion (AC-4). Callback parameters are never proof:
only `complete_auth` plus the broker's own attempt and Composio's own listing are.
"""

from __future__ import annotations

import base64
import logging
import secrets
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable, Optional

from .composio import ComposioClient, ComposioError, ComposioHttpError
from .config import ConnectSettings
from .connect_store import Attempt, ConnectStore, check_toolkit
from .devicejws import DeviceKey, JwsError, peek_request, verify_enrol, verify_request
from .identity import USER_ID_RE
from .oidc import RETRY_WITH_LOGIN, OidcError, VisaOidc, authorize_url, pkce_pair
from .store import Store, StoreError, Tenant
from .visa import VisaError, VisaVerifier, ath, enrol_nonce

log = logging.getLogger("hq_broker")

COOKIE = "__Host-hqc"
SESSION_URI_MAX = 2048

# Provider-side steps shown after a disconnect (BR-31, SR-C17). Keyed by toolkit prefix.
PROVIDER_CHECKLIST = {
    "google": ["Remove Composio at myaccount.google.com/permissions if it is still listed."],
    "gmail": ["Remove Composio at myaccount.google.com/permissions if it is still listed.",
              "Check Gmail settings for forwarding addresses and filters you did not create."],
    "whatsapp": ["Remove the Muchiround HQ app in your Meta Business settings."],
}


def _checklist(toolkit: str) -> list[str]:
    for prefix in ("gmail", "whatsapp", "google"):
        if toolkit.startswith(prefix):
            return PROVIDER_CHECKLIST[prefix]
    return []


def _parse_expiry(value: str, fallback: int) -> int:
    try:
        return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp())
    except (ValueError, AttributeError):
        return fallback


class Refused(Exception):
    """A phone-route refusal: HTTP status + a stable error code (+ optional reason)."""

    def __init__(self, status: int, code: str, reason: str | None = None) -> None:
        super().__init__(code)
        self.status, self.code, self.reason = status, code, reason

    def body(self) -> dict:
        return {"error": self.code} | ({"reason": self.reason} if self.reason else {})


@dataclass(frozen=True)
class DevicePrincipal:
    tenant_id: str
    device_key_id: str
    user_id: str
    tenant_status: str

    def __repr__(self) -> str:
        return f"DevicePrincipal({self.tenant_id}/{self.device_key_id})"


@dataclass
class TabResult:
    """What a browser-tab route answers: a redirect or the neutral/done page."""

    status: int
    location: Optional[str] = None
    page: Optional[str] = None  # "neutral" | "done"
    set_cookie: Optional[tuple[str, int]] = None  # (value, max_age)
    clear_cookie: bool = False
    detail: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def neutral(cls, clear: bool = False) -> "TabResult":
        return cls(400, page="neutral", clear_cookie=clear)


class ConnectService:
    def __init__(self, store: Store, composio: ComposioClient, settings: ConnectSettings,
                 verifier: VisaVerifier | None = None, oidc: VisaOidc | None = None,
                 clock: Callable[[], float] = time.time) -> None:
        self.store = store
        self.cs = ConnectStore(store)
        self.composio = composio
        self.settings = settings
        self.verifier = verifier
        self.oidc = oidc
        self._clock = clock

    def _now(self) -> int:
        return int(self._clock())

    @property
    def origin(self) -> str:
        return self.settings.public_origin

    # -- housekeeping -----------------------------------------------------------------------

    def _delete_quietly(self, ca: str | None, tenant_id: str | None) -> None:
        if not ca:
            return
        try:
            self.composio.delete_account(ca)
        except ComposioError:
            # Left pending at Composio: it can never activate without complete_auth by the
            # broker, and Composio expires it after 10 minutes. Logged for ops, no id in the line.
            self.cs.security("delete_failed", tenant_id)

    def sweep(self) -> None:
        for tenant_id, ca in self.cs.expire_attempts():
            self._delete_quietly(ca, tenant_id)

    # -- start (phone or ops) ---------------------------------------------------------------

    def start(self, tenant: Tenant, toolkit: str, *, origin: str,
              device_key_id: str | None = None) -> dict:
        """AC-3 checks, then link(). Returns what the phone may see: nothing from Composio."""
        try:
            check_toolkit(toolkit)
        except ValueError:
            raise Refused(404, "unknown_app") from None
        if tenant.status != "active":
            raise Refused(403, "tenant_paused")
        if not USER_ID_RE.fullmatch(tenant.user_id):  # pragma: no cover - store enforces it
            raise Refused(500, "internal")
        self.sweep()
        entry = self.cs.catalogue(toolkit)
        if entry is None or toolkit not in self.cs.tenant_toolkits(tenant.tenant_id):
            raise Refused(404, "unknown_app")
        if self.cs.active_connection(tenant.tenant_id, toolkit) is not None:
            raise Refused(409, "already_connected")
        if self.cs.live_attempt(tenant.tenant_id, toolkit) is not None:
            raise Refused(409, "attempt_live")
        try:
            link = self.composio.link(tenant.user_id, entry.auth_config_id)
        except ComposioError:
            raise Refused(502, "composio_unavailable") from None
        now = self._now()
        expires = min(_parse_expiry(link.expires_at, now + 600), now + 600)
        try:
            attempt_id, ticket = self.cs.create_attempt(
                tenant_id=tenant.tenant_id, toolkit=toolkit, origin=origin,
                device_key_id=device_key_id, composio_account_id=link.connected_account_id,
                redirect_url=link.redirect_url, expires_at=expires)
        except StoreError:
            self._delete_quietly(link.connected_account_id, tenant.tenant_id)
            raise Refused(409, "attempt_live") from None
        return {"attempt_id": attempt_id, "start_url": f"{self.origin}/c/{ticket}",
                "expires_at": expires}

    # -- the tab ----------------------------------------------------------------------------

    def _redirect_uri(self) -> str:
        return f"{self.origin}/v/visa"

    def open_ticket(self, ticket: str) -> TabResult:
        """GET /c/{ticket}: burn it, set the attempt cookie, go to Visa silently."""
        self.sweep()
        cookie = secrets.token_urlsafe(32)
        state = secrets.token_urlsafe(32)
        verifier, challenge = pkce_pair()
        oidc_nonce = secrets.token_urlsafe(32)
        attempt = self.cs.open_ticket(ticket, cookie=cookie, state=state, pkce_verifier=verifier,
                                      oidc_nonce=oidc_nonce)
        if attempt is None:
            self.cs.security("ticket_refused", None)
            return TabResult.neutral()
        tenant = self.cs.tenant_by_id(attempt.tenant_id)
        if tenant is None or tenant.status != "active":
            self._refuse(attempt, "tenant_not_active")
            return TabResult.neutral()
        url = authorize_url(issuer=self.settings.visa_issuer, client_id=self.settings.web_client_id,
                            redirect_uri=self._redirect_uri(), state=state, nonce=oidc_nonce,
                            code_challenge=challenge, max_age=self.settings.tab_auth_max_age_s,
                            silent=True)
        max_age = max(1, attempt.expires_at - self._now())
        return TabResult(302, location=url, set_cookie=(cookie, max_age))

    def _refuse(self, attempt: Attempt, reason: str) -> None:
        self.cs.fail(attempt.attempt_id, reason)
        self.cs.security(f"connect.{reason}", attempt.tenant_id, attempt.attempt_id)
        self._delete_quietly(attempt.composio_account_id, attempt.tenant_id)

    def _live_attempt_for_cookie(self, cookie: str | None, want: str) -> Attempt | str:
        if not cookie:
            return "missing_cookie"
        attempt = self.cs.attempt_by_cookie(cookie)
        if attempt is None:
            return "unknown_cookie"
        if attempt.expires_at <= self._now():
            return "expired"
        if attempt.status != want:
            return f"wrong_state_{attempt.status}"
        return attempt

    def visa_callback(self, cookie: str | None, params: dict[str, str]) -> TabResult:
        """GET /v/visa: the owner check (SR-C6, AC-49)."""
        got = self._live_attempt_for_cookie(cookie, "visa")
        if isinstance(got, str):
            self.cs.security(f"visa_callback.{got}", None)
            if got == "expired" and cookie:
                a = self.cs.attempt_by_cookie(cookie)
                if a is not None:
                    self._refuse(a, "expired")
            return TabResult.neutral(clear=bool(cookie))
        attempt = got
        state = params.get("state", "")
        if not state or attempt.state_hash is None or not _hash_eq(attempt.state_hash, state):
            self._refuse(attempt, "state_mismatch")
            return TabResult.neutral(clear=True)
        error = params.get("error")
        if error:
            if error in RETRY_WITH_LOGIN and not attempt.silent_tried:
                new_state = secrets.token_urlsafe(32)
                verifier, challenge = pkce_pair()
                self.cs.rearm_login(attempt.attempt_id, state=new_state, pkce_verifier=verifier)
                url = authorize_url(
                    issuer=self.settings.visa_issuer, client_id=self.settings.web_client_id,
                    redirect_uri=self._redirect_uri(), state=new_state,
                    nonce=attempt.oidc_nonce or "", code_challenge=challenge,
                    max_age=self.settings.tab_auth_max_age_s, silent=False)
                return TabResult(302, location=url)
            self._refuse(attempt, "visa_error")
            return TabResult.neutral(clear=True)
        code = params.get("code", "")
        if not code or len(code) > 512 or not attempt.pkce_verifier or not attempt.oidc_nonce:
            self._refuse(attempt, "visa_no_code")
            return TabResult.neutral(clear=True)
        tenant = self.cs.tenant_by_id(attempt.tenant_id)
        assert tenant is not None and self.oidc is not None and self.verifier is not None
        web = self.settings.web_client_id
        try:
            tokens = self.oidc.exchange_code(code=code, code_verifier=attempt.pkce_verifier,
                                             redirect_uri=self._redirect_uri())
            # Logto refuses this for an organization the user is not a member of: another
            # tenant's owner stops here (SR-C6).
            org_token = self.oidc.org_token(refresh_token=tokens.refresh_token,
                                            organization_id=tenant.visa_org_id,
                                            resource=self.origin)
        except OidcError as exc:
            self._refuse(attempt, "visa_not_member" if exc.code in (
                "invalid_grant", "invalid_target", "access_denied") else "visa_token_endpoint")
            return TabResult.neutral(clear=True)
        try:
            ot = self.verifier.verify_org_token(org_token, client_id=web,
                                                organization_id=tenant.visa_org_id)
            self.verifier.verify_id_token(tokens.id_token, client_id=web, expected_sub=ot.sub,
                                          expected_nonce=attempt.oidc_nonce,
                                          max_auth_age_s=self.settings.tab_auth_max_age_s)
        except VisaError as exc:
            self._refuse(attempt, f"visa_{exc.code}")
            return TabResult.neutral(clear=True)
        if not self.cs.consume_jti("visa-tab", ot.jti, ot.exp):
            self._refuse(attempt, "visa_replay")
            return TabResult.neutral(clear=True)
        if not self.cs.owner_ok(attempt.attempt_id, ot.sub):
            self._refuse(attempt, "expired")
            return TabResult.neutral(clear=True)
        assert attempt.redirect_url
        return TabResult(302, location=attempt.redirect_url)

    def verifier_callback(self, cookie: str | None, session_uri: str | None) -> TabResult:
        """GET /v/oauth: Composio's callback verifier (SR-C5, AC-4). The query carries no ids; the
        attempt comes from the cookie, the identity from the broker's tenant row."""
        got = self._live_attempt_for_cookie(cookie, "owner_ok")
        if isinstance(got, str):
            # No cookie: complete_auth is never called, so the connection never activates.
            self.cs.security(f"verifier.{got}", None)
            if cookie:
                a = self.cs.attempt_by_cookie(cookie)
                if a is not None and a.status in ("visa", "started", "owner_ok"):
                    self._refuse(a, f"verifier_{got}")
            return TabResult.neutral(clear=bool(cookie))
        attempt = got
        if not session_uri or len(session_uri) > SESSION_URI_MAX:
            self._refuse(attempt, "verifier_no_session_uri")
            return TabResult.neutral(clear=True)
        if not self.cs.claim_for_completion(attempt.attempt_id):
            self.cs.security("verifier.race", attempt.tenant_id, attempt.attempt_id)
            return TabResult.neutral(clear=True)
        tenant = self.cs.tenant_by_id(attempt.tenant_id)
        assert tenant is not None
        try:
            ca, toolkit = self.composio.complete_auth(tenant.user_id, session_uri)
        except ComposioHttpError as exc:
            self._refuse(attempt, "session_uri_rejected" if exc.status in (400, 404)
                         else "complete_auth_failed")
            return TabResult.neutral(clear=True)
        except ComposioError:
            self._refuse(attempt, "complete_auth_failed")
            return TabResult.neutral(clear=True)
        if ca != attempt.composio_account_id or toolkit.lower() != attempt.toolkit:
            # Composio activated some other pending connection of this user_id: not the one this
            # tab started. Delete both (AC-4).
            self._delete_quietly(ca if ca != attempt.composio_account_id else None,
                                 attempt.tenant_id)
            self._refuse(attempt, "account_mismatch")
            return TabResult.neutral(clear=True)
        try:
            info = self.composio.find_account(tenant.user_id, ca)
        except ComposioError:
            info = None
        if (info is None or info.status != "ACTIVE" or info.account_type != "PRIVATE"
                or info.user_id != tenant.user_id):
            self._refuse(attempt, "account_not_active_private")
            return TabResult.neutral(clear=True)
        entry = self.cs.catalogue(attempt.toolkit)
        try:
            cn = self.cs.complete(attempt.attempt_id, entry.auth_kind if entry else "managed")
        except StoreError:
            self._refuse(attempt, "expired")
            return TabResult.neutral(clear=True)
        if attempt.origin == "device" and self.settings.app_done_url:
            return TabResult(302, location=f"{self.settings.app_done_url}?a={attempt.attempt_id}",
                             clear_cookie=True, detail={"connection_id": cn})
        return TabResult(200, page="done", clear_cookie=True,
                         detail={"connection_id": cn, "toolkit": attempt.toolkit})

    # -- phone: enrolment and signed requests -----------------------------------------------

    def enrol(self, authorization: str, body: Any) -> dict:
        """POST /v1/devices/enrol (BR-6, AC-9, SR-C13 option a)."""
        assert self.verifier is not None
        scheme, _, token = authorization.partition(" ")
        if scheme != "HQC-Enrol" or not token:
            raise Refused(401, "unauthorized")
        try:
            claims = verify_enrol(token.strip(), audience=self.origin, now=self._now())
        except JwsError:
            raise Refused(401, "unauthorized") from None
        if not isinstance(body, dict) or set(body) != {"visa_token", "id_token"}:
            raise Refused(400, "invalid_request")
        visa_token, id_token = body["visa_token"], body["id_token"]
        if not isinstance(visa_token, str) or not isinstance(id_token, str):
            raise Refused(400, "invalid_request")
        if not self.cs.consume_jti(f"enrol:{claims.key.thumbprint}", claims.jti, claims.exp):
            raise Refused(401, "unauthorized")
        if not self.cs.burn_challenge(claims.challenge):
            raise Refused(410, "challenge_unavailable")
        try:
            if not _str_eq(ath(visa_token), claims.ath):
                raise Refused(401, "visa_token", "ath")
        except (UnicodeEncodeError, ValueError):
            raise Refused(401, "visa_token", "ath") from None
        native = self.settings.native_client_id
        try:
            # The org claim only picks which tenant's org the full check then pins.
            tenant = self.cs.tenant_by_org(self.verifier.org_of(visa_token))
            if tenant is None:
                raise VisaError("org", "no such business")
            ot = self.verifier.verify_org_token(visa_token, client_id=native,
                                                organization_id=tenant.visa_org_id)
            nonce = enrol_nonce(_b64d(claims.challenge), claims.key.thumbprint)
            it = self.verifier.verify_id_token(id_token, client_id=native, expected_sub=ot.sub,
                                               expected_nonce=nonce,
                                               max_auth_age_s=self.settings.enrol_auth_max_age_s)
        except VisaError as exc:
            self.cs.security(f"enrol.{exc.code}", None)
            if exc.code == "not_owner":
                raise Refused(403, "not_owner") from None
            raise Refused(401, "visa_token", exc.code) from None
        if tenant.status != "active":
            raise Refused(403, "tenant_paused")
        if not self.cs.consume_jti(f"visa:{ot.sub}", f"at:{ot.jti}", ot.exp) or (
                it.jti and not self.cs.consume_jti(f"visa:{ot.sub}", f"id:{it.jti}", it.exp)):
            raise Refused(401, "visa_token", "replay")
        dk = self.cs.enrol_device(tenant.tenant_id, claims.key, ot.sub)
        if dk is None:
            raise Refused(409, "key_already_enrolled")
        return {"device_key_id": dk, "status": "active"}

    def authenticate_device(self, authorization: str, method: str, path: str,
                            raw_body: bytes) -> DevicePrincipal:
        scheme, _, token = authorization.partition(" ")
        if scheme != "HQC-Device" or not token:
            raise Refused(401, "unauthorized")
        try:
            parsed, dk = peek_request(token.strip())
        except JwsError:
            raise Refused(401, "unauthorized") from None
        device = self.cs.device(dk)
        if device is None or device.revoked:
            raise Refused(401, "unauthorized")
        try:
            claims = verify_request(parsed, device.key, audience=self.origin, now=self._now(),
                                    method=method, path=path, raw_body=raw_body)
        except JwsError:
            raise Refused(401, "unauthorized") from None
        if not self.cs.burn_challenge(claims.challenge):
            raise Refused(401, "unauthorized")
        tenant = self.cs.tenant_by_id(device.tenant_id)
        if tenant is None or tenant.status == "offboarded":
            raise Refused(401, "unauthorized")
        return DevicePrincipal(tenant.tenant_id, dk, tenant.user_id, tenant.status)

    def tenant_of(self, p: DevicePrincipal) -> Tenant:
        t = self.cs.tenant_by_id(p.tenant_id)
        assert t is not None
        return t

    # -- apps and disconnect ----------------------------------------------------------------

    def apps(self, p: DevicePrincipal) -> list[dict]:
        """AC-5: this tenant only; state, label and the broker's own connection id."""
        self.sweep()
        toolkits = set(self.cs.tenant_toolkits(p.tenant_id))
        conns = {}
        for c in self.cs.connections(p.tenant_id):
            if c.status != "disconnected":
                conns[c.toolkit] = c
        out = []
        for toolkit in sorted(toolkits | set(conns)):
            c = conns.get(toolkit)
            if c is not None:
                state = {"on": "on", "paused": "paused"}.get(c.status, "broken")
                out.append({"app": toolkit, "state": state, "label": c.label,
                            "connection_id": c.connection_id})
            elif self.cs.live_attempt(p.tenant_id, toolkit):
                out.append({"app": toolkit, "state": "connecting", "label": None,
                            "connection_id": None})
            else:
                out.append({"app": toolkit, "state": "not_connected", "label": None,
                            "connection_id": None})
        return out

    def disconnect(self, tenant_id: str, connection_id: str) -> dict | None:
        """BR-31 disconnect one app: pause, revoke upstream (best effort), delete, record each
        step. None if the connection isn't this tenant's (404, same as unknown)."""
        c = self.cs.connection(tenant_id, connection_id)
        if c is None:
            return None
        if c.status == "disconnected":
            return {"connection_id": c.connection_id, "state": "disconnected",
                    "revoked": None, "provider_checklist": _checklist(c.toolkit)}
        self.cs.set_connection_status(tenant_id, connection_id, "paused", "disconnect_begin")
        try:
            revoked = self.composio.revoke_account(c.composio_account_id)
        except ComposioError:
            revoked = False
        self.cs.activity("connection.revoke", tenant_id,
                         f"{connection_id} {'ok' if revoked else 'not_supported_or_failed'}")
        try:
            self.composio.delete_account(c.composio_account_id)
        except ComposioError:
            self.cs.set_connection_status(tenant_id, connection_id, "broken", "delete_failed")
            raise Refused(502, "composio_unavailable") from None
        self.cs.set_connection_status(tenant_id, connection_id, "disconnected", "deleted")
        return {"connection_id": connection_id, "state": "disconnected", "revoked": revoked,
                "provider_checklist": _checklist(c.toolkit)}


def _hash_eq(stored: bytes, value: str) -> bool:
    import hashlib
    import hmac

    return hmac.compare_digest(stored, hashlib.sha256(value.encode()).digest())


def _str_eq(a: str, b: str) -> bool:
    import hmac

    return hmac.compare_digest(a.encode(), b.encode())


def _b64d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


__all__ = ["COOKIE", "ConnectService", "DevicePrincipal", "Refused", "TabResult", "DeviceKey"]
