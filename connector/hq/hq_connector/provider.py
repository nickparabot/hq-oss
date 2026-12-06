"""``HqDeviceProvider``: the ``hq-device`` dashboard-auth provider (B.2.3, SA-3, SA-4).

* ``verify_session`` admits a device access token: a compact JWS whose protected header is
  exactly ``{"alg":"ES256","typ":"hq-device+jwt"}``, signed by the key of an active device
  (``sub``), with ``aud`` equal to ``hq.public_origin``, ``exp - iat <= 60``, at most 30 s of clock
  skew, and an unused ``jti``.
* ``verify_token`` recognises only the pairing proof (``typ: hq-pair+jwt``) and only for the
  ``/api/plugins/hq/pair/redeem`` token route; the route handler checks the MAC and redeems.
* ``supports_password`` is False, so ``/auth/password-login`` can never pair a device.
* ``interactive_login`` is False: the provider verifies device sessions but has no browser
  sign-in flow (devices pair with ``hermes hq pair``), so core keeps it out of the login page,
  ``/api/auth/providers`` and the auto-SSO redirect — no dead "Sign in with HQ device" button.
"""
from __future__ import annotations

import hashlib
import hmac
import logging
import re
import sys
import threading
import time
from dataclasses import dataclass
from typing import Any, Callable, Optional

from hermes_cli.dashboard_auth.base import (
    DashboardAuthProvider, LoginStart, ProviderError, RefreshExpiredError, Session, TokenPrincipal)

from . import audit as _audit
from .config import Finding, Settings, has_errors, runtime_findings
from .constants import (
    CLOCK_SKEW_S, DEVICE_HEADER_B64, MAX_TOKEN_LIFETIME_S, PAIR_HEADER_B64, PROVIDER_NAME,
    USER_ID_PREFIX, VISA_PAIR_HEADER_B64, VISA_PAIR_PAYLOAD_SEGMENT_MAX)
from .jws import DeviceKey, JwsError, b64url_decode, device_key_from_jwk, parse_compact, verify_es256
from .names import is_valid_name
from .sockets import RevocationWatcher, on_revoked
from .store import Device, Store

_log = logging.getLogger("hq_connector")

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_JTI_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")
_NONCE_RE = re.compile(r"^[A-Za-z0-9_-]{22,128}$")  # >= 128 bits of base64url
_PAIRING_ID_RE = re.compile(r"^[0-9A-Z]{8}$")
_MAC_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")  # 32-byte HMAC-SHA256, base64url
_ATH_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")  # SHA-256, base64url
_CHALLENGE_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")  # 32 bytes, base64url
VISA_STAGES = ("challenge", "register", "link")  # SR-43: "link" = an existing paired device attests
_RUNTIME_RECHECK_S = 30.0


class TokenRejected(Exception):
    """Internal: a token that claims to be ours was rejected. ``reason`` is safe to log."""

    def __init__(self, reason: str, device_id: str = ""):
        super().__init__(reason)
        self.reason = reason
        self.device_id = device_id


def _int_claim(payload: dict, name: str) -> int:
    value = payload.get(name)
    if not isinstance(value, int) or isinstance(value, bool):
        raise TokenRejected(f"bad_{name}")
    return value


def check_times(payload: dict, now: int) -> tuple[int, int]:
    iat, exp = _int_claim(payload, "iat"), _int_claim(payload, "exp")
    if exp <= iat or exp - iat > MAX_TOKEN_LIFETIME_S:
        raise TokenRejected("lifetime")
    if iat > now + CLOCK_SKEW_S:
        raise TokenRejected("iat_in_future")
    if exp <= now - CLOCK_SKEW_S:
        raise TokenRejected("expired")
    return iat, exp


def pairing_mac(key_bytes: bytes, device_key: DeviceKey, name: str, nonce: str) -> bytes:
    """``HMAC-SHA256(key, SEC1(pubkey) || be16(len(name_utf8)) || name_utf8 || nonce)``
    (docs/protocol/pairing.md section 3; frozen for hq-pair v1). The length prefix keeps the
    name/nonce boundary unambiguous. ``name`` is the claim exactly as sent."""
    name_b = name.encode("utf-8")
    msg = device_key.sec1 + len(name_b).to_bytes(2, "big") + name_b + nonce.encode("utf-8")
    return hmac.new(key_bytes, msg, hashlib.sha256).digest()


def normalise_short_code(code: str) -> str:
    return code.replace("-", "").replace(" ", "").upper()


@dataclass(frozen=True)
class PairClaims:
    pairing_id: str
    key: DeviceKey
    name: str
    nonce: str
    mac: bytes
    exp: int

    def mac_ok(self, secret: Optional[str], short_code: Optional[str]) -> bool:
        """True when the MAC was made with the QR secret or the manual short code."""
        ok = False
        if secret:
            ok |= hmac.compare_digest(pairing_mac(b64url_decode(secret), self.key, self.name, self.nonce), self.mac)
        if short_code:
            ok |= hmac.compare_digest(
                pairing_mac(normalise_short_code(short_code).encode("ascii"), self.key, self.name, self.nonce),
                self.mac)
        return ok


@dataclass(frozen=True)
class VisaPairClaims:
    """A verified ``hq-visa-pair+jwt`` (docs/protocol/pairing.md 10.2). Stateless checks only:
    the route burns ``jti``, the challenge and the Visa token ``jti``s."""
    stage: str
    key: DeviceKey
    jti: str
    exp: int
    name: str = ""
    approval_key: Optional[DeviceKey] = None
    challenge: Optional[bytes] = None
    ath: str = ""


def _checked_name(value: Any) -> str:
    """The ``name`` claim exactly as sent, or ``bad_name``. Never transformed: the MAC covers
    these exact bytes, and a lookalike (bidi, zero-width, control) name could spoof the
    confirmation prompt (B2; rules in names.py)."""
    if not is_valid_name(value):
        raise TokenRejected("bad_name")
    return value


class HqDeviceProvider(DashboardAuthProvider):
    name = PROVIDER_NAME
    display_name = "HQ device (paired phone)"
    supports_password = False  # SA-3: never pair via /auth/password-login
    supports_token = True  # only for the pair/redeem token route
    supports_session = True  # device access tokens on REST and the ws-ticket mint
    # A-2 (SA review of the public Webapp host, 2026-11-17): devices pair from the HQ app, so there
    # is no browser sign-in. interactive_login False keeps core from offering one on the login page
    # (the button used to render and then 503), while verify_session still admits device tokens.
    interactive_login = False

    def __init__(self, settings: Settings, store: Optional[Store] = None, *,
                 clock: Callable[[], float] = time.time,
                 runtime_probe: Optional[Callable[[], dict]] = None,
                 start_watcher: bool = True):
        self.settings = settings
        self.store = store or Store()
        self._clock = clock
        self._runtime_probe = runtime_probe or _dashboard_runtime
        self._runtime_lock = threading.Lock()
        self._runtime_checked_at = 0.0
        self._runtime_findings: list[Finding] = []
        self._start_watcher = start_watcher
        self.watcher = RevocationWatcher(self.store.revocation_generation, self.store.revoked_since,
                                         on_revoke=self._on_revoked)
        from .media import MediaPurger
        self.media_purger = MediaPurger(self.store)  # M1.1 N-8: hourly purge of expired media ids

    def _on_revoked(self, device_id: str) -> dict:
        """Cross-process revoke (the CLI revoked in another process): close this process's sockets
        and purge the device's media ids (M1, SR-M-12; the revoking transaction already did, this
        is the belt to that brace)."""
        from .media import purge_device
        effects = on_revoked(device_id)
        try:
            purge_device(self.store, device_id)
        except Exception as exc:  # keep the watcher alive
            _log.warning("hq-connector: media purge on revoke failed: %s", type(exc).__name__)
        return effects

    # ---- runtime self-check -------------------------------------------------------------------

    def runtime_findings(self, *, force: bool = False) -> list[Finding]:
        now = time.monotonic()
        with self._runtime_lock:
            if force or now - self._runtime_checked_at > _RUNTIME_RECHECK_S or not self._runtime_checked_at:
                probe = self._runtime_probe()
                self._runtime_findings = runtime_findings(
                    self.settings, auth_required=probe.get("auth_required"),
                    bound_host=probe.get("bound_host"), provider_names=probe.get("providers", ()))
                self._runtime_checked_at = now
                for f in self._runtime_findings:
                    (_log.error if f.level == "error" else _log.warning)("hq-connector self-check: %s", f.message)
            return list(self._runtime_findings)

    def _enabled(self) -> bool:
        return not has_errors(self.runtime_findings())

    # ---- device access tokens (SA-4) ---------------------------------------------------------

    def authenticate_device_token(self, access_token: str) -> tuple[Device, int]:
        """Full verification; returns ``(device, exp)`` or raises ``TokenRejected``."""
        try:
            parsed = parse_compact(access_token, header_b64=DEVICE_HEADER_B64)
        except JwsError as exc:
            raise TokenRejected("malformed") from exc
        payload = parsed.payload
        now = int(self._clock())
        sub = payload.get("sub")
        if not isinstance(sub, str) or not _ID_RE.match(sub):
            raise TokenRejected("bad_sub")
        if payload.get("aud") != self.settings.public_origin:
            raise TokenRejected("bad_aud", sub)
        _iat, exp = check_times(payload, now)
        jti = payload.get("jti")
        if not isinstance(jti, str) or not _JTI_RE.match(jti):
            raise TokenRejected("bad_jti", sub)
        device = self.store.get_device(sub)
        if device is None:
            raise TokenRejected("unknown_device", sub)
        if not verify_es256(device.key.public_key, parsed):
            raise TokenRejected("bad_signature", sub)
        if device.status == "pending" and device.approver == "recovery":
            # AC-104: this phone has been waiting out its 72 h and is saying hello. Activate it
            # here, so no scheduler has to run on a self-hosted tenant, and let this same call
            # through (the 401 below would otherwise keep it out forever).
            for activated in self.store.activate_due_recovery(now=now, device_id=device.id):
                _audit.audit("owner_recovery_completed", device_id=activated.id, label=activated.label,
                             org=activated.visa_org, role=activated.role,
                             until=activated.confirm_deadline(), at=now)
                _log.error("hq-connector: owner_recovery_completed: org=%s device=%s deadline=%s at=%s",
                           activated.visa_org, activated.id, activated.confirm_deadline(), now)
            device = self.store.get_device(device.id) or device
        if device.status != "active":
            raise TokenRejected(f"device_{device.status}", sub)
        # Replay check last, so a forged token cannot burn a legitimate jti.
        if not self.store.consume_jti(sub, jti, token_exp=exp, now=now):
            raise TokenRejected("jti_replay", sub)
        self.store.touch(device, now)
        return device, exp

    def verify_session(self, *, access_token: str) -> Optional[Session]:
        if not isinstance(access_token, str) or not access_token.startswith(DEVICE_HEADER_B64 + "."):
            return None  # not ours (cookie/basic/OAuth token): fall through silently
        if not self._enabled():
            _audit.audit("device_auth", outcome="refused", reason="self_check_failed")
            return None
        if self._start_watcher:
            self.watcher.ensure_started()
            self.media_purger.ensure_started()
        try:
            device, exp = self.authenticate_device_token(access_token)
        except TokenRejected as exc:
            _audit.audit("device_auth", outcome="rejected", reason=exc.reason, device_id=exc.device_id or None)
            return None
        except Exception as exc:  # store outage: 503, never a silent pass
            _log.warning("hq-connector: device verify failed: %s", type(exc).__name__)
            raise ProviderError("hq-device store unavailable") from exc
        return Session(
            user_id=f"{USER_ID_PREFIX}{device.id}", email="", display_name=device.label, org_id="",
            provider=PROVIDER_NAME, expires_at=exp, access_token=access_token, refresh_token="")

    def refresh_session(self, *, refresh_token: str) -> Session:
        # SA-4: the hardware key is the refresh credential; there is no refresh token.
        raise RefreshExpiredError("hq-device sessions are not refreshable")

    def revoke_session(self, *, refresh_token: str) -> None:
        return None

    def start_login(self, *, redirect_uri: str) -> LoginStart:
        # Listed as a session provider by core, but there is no browser login: devices pair with
        # `hermes hq pair` and sign their own tokens. 503 with a clear message, not a 500.
        raise ProviderError("HQ devices sign in from the HQ app; there is no browser login")

    def complete_login(self, *, code: str, state: str, code_verifier: str, redirect_uri: str) -> Session:
        raise ProviderError("HQ devices sign in from the HQ app; there is no browser login")

    # ---- pairing proof (SA-3) ------------------------------------------------------------------

    def parse_pair_token(self, token: str) -> PairClaims:
        """Stateless checks of an ``hq-pair+jwt``: header, self-signature by the embedded device
        key, ``aud``, lifetime. Raises ``TokenRejected``."""
        try:
            parsed = parse_compact(token, header_b64=PAIR_HEADER_B64)
            key = device_key_from_jwk(parsed.payload.get("jwk"))
        except JwsError as exc:
            raise TokenRejected("malformed") from exc
        payload = parsed.payload
        if not verify_es256(key.public_key, parsed):
            raise TokenRejected("bad_signature")
        if payload.get("aud") != self.settings.public_origin:
            raise TokenRejected("bad_aud")
        _iat, exp = check_times(payload, int(self._clock()))
        pairing_id = payload.get("pairing_id")
        if not isinstance(pairing_id, str) or not _PAIRING_ID_RE.match(pairing_id):
            raise TokenRejected("bad_pairing_id")
        nonce = payload.get("nonce")
        if not isinstance(nonce, str) or not _NONCE_RE.match(nonce):
            raise TokenRejected("bad_nonce")
        mac = payload.get("mac")
        if not isinstance(mac, str) or not _MAC_RE.match(mac):
            raise TokenRejected("bad_mac_format")
        return PairClaims(pairing_id=pairing_id, key=key, name=_checked_name(payload.get("name")),
                          nonce=nonce, mac=b64url_decode(mac), exp=exp)

    def parse_visa_pair_token(self, token: str, *, stage: str) -> VisaPairClaims:
        """Stateless checks of an ``hq-visa-pair+jwt`` for ``stage`` (``challenge`` or
        ``register``): exact header bytes, self-signature by the embedded NEW device key, ``aud``,
        lifetime <= 60 s, ``jti``, and the stage's own claims. Raises ``TokenRejected``."""
        try:
            parsed = parse_compact(token, header_b64=VISA_PAIR_HEADER_B64, payload_max=VISA_PAIR_PAYLOAD_SEGMENT_MAX)
            key = device_key_from_jwk(parsed.payload.get("jwk"))
        except JwsError as exc:
            raise TokenRejected("malformed") from exc
        payload = parsed.payload
        if not verify_es256(key.public_key, parsed):
            raise TokenRejected("bad_signature")
        if payload.get("aud") != self.settings.public_origin:
            raise TokenRejected("bad_aud")
        _iat, exp = check_times(payload, int(self._clock()))
        if payload.get("stage") != stage or stage not in VISA_STAGES:
            raise TokenRejected("bad_stage")
        jti = payload.get("jti")
        if not isinstance(jti, str) or not _JTI_RE.match(jti):
            raise TokenRejected("bad_jti")
        if stage == "challenge":
            if set(payload) - {"jwk", "aud", "iat", "exp", "jti", "stage"}:
                raise TokenRejected("unexpected_claim")
            return VisaPairClaims(stage=stage, key=key, jti=jti, exp=exp)
        if set(payload) - {"jwk", "approval_jwk", "name", "nonce", "ath", "aud", "iat", "exp", "jti", "stage"}:
            raise TokenRejected("unexpected_claim")
        try:
            approval_key = device_key_from_jwk(payload.get("approval_jwk"))
        except JwsError as exc:
            raise TokenRejected("bad_approval_jwk") from exc
        nonce, ath = payload.get("nonce"), payload.get("ath")
        if not isinstance(nonce, str) or not _CHALLENGE_RE.match(nonce):
            raise TokenRejected("bad_nonce")
        if not isinstance(ath, str) or not _ATH_RE.match(ath):
            raise TokenRejected("bad_ath")
        return VisaPairClaims(stage=stage, key=key, jti=jti, exp=exp, name=_checked_name(payload.get("name")),
                              approval_key=approval_key, challenge=b64url_decode(nonce), ath=ath)

    def visa_verifier(self):
        """The tenant's Visa verifier (C-V1), or ``VisaError("disabled")`` when ``hq.visa`` is off,
        misconfigured, or there is no public origin. Built once; the JWKS file reloads itself."""
        from .visa import VisaVerifier
        v = getattr(self, "_visa_verifier", None)
        if v is None:
            v = VisaVerifier(self.settings.visa, audience=self.settings.public_origin or "", clock=self._clock)
            self._visa_verifier = v
        return v

    def verify_token(self, *, token: str) -> Optional[TokenPrincipal]:
        if isinstance(token, str) and token.startswith(VISA_PAIR_HEADER_B64 + "."):
            return self._verify_visa_pair_token(token)
        if not isinstance(token, str) or not token.startswith(PAIR_HEADER_B64 + "."):
            return None
        if not self._enabled():
            _audit.audit("pair_auth", outcome="refused", reason="self_check_failed")
            return None
        try:
            claims = self.parse_pair_token(token)
        except TokenRejected as exc:
            _audit.audit("pair_auth", outcome="rejected", reason=exc.reason)
            return None
        return TokenPrincipal(principal=f"hq-pair:{claims.pairing_id}", provider=PROVIDER_NAME,
                              scopes=("hq-pair",))

    def _verify_visa_pair_token(self, token: str) -> Optional[TokenPrincipal]:
        """Token-route seam for ``/pair/visa`` and ``/pair/visa/challenge``: the signature and
        shape only (either stage); the route handler re-parses for its own stage and does the rest."""
        if not self._enabled():
            _audit.audit("visa_pair_auth", outcome="refused", reason="self_check_failed")
            return None
        last: Optional[TokenRejected] = None
        for stage in VISA_STAGES:
            try:
                claims = self.parse_visa_pair_token(token, stage=stage)
            except TokenRejected as exc:
                last = exc
                if exc.reason != "bad_stage":
                    break
                continue
            return TokenPrincipal(principal=f"hq-visa-pair:{claims.key.thumbprint[:16]}", provider=PROVIDER_NAME,
                                  scopes=("hq-visa-pair", f"hq-visa-pair:{stage}"))
        _audit.audit("visa_pair_auth", outcome="rejected", reason=last.reason if last else "malformed")
        return None


def _dashboard_runtime() -> dict:
    """Bind/gate/provider facts from the running dashboard; empty outside the dashboard."""
    out: dict = {}
    web = sys.modules.get("hermes_cli.web_server")
    if web is not None:
        state = getattr(getattr(web, "app", None), "state", None)
        if state is not None:
            auth_required = getattr(state, "auth_required", None)
            out["auth_required"] = auth_required if isinstance(auth_required, bool) else None
            out["bound_host"] = getattr(state, "bound_host", None)
    try:
        from hermes_cli.dashboard_auth import list_providers
        out["providers"] = [p.name for p in list_providers()]
    except Exception:
        out["providers"] = []
    return out
