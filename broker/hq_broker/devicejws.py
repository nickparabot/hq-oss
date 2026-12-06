"""Device-key JWS for the phone -> broker routes (spike §3.4; spec BR-6, AC-9; SR-C13 option a).

Deliberately not a general JWT library (same stance as the connector's jws.py): the protected
header must equal one fixed byte string per kind, the algorithm is pinned to ES256 whatever the
header says, the signature is the 64-byte raw `r || s`, and unknown claims are refused.

Two kinds:

* `hqc-enrol+jwt`, self-signed by the NEW approval key it carries in `jwk` (proof of possession):
  `{jwk, aud, iat, exp, jti, chal, ath}`. `chal` is a broker challenge (single use), `ath` binds the
  Visa org token sent in the body (`b64url(SHA-256(token))`), so a stolen Visa token is useless
  without the device key, and the ID token's nonce binds the challenge and this key's thumbprint.
* `hqc-req+jwt`, signed by an ENROLLED key: `{dk, aud, htm, htu, iat, exp, chal, bh}`. `dk` names
  the device key, `chal` is a broker challenge (single use: no replay), `htm`/`htu` bind the method
  and path, `bh` binds the body (`b64url(SHA-256(raw body))`), so nothing in the request can be
  swapped after signing.

Both: `aud` = the broker origin, `exp - iat <= 60 s`, 30 s skew.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

ENROL_TYP = "hqc-enrol+jwt"
REQ_TYP = "hqc-req+jwt"
MAX_LIFETIME_S = 60
CLOCK_SKEW_S = 30
MAX_TOKEN_CHARS = 4096
_COORD = 32
_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]*$")
CHALLENGE_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")  # 32 bytes, base64url
JTI_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")

ENROL_CLAIMS = frozenset({"jwk", "aud", "iat", "exp", "jti", "chal", "ath"})
REQ_CLAIMS = frozenset({"dk", "aud", "htm", "htu", "iat", "exp", "chal", "bh"})


class JwsError(ValueError):
    """The token was refused. Messages never contain token material."""


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(segment: Any) -> bytes:
    if not isinstance(segment, str) or not _B64URL_RE.match(segment) or len(segment) % 4 == 1:
        raise JwsError("bad base64url")
    try:
        return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))
    except (binascii.Error, ValueError) as exc:
        raise JwsError("bad base64url") from exc


def header_b64(typ: str) -> str:
    return b64url_encode(json.dumps({"alg": "ES256", "typ": typ}, separators=(",", ":")).encode())


def body_hash(raw: bytes) -> str:
    return b64url_encode(hashlib.sha256(raw).digest())


@dataclass(frozen=True)
class DeviceKey:
    x: str
    y: str

    @property
    def public_key(self) -> ec.EllipticCurvePublicKey:
        xb, yb = b64url_decode(self.x), b64url_decode(self.y)
        if len(xb) != _COORD or len(yb) != _COORD:
            raise JwsError("bad P-256 coordinate length")
        try:
            return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b"\x04" + xb + yb)
        except ValueError as exc:
            raise JwsError("point not on P-256") from exc

    @property
    def thumbprint(self) -> str:
        """RFC 7638 JWK thumbprint (SHA-256, base64url)."""
        canonical = json.dumps({"crv": "P-256", "kty": "EC", "x": self.x, "y": self.y},
                               separators=(",", ":"), sort_keys=True)
        return b64url_encode(hashlib.sha256(canonical.encode()).digest())

    def jwk(self) -> dict[str, str]:
        return {"kty": "EC", "crv": "P-256", "x": self.x, "y": self.y}

    def to_json(self) -> str:
        return json.dumps(self.jwk(), separators=(",", ":"), sort_keys=True)


def device_key_from_jwk(jwk: Any) -> DeviceKey:
    if not isinstance(jwk, dict) or set(jwk) - {"kty", "crv", "x", "y"}:
        raise JwsError("jwk must be a public EC P-256 key with kty, crv, x, y only")
    if jwk.get("kty") != "EC" or jwk.get("crv") != "P-256":
        raise JwsError("jwk must be EC P-256")
    x, y = jwk.get("x"), jwk.get("y")
    if not isinstance(x, str) or not isinstance(y, str):
        raise JwsError("jwk missing x/y")
    key = DeviceKey(x, y)
    key.public_key  # noqa: B018 validates the point
    return key


@dataclass(frozen=True)
class Parsed:
    signing_input: bytes
    payload: dict[str, Any]
    signature: bytes


def parse(token: Any, typ: str) -> Parsed:
    if not isinstance(token, str) or len(token) > MAX_TOKEN_CHARS or token.count(".") != 2:
        raise JwsError("not a compact JWS")
    head, body, sig = token.split(".")
    if head != header_b64(typ):
        raise JwsError("unexpected protected header")
    raw_sig = b64url_decode(sig)
    if len(raw_sig) != 2 * _COORD:
        raise JwsError("signature length")
    try:
        payload = json.loads(b64url_decode(body))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise JwsError("payload is not JSON") from exc
    if not isinstance(payload, dict):
        raise JwsError("payload is not an object")
    return Parsed(f"{head}.{body}".encode("ascii"), payload, raw_sig)


def verify_signature(key: DeviceKey, parsed: Parsed) -> None:
    r = int.from_bytes(parsed.signature[:_COORD], "big")
    s = int.from_bytes(parsed.signature[_COORD:], "big")
    if r == 0 or s == 0:
        raise JwsError("bad signature")
    try:
        key.public_key.verify(encode_dss_signature(r, s), parsed.signing_input,
                              ec.ECDSA(hashes.SHA256()))
    except InvalidSignature as exc:
        raise JwsError("bad signature") from exc


def _check_common(p: dict[str, Any], *, audience: str, now: int, claims: frozenset[str]) -> str:
    if set(p) != claims:
        raise JwsError("unexpected or missing claims")
    if p.get("aud") != audience:
        raise JwsError("aud")
    iat, exp = p.get("iat"), p.get("exp")
    for v in (iat, exp):
        if isinstance(v, bool) or not isinstance(v, int):
            raise JwsError("iat/exp must be integers")
    if exp <= iat or exp - iat > MAX_LIFETIME_S:
        raise JwsError("lifetime")
    if iat > now + CLOCK_SKEW_S or exp <= now - CLOCK_SKEW_S:
        raise JwsError("time")
    chal = p.get("chal")
    if not isinstance(chal, str) or not CHALLENGE_RE.match(chal):
        raise JwsError("chal")
    return chal


@dataclass(frozen=True)
class EnrolClaims:
    key: DeviceKey
    jti: str
    challenge: str
    ath: str
    exp: int


def verify_enrol(token: Any, *, audience: str, now: int) -> EnrolClaims:
    parsed = parse(token, ENROL_TYP)
    p = parsed.payload
    chal = _check_common(p, audience=audience, now=now, claims=ENROL_CLAIMS)
    key = device_key_from_jwk(p.get("jwk"))
    verify_signature(key, parsed)  # self-signed: proof of possession of the new key
    jti, ath = p.get("jti"), p.get("ath")
    if not isinstance(jti, str) or not JTI_RE.match(jti):
        raise JwsError("jti")
    if not isinstance(ath, str) or not CHALLENGE_RE.match(ath):
        raise JwsError("ath")
    return EnrolClaims(key, jti, chal, ath, p["exp"])


@dataclass(frozen=True)
class ReqClaims:
    device_key_id: str
    challenge: str
    method: str
    path: str
    body_hash: str


def peek_request(token: Any) -> tuple[Parsed, str]:
    """Shape checks and the `dk` claim, before the key is looked up."""
    parsed = parse(token, REQ_TYP)
    dk = parsed.payload.get("dk")
    if not isinstance(dk, str) or not re.fullmatch(r"dk_[A-Za-z0-9]{22}", dk):
        raise JwsError("dk")
    return parsed, dk


def verify_request(parsed: Parsed, key: DeviceKey, *, audience: str, now: int, method: str,
                   path: str, raw_body: bytes) -> ReqClaims:
    p = parsed.payload
    chal = _check_common(p, audience=audience, now=now, claims=REQ_CLAIMS)
    verify_signature(key, parsed)
    if p.get("htm") != method or p.get("htu") != path:
        raise JwsError("htm/htu")
    if p.get("bh") != body_hash(raw_body):
        raise JwsError("bh")
    return ReqClaims(p["dk"], chal, method, path, p["bh"])
