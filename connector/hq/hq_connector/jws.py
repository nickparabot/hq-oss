"""Minimal compact-JWS (ES256 only) parsing and verification.

Deliberately not a general JWT library: the header must equal one fixed byte string, the
algorithm is pinned to ES256 whatever the header says, and the signature must be the 64-byte
raw ``r || s`` form. Anything else is rejected before any key is touched.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
from dataclasses import dataclass
from typing import Any, Optional

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from .constants import PAYLOAD_SEGMENT_MAX, PAYLOAD_SEGMENT_MIN, SIGNATURE_SEGMENT_LEN

_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]*$")
_COORD_LEN = 32  # P-256


class JwsError(ValueError):
    """The token is not a well-formed hq JWS. The message never contains token material."""


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(segment: str) -> bytes:
    """Strict base64url (no padding, URL alphabet only)."""
    if not isinstance(segment, str) or not _B64URL_RE.match(segment) or len(segment) % 4 == 1:
        raise JwsError("bad base64url")
    try:
        return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))
    except (binascii.Error, ValueError) as exc:
        raise JwsError("bad base64url") from exc


@dataclass(frozen=True)
class ParsedJws:
    signing_input: bytes
    payload: dict[str, Any]
    signature: bytes  # raw r||s


def parse_compact(token: str, *, header_b64: str, payload_max: int = PAYLOAD_SEGMENT_MAX) -> ParsedJws:
    """Split and decode ``token``; the header segment must equal ``header_b64`` exactly."""
    if not isinstance(token, str) or token.count(".") != 2:
        raise JwsError("not a compact JWS")
    head, body, sig = token.split(".")
    if head != header_b64:
        raise JwsError("unexpected protected header")
    if not (PAYLOAD_SEGMENT_MIN <= len(body) <= payload_max):
        raise JwsError("payload segment length out of range")
    if len(sig) != SIGNATURE_SEGMENT_LEN:
        raise JwsError("signature segment length")
    raw_sig = b64url_decode(sig)
    if len(raw_sig) != 2 * _COORD_LEN:
        raise JwsError("signature length")
    try:
        payload = json.loads(b64url_decode(body))
    except (JwsError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise JwsError("payload is not JSON") from exc
    if not isinstance(payload, dict):
        raise JwsError("payload is not an object")
    return ParsedJws(signing_input=f"{head}.{body}".encode("ascii"), payload=payload, signature=raw_sig)


def verify_es256(public_key: ec.EllipticCurvePublicKey, parsed: ParsedJws) -> bool:
    """ES256 verification of ``parsed`` (algorithm pinned here, never read from the header)."""
    if not isinstance(public_key.curve, ec.SECP256R1):
        return False
    r = int.from_bytes(parsed.signature[:_COORD_LEN], "big")
    s = int.from_bytes(parsed.signature[_COORD_LEN:], "big")
    if r == 0 or s == 0:
        return False
    try:
        public_key.verify(encode_dss_signature(r, s), parsed.signing_input, ec.ECDSA(hashes.SHA256()))
    except InvalidSignature:
        return False
    return True


# ---- P-256 public JWKs --------------------------------------------------------------------

@dataclass(frozen=True)
class DeviceKey:
    x: str  # base64url, 32 bytes
    y: str

    @property
    def public_key(self) -> ec.EllipticCurvePublicKey:
        return public_key_from_xy(self.x, self.y)

    @property
    def sec1(self) -> bytes:
        """Uncompressed SEC1 point, 65 bytes (0x04 || X || Y). Used in the pairing MAC."""
        return b"\x04" + b64url_decode(self.x) + b64url_decode(self.y)

    @property
    def thumbprint(self) -> str:
        """RFC 7638 JWK thumbprint (SHA-256, base64url)."""
        canonical = json.dumps(
            {"crv": "P-256", "kty": "EC", "x": self.x, "y": self.y}, separators=(",", ":"), sort_keys=True)
        return b64url_encode(hashlib.sha256(canonical.encode()).digest())

    def jwk(self) -> dict[str, str]:
        return {"kty": "EC", "crv": "P-256", "x": self.x, "y": self.y}


def public_key_from_xy(x: str, y: str) -> ec.EllipticCurvePublicKey:
    xb, yb = b64url_decode(x), b64url_decode(y)
    if len(xb) != _COORD_LEN or len(yb) != _COORD_LEN:
        raise JwsError("bad P-256 coordinate length")
    try:
        # from_encoded_point validates that the point is on the curve.
        return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b"\x04" + xb + yb)
    except ValueError as exc:
        raise JwsError("point not on P-256") from exc


def device_key_from_jwk(jwk: Any) -> DeviceKey:
    """Accept only a public P-256 EC JWK. A JWK carrying ``d`` (private key) is refused."""
    if not isinstance(jwk, dict):
        raise JwsError("jwk is not an object")
    if jwk.get("kty") != "EC" or jwk.get("crv") != "P-256":
        raise JwsError("jwk must be EC P-256")
    if "d" in jwk:
        raise JwsError("jwk contains private key material")
    x, y = jwk.get("x"), jwk.get("y")
    if not isinstance(x, str) or not isinstance(y, str):
        raise JwsError("jwk missing x/y")
    public_key_from_xy(x, y)  # validates
    return DeviceKey(x=x, y=y)


def device_key_from_public_key(key: ec.EllipticCurvePublicKey) -> DeviceKey:
    point = key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    return DeviceKey(x=b64url_encode(point[1:33]), y=b64url_encode(point[33:65]))


def short_fingerprint(thumbprint: Optional[str]) -> str:
    """Human-comparable key fingerprint for confirmation prompts and listings."""
    if not thumbprint:
        return "-"
    t = thumbprint[:16]
    return ":".join(t[i:i + 4] for i in range(0, len(t), 4))
