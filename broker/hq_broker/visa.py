"""Offline verification of Muchiround Visa (Logto) tokens at the broker (HQ Connect E3).

Reused from the connector's C-V1 verifier (`connector/hq/hq_connector/visa.py`, branch
connector/visa-verifier e26b2ba): the same JWKS-file handling, the same pinned ES384 header rules,
the same F-2 / F-3 refusals and the same time rules. What differs is the caller: the connector
serves ONE tenant, the broker serves many, so the expected organization comes from the broker's
own tenant table (never from the request) and is passed in per call.

Two token kinds reach the broker (spike §3.4, §5; spec BR-6, AC-9, AC-49):

* **Broker org token** (`at+jwt`): an organization token for the broker's Visa API resource,
  `aud` = the broker origin (one string), `organization_id` = the tenant's org, `client_id` = the
  client that asked for it (the HQ Native app at enrolment, the broker's web client in the tab).
  Scopes come from the user's org role for the broker resource; G5 links `hqc:connect` and
  `hqc:approve` to the **owner** role only, so a staff or viewer token carries neither and is
  refused here. The generic `urn:logto:resource:organizations` shape is refused (F-2: it is not
  role-filtered for API resources), as is a token without `organization_id` (F-3).
* **ID token** from the same sign-in: `aud` = the same client, `nonce` = the value the broker bound
  (enrolment: hash of the broker challenge and the new key's thumbprint; tab: the attempt's OIDC
  nonce), `auth_time` no older than the caller's max age (freshness; Visa has no `amr`, Visa spike
  F-5, so MFA is Visa's org policy and freshness is what the broker can check).

Keys come only from a JWKS file that ops write with `hqc visa-jwks`; nothing here fetches. Error
messages never contain token material.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import stat
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

ALG = "ES384"
ACCESS_TYP = "at+jwt"
ID_TYP_ALLOWED = (None, "JWT")  # Logto >= 1.42 sends no typ on ID tokens

SCOPE_CONNECT, SCOPE_APPROVE = "hqc:connect", "hqc:approve"
OWNER_SCOPES = frozenset({SCOPE_CONNECT, SCOPE_APPROVE})

CLOCK_SKEW_S = 30
ACCESS_MAX_LIFETIME_S = 3600  # Logto org tokens; the broker resource TTL is set at G5
ID_MAX_LIFETIME_S = 3600
TOKEN_MAX_CHARS = 8192
JWKS_MAX_BYTES = 64 * 1024
JWKS_MAX_KEYS = 16
_P384_COORD = 48
_SIG_LEN = 2 * _P384_COORD
_PRIVATE_JWK_MEMBERS = frozenset({"d", "p", "q", "dp", "dq", "qi", "k", "oth"})
_ALLOWED_HEADER_MEMBERS = frozenset({"alg", "typ", "kid"})  # no jku/jwk/x5u/x5c/crit
_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]+$")


class VisaError(ValueError):
    """A Visa token or the key file was refused. `code` is stable for audit lines and tests."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


# ---- JWKS file -----------------------------------------------------------------------------


def _b64url_decode(segment: Any) -> bytes:
    if (not isinstance(segment, str) or not segment or not _B64URL_RE.match(segment)
            or len(segment) % 4 == 1):
        raise VisaError("malformed", "bad base64url")
    try:
        return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))
    except (binascii.Error, ValueError) as exc:
        raise VisaError("malformed", "bad base64url") from exc


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def p384_key_from_jwk(jwk: Any) -> ec.EllipticCurvePublicKey:
    if not isinstance(jwk, dict):
        raise VisaError("jwks_invalid", "JWKS entry is not an object")
    if _PRIVATE_JWK_MEMBERS & set(jwk):
        raise VisaError("jwks_private_key", "JWKS file contains private key material; refusing it")
    if jwk.get("kty") != "EC" or jwk.get("crv") != "P-384":
        raise VisaError("jwks_unsupported_key", "JWKS key is not EC P-384")
    if jwk.get("alg") not in (None, ALG) or jwk.get("use") not in (None, "sig"):
        raise VisaError("jwks_unsupported_key", "JWKS key is not an ES384 signing key")
    x, y = _b64url_decode(jwk.get("x")), _b64url_decode(jwk.get("y"))
    if len(x) != _P384_COORD or len(y) != _P384_COORD:
        raise VisaError("jwks_invalid", "bad P-384 coordinate length")
    try:
        return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP384R1(), b"\x04" + x + y)
    except ValueError as exc:
        raise VisaError("jwks_invalid", "JWKS point is not on P-384") from exc


def parse_jwks(raw: bytes) -> tuple[dict[str, ec.EllipticCurvePublicKey], frozenset[str]]:
    if len(raw) > JWKS_MAX_BYTES:
        raise VisaError("jwks_invalid", "JWKS file is too large")
    try:
        doc = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise VisaError("jwks_invalid", "JWKS file is not JSON") from exc
    keys = doc.get("keys") if isinstance(doc, dict) else None
    if not isinstance(keys, list) or not keys or len(keys) > JWKS_MAX_KEYS:
        raise VisaError("jwks_invalid", f"JWKS file must hold 1-{JWKS_MAX_KEYS} keys")
    good: dict[str, ec.EllipticCurvePublicKey] = {}
    skipped: set[str] = set()
    for jwk in keys:
        kid = jwk.get("kid") if isinstance(jwk, dict) else None
        if not isinstance(kid, str) or not kid:
            raise VisaError("jwks_invalid", "JWKS key without kid")
        if kid in good or kid in skipped:
            raise VisaError("jwks_invalid", "duplicate kid in JWKS file")
        try:
            good[kid] = p384_key_from_jwk(jwk)
        except VisaError as exc:
            if exc.code != "jwks_unsupported_key":
                raise
            skipped.add(kid)
    if not good:
        raise VisaError("jwks_invalid", "JWKS file has no EC P-384 signing key")
    return good, frozenset(skipped)


class JwksFile:
    """The static key set, re-read when the file changes. A group- or world-writable file is
    refused: whoever can write it can mint owner tokens."""

    def __init__(self, path: Path | str):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._stamp: Optional[tuple] = None
        self._keys: dict[str, ec.EllipticCurvePublicKey] = {}
        self._skipped: frozenset[str] = frozenset()

    def load(self, *, force: bool = False) -> dict[str, ec.EllipticCurvePublicKey]:
        with self._lock:
            try:
                st = os.stat(self.path)
            except FileNotFoundError as exc:
                raise VisaError("jwks_missing", "the Visa key file is missing; run `hqc visa-jwks`") from exc
            except OSError as exc:
                raise VisaError("jwks_unreadable", "the Visa key file cannot be read") from exc
            if not stat.S_ISREG(st.st_mode):
                raise VisaError("jwks_unreadable", "the Visa key file is not a regular file")
            if st.st_mode & 0o022:
                raise VisaError("jwks_writable", "the Visa key file is group/world-writable")
            stamp = (st.st_ino, st.st_mtime_ns, st.st_size)
            if force or stamp != self._stamp:
                try:
                    raw = self.path.read_bytes()
                except OSError as exc:
                    raise VisaError("jwks_unreadable", "the Visa key file cannot be read") from exc
                self._keys, self._skipped = parse_jwks(raw)
                self._stamp = stamp
            return self._keys

    def key_for(self, kid: str) -> ec.EllipticCurvePublicKey:
        keys = self.load()
        if kid not in keys:
            keys = self.load(force=True)
        if kid in keys:
            return keys[kid]
        if kid in self._skipped:
            raise VisaError("kid_unsupported", "Visa signing key is not an EC P-384 key")
        raise VisaError("kid_unknown", "Visa signing key is not in the key file; run `hqc visa-jwks`")


# ---- tokens --------------------------------------------------------------------------------


@dataclass(frozen=True)
class _Jwt:
    header: dict[str, Any]
    claims: dict[str, Any]
    signing_input: bytes
    signature: bytes


def _split(token: Any) -> _Jwt:
    if not isinstance(token, str) or len(token) > TOKEN_MAX_CHARS or token.count(".") != 2:
        raise VisaError("malformed", "not a compact JWS")
    head, body, sig = token.split(".")
    try:
        header = json.loads(_b64url_decode(head))
        claims = json.loads(_b64url_decode(body))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise VisaError("malformed", "header or payload is not JSON") from exc
    if not isinstance(header, dict) or not isinstance(claims, dict):
        raise VisaError("malformed", "header or payload is not an object")
    return _Jwt(header, claims, f"{head}.{body}".encode("ascii"), _b64url_decode(sig))


def _check_header(jwt: _Jwt, *, typ_allowed: tuple) -> str:
    h = jwt.header
    if set(h) - _ALLOWED_HEADER_MEMBERS:
        raise VisaError("header", "unexpected protected header member")
    if h.get("alg") != ALG:
        raise VisaError("alg", "token is not ES384")
    if h.get("typ") not in typ_allowed:
        raise VisaError("typ", "unexpected token type")
    kid = h.get("kid")
    if not isinstance(kid, str) or not kid or len(kid) > 128:
        raise VisaError("header", "token has no kid")
    return kid


def _verify_signature(jwt: _Jwt, key: ec.EllipticCurvePublicKey) -> None:
    if len(jwt.signature) != _SIG_LEN:
        raise VisaError("signature", "signature length")
    r = int.from_bytes(jwt.signature[:_P384_COORD], "big")
    s = int.from_bytes(jwt.signature[_P384_COORD:], "big")
    if r == 0 or s == 0:
        raise VisaError("signature", "signature is invalid")
    try:
        key.verify(encode_dss_signature(r, s), jwt.signing_input, ec.ECDSA(hashes.SHA384()))
    except InvalidSignature as exc:
        raise VisaError("signature", "signature is invalid") from exc


def _int_claim(claims: dict, name: str, *, required: bool) -> Optional[int]:
    v = claims.get(name)
    if v is None:
        if required:
            raise VisaError("claims", f"{name} is missing")
        return None
    if isinstance(v, bool) or not isinstance(v, int):
        raise VisaError("claims", f"{name} is not an integer")
    return v


def _check_times(claims: dict, now: int, max_lifetime: int) -> tuple[int, int]:
    iat = _int_claim(claims, "iat", required=True)
    exp = _int_claim(claims, "exp", required=True)
    nbf = _int_claim(claims, "nbf", required=False)
    assert iat is not None and exp is not None
    if exp <= iat or exp - iat > max_lifetime:
        raise VisaError("lifetime", "token lifetime is out of range")
    if iat > now + CLOCK_SKEW_S or (nbf is not None and nbf > now + CLOCK_SKEW_S):
        raise VisaError("time", "token is not valid yet")
    if exp <= now - CLOCK_SKEW_S:
        raise VisaError("time", "token has expired")
    return iat, exp


def _str_claim(claims: dict, name: str) -> str:
    v = claims.get(name)
    if not isinstance(v, str) or not v or len(v) > 256:
        raise VisaError("claims", f"{name} is missing")
    return v


@dataclass(frozen=True)
class OrgToken:
    sub: str
    organization_id: str
    client_id: str
    scopes: frozenset[str]
    jti: str
    iat: int
    exp: int


@dataclass(frozen=True)
class IdToken:
    sub: str
    auth_time: int
    jti: Optional[str]
    iat: int
    exp: int


class VisaVerifier:
    """Verify Visa tokens for the broker resource. One instance serves every tenant."""

    def __init__(self, *, issuer: str, audience: str, jwks: JwksFile,
                 clock: Callable[[], float] = time.time):
        if not issuer.startswith("https://") or issuer.endswith("/"):
            raise VisaError("config", "the Visa issuer must be an https URL without a trailing /")
        if not audience.startswith("https://") or audience.endswith("/"):
            raise VisaError("config", "the broker origin must be an https URL without a trailing /")
        self.issuer = issuer
        self.audience = audience
        self.jwks = jwks
        self._clock = clock

    def _now(self) -> int:
        return int(self._clock())

    def _decode(self, token: Any, typ_allowed: tuple) -> _Jwt:
        jwt = _split(token)
        kid = _check_header(jwt, typ_allowed=typ_allowed)
        _verify_signature(jwt, self.jwks.key_for(kid))
        return jwt

    def verify_org_token(self, token: Any, *, client_id: str, organization_id: str) -> OrgToken:
        """An owner's org token for the broker resource and THIS tenant's org (BR-6, AC-9)."""
        jwt = self._decode(token, (ACCESS_TYP,))
        c = jwt.claims
        if c.get("iss") != self.issuer:
            raise VisaError("iss", "issuer is not Visa")
        aud = c.get("aud")
        if not isinstance(aud, str):
            raise VisaError("aud", "audience must be a single string")
        if aud.startswith("urn:logto:"):
            raise VisaError("aud_generic_org_token", "generic Visa organization token refused (F-2)")
        if aud != self.audience:
            raise VisaError("aud", "token is not for the broker")
        org = c.get("organization_id")
        if org is None:
            raise VisaError("org_missing", "token has no organization_id (F-3)")
        if not isinstance(org, str) or not hmac.compare_digest(org.encode(), organization_id.encode()):
            raise VisaError("org", "token is for another organization")
        if c.get("client_id") != client_id:
            raise VisaError("client_id", "token was issued to another client")
        iat, exp = _check_times(c, self._now(), ACCESS_MAX_LIFETIME_S)
        sub, jti = _str_claim(c, "sub"), _str_claim(c, "jti")
        scope = c.get("scope")
        scopes = frozenset(scope.split()) if isinstance(scope, str) else frozenset()
        if not OWNER_SCOPES <= scopes:
            # Staff and viewers get no hqc:* scope from the owner-only resource (R3, SR-C6).
            raise VisaError("not_owner", "not an owner of this business")
        return OrgToken(sub, org, client_id, scopes, jti, iat, exp)

    def org_of(self, token: Any) -> str:
        """The `organization_id` an (unverified) org token names, to pick the tenant whose org the
        full verification then pins. Never trusted on its own."""
        org = _split(token).claims.get("organization_id")
        if not isinstance(org, str) or not org:
            raise VisaError("org_missing", "token has no organization_id (F-3)")
        return org

    def verify_id_token(self, token: Any, *, client_id: str, expected_sub: str,
                        expected_nonce: str, max_auth_age_s: int) -> IdToken:
        jwt = self._decode(token, ID_TYP_ALLOWED)
        c = jwt.claims
        if c.get("iss") != self.issuer:
            raise VisaError("iss", "issuer is not Visa")
        if c.get("aud") != client_id:
            raise VisaError("aud", "ID token was issued to another client")
        azp = c.get("azp")
        if azp is not None and azp != client_id:
            raise VisaError("aud", "ID token was issued to another client")
        now = self._now()
        iat, exp = _check_times(c, now, ID_MAX_LIFETIME_S)
        sub = _str_claim(c, "sub")
        if not hmac.compare_digest(sub.encode(), expected_sub.encode()):
            raise VisaError("sub_mismatch", "ID token and org token are for different users")
        nonce = c.get("nonce")
        if (not isinstance(nonce, str) or not expected_nonce
                or not hmac.compare_digest(nonce.encode(), expected_nonce.encode())):
            raise VisaError("nonce", "ID token nonce does not match")
        auth_time = _int_claim(c, "auth_time", required=True)
        assert auth_time is not None
        if auth_time > now + CLOCK_SKEW_S:
            raise VisaError("auth_time", "auth_time is in the future")
        if now - auth_time > max_auth_age_s:
            raise VisaError("auth_stale", "sign-in is not fresh; sign in to Visa again")
        jti = c.get("jti") if isinstance(c.get("jti"), str) else None
        return IdToken(sub, auth_time, jti, iat, exp)


def ath(token: str) -> str:
    """`b64url(SHA-256(token))`: binds a Visa token to the device-signed enrolment JWS."""
    return b64url_encode(hashlib.sha256(token.encode("ascii")).digest())


def enrol_nonce(challenge: bytes, jkt: str) -> str:
    """The ID-token nonce for broker enrolment: `b64url(SHA-256("hqc-enrol-v1" || c || jkt))`.
    Binds the Visa sign-in to one broker challenge and one new approval key (SR-38 pattern)."""
    if len(challenge) < 32:
        raise ValueError("challenge must be at least 32 bytes")
    return b64url_encode(hashlib.sha256(b"hqc-enrol-v1" + challenge + jkt.encode("ascii")).digest())
