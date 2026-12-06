"""Reference client for the hq-connector protocol (what the app does), used by the tests.

Software P-256 keys here; the app uses a non-exportable Keystore/StrongBox key, but the bytes on
the wire are identical.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from typing import Any, Optional

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def b64url_json(obj: Any) -> str:
    return b64url(json.dumps(obj, separators=(",", ":")).encode())


DEVICE_HEADER = {"alg": "ES256", "typ": "hq-device+jwt"}
PAIR_HEADER = {"alg": "ES256", "typ": "hq-pair+jwt"}
VISA_PAIR_HEADER = {"alg": "ES256", "typ": "hq-visa-pair+jwt"}  # D11 C-V2 (pairing.md section 10)
VISA_CHALLENGE_PATH = "/api/plugins/hq/pair/visa/challenge"
VISA_PAIR_PATH = "/api/plugins/hq/pair/visa"


def sha256_b64url(data: bytes) -> str:
    return b64url(hashlib.sha256(data).digest())


def jwk_thumbprint(jwk: dict) -> str:
    """RFC 7638 (EC: crv, kty, x, y in lexical order, no whitespace)."""
    canonical = json.dumps({k: jwk[k] for k in ("crv", "kty", "x", "y")}, separators=(",", ":"), sort_keys=True)
    return sha256_b64url(canonical.encode())


def b64url_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


class DeviceClient:
    def __init__(self, origin: str, key: Optional[ec.EllipticCurvePrivateKey] = None):
        self.origin = origin
        self.key = key or ec.generate_private_key(ec.SECP256R1())
        self.device_id: Optional[str] = None

    # ---- key material -------------------------------------------------------------------
    @property
    def sec1(self) -> bytes:
        return self.key.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)

    @property
    def jwk(self) -> dict:
        p = self.sec1
        return {"kty": "EC", "crv": "P-256", "x": b64url(p[1:33]), "y": b64url(p[33:65])}

    def sign(self, signing_input: bytes, key: Optional[ec.EllipticCurvePrivateKey] = None) -> str:
        der = (key or self.key).sign(signing_input, ec.ECDSA(hashes.SHA256()))
        r, s = decode_dss_signature(der)
        return b64url(r.to_bytes(32, "big") + s.to_bytes(32, "big"))

    def compact(self, header: Any, payload: Any, *, key=None, header_segment: Optional[str] = None) -> str:
        head = header_segment or b64url_json(header)
        body = b64url_json(payload)
        return f"{head}.{body}.{self.sign(f'{head}.{body}'.encode(), key)}"

    # ---- tokens ---------------------------------------------------------------------------
    def device_token(self, *, now: Optional[int] = None, lifetime: int = 60, aud: Optional[str] = None,
                     sub: Optional[str] = None, jti: Optional[str] = None, extra: Optional[dict] = None,
                     header: Optional[dict] = None, key=None) -> str:
        now = int(time.time()) if now is None else now
        payload = {"sub": sub or self.device_id, "aud": aud or self.origin, "iat": now,
                   "exp": now + lifetime, "jti": jti or secrets.token_urlsafe(16)}
        payload.update(extra or {})
        return self.compact(header or DEVICE_HEADER, payload, key=key)

    def pair_mac(self, key_bytes: bytes, name: str, nonce: str, sec1: Optional[bytes] = None) -> str:
        name_b = name.encode()
        msg = (sec1 or self.sec1) + len(name_b).to_bytes(2, "big") + name_b + nonce.encode()
        return b64url(hmac.new(key_bytes, msg, hashlib.sha256).digest())

    def pair_token(self, *, pairing_id: str, secret: Optional[str] = None, short_code: Optional[str] = None,
                   name: str = "Test Phone", now: Optional[int] = None, lifetime: int = 60,
                   aud: Optional[str] = None, mac: Optional[str] = None, jwk: Optional[dict] = None,
                   mac_sec1: Optional[bytes] = None) -> str:
        now = int(time.time()) if now is None else now
        nonce = secrets.token_urlsafe(16)
        if mac is None:
            if secret is not None:
                key_bytes = base64.urlsafe_b64decode(secret + "=" * (-len(secret) % 4))
            else:
                key_bytes = short_code.replace("-", "").upper().encode()  # type: ignore[union-attr]
            mac = self.pair_mac(key_bytes, name, nonce, sec1=mac_sec1)
        payload = {"pairing_id": pairing_id, "jwk": jwk or self.jwk, "name": name, "nonce": nonce,
                   "iat": now, "exp": now + lifetime, "aud": aud or self.origin, "mac": mac}
        return self.compact(PAIR_HEADER, payload)

    # ---- HQ D11 C-V2: pairing with Muchiround Visa (pairing.md section 10) --------------------
    # A Visa phone has TWO keys, as today: the transport key (self.key, signs every token) and the
    # approval key (Class 3 BiometricPrompt per use on the phone). Its public JWK is registered so
    # an owner phone's approval of a new device can be verified by the connector (SR-41).

    @property
    def approval_key(self) -> ec.EllipticCurvePrivateKey:
        if getattr(self, "_approval_key", None) is None:
            self._approval_key = ec.generate_private_key(ec.SECP256R1())
        return self._approval_key

    @property
    def approval_jwk(self) -> dict:
        p = self.approval_key.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
        return {"kty": "EC", "crv": "P-256", "x": b64url(p[1:33]), "y": b64url(p[33:65])}

    @property
    def jkt(self) -> str:
        return jwk_thumbprint(self.jwk)

    def visa_challenge_token(self, *, now: Optional[int] = None, lifetime: int = 60, extra: Optional[dict] = None,
                             aud: Optional[str] = None) -> str:
        """Step 1 bearer: ``hq-visa-pair+jwt`` stage ``challenge``, signed by the NEW transport key."""
        now = int(time.time()) if now is None else now
        payload = {"stage": "challenge", "jwk": self.jwk, "aud": aud or self.origin, "iat": now,
                   "exp": now + lifetime, "jti": secrets.token_urlsafe(16)}
        payload.update(extra or {})
        return self.compact(VISA_PAIR_HEADER, payload)

    def visa_nonce(self, challenge_b64: str) -> str:
        """SR-38: the ``nonce`` for the Visa authorize request, binding the challenge to this key."""
        return sha256_b64url(b"hq-visa-reg-v1" + b64url_decode(challenge_b64) + self.jkt.encode())

    def visa_pair_token(self, *, challenge_b64: str, visa_token: str, name: str = "Ayanda's phone",
                        now: Optional[int] = None, lifetime: int = 60, extra: Optional[dict] = None,
                        approval_jwk: Optional[dict] = None) -> str:
        """Step 3 bearer: stage ``register`` with ``ath`` = b64url(SHA-256(visa_token)) and the
        connector challenge as ``nonce``."""
        now = int(time.time()) if now is None else now
        payload = {"stage": "register", "jwk": self.jwk, "approval_jwk": approval_jwk or self.approval_jwk,
                   "name": name, "nonce": challenge_b64, "ath": sha256_b64url(visa_token.encode("ascii")),
                   "aud": self.origin, "iat": now, "exp": now + lifetime, "jti": secrets.token_urlsafe(16)}
        payload.update(extra or {})
        return self.compact(VISA_PAIR_HEADER, payload)

    def visa_link_token(self, *, challenge_b64: str, visa_token: str, approval_jwk: Optional[dict] = None,
                        name: str = "Kuda S26", now: Optional[int] = None, lifetime: int = 60,
                        extra: Optional[dict] = None) -> str:
        """SR-43 link step bearer: stage ``link``, signed by the device's EXISTING transport key.

        The payload is the register payload minus nothing: a ``name`` claim is still required by the
        parser (the phone re-sends the name it already paired with) and is not used by the link.
        """
        now = int(time.time()) if now is None else now
        payload = {"stage": "link", "jwk": self.jwk, "approval_jwk": approval_jwk or self.approval_jwk,
                   "name": name, "nonce": challenge_b64, "ath": sha256_b64url(visa_token.encode("ascii")),
                   "aud": self.origin, "iat": now, "exp": now + lifetime, "jti": secrets.token_urlsafe(16)}
        payload.update(extra or {})
        return self.compact(VISA_PAIR_HEADER, payload)

    def link_with_visa(self, post, sign_in, approval_jwk: Optional[dict] = None):
        """The whole link flow: challenge with the existing key -> Visa sign-in -> stage ``link``."""
        r = post(VISA_CHALLENGE_PATH, {"Authorization": f"Bearer {self.visa_challenge_token()}"}, None)
        if r.status_code != 201:
            return r
        challenge = r.json()["challenge"]
        tenant_token, id_token = sign_in(self.visa_nonce(challenge))
        return post(VISA_PAIR_PATH, {"Authorization": "Bearer " + self.visa_link_token(
            challenge_b64=challenge, visa_token=tenant_token, approval_jwk=approval_jwk)},
            {"visa_token": tenant_token, "id_token": id_token})

    def pair_with_visa(self, post, sign_in, *, name: str = "Ayanda's phone"):
        """The whole phone flow. ``post(path, headers, json)`` returns a response with
        ``status_code``/``json()``; ``sign_in(nonce) -> (tenant_token, id_token)`` stands in for the
        Auth Tab sign-in + refresh grant (``organization_id`` + ``resource=<origin>``)."""
        r = post(VISA_CHALLENGE_PATH, {"Authorization": f"Bearer {self.visa_challenge_token()}"}, None)
        if r.status_code != 201:
            return r
        challenge = r.json()["challenge"]
        tenant_token, id_token = sign_in(self.visa_nonce(challenge))
        r = post(VISA_PAIR_PATH, {"Authorization": "Bearer " + self.visa_pair_token(
            challenge_b64=challenge, visa_token=tenant_token, name=name)},
            {"visa_token": tenant_token, "id_token": id_token})
        if r.status_code == 201:
            self.device_id = r.json()["device_id"]
        return r

    def owner_approval(self, *, join: dict, device_id: str, decision: str = "approve") -> dict:
        """The owner phone's ``confirm-by-owner`` body: an approval-key signature over the values
        the connector showed in ``GET devices`` (``join``) for that pending device."""
        line = "\n".join(["hq-device-approval:v1", self.origin, self.device_id or "", device_id, join["jkt"],
                          join["visa_sub"], join["role"], join["challenge"], decision])
        digest = hashlib.sha256(line.encode()).digest()
        return {"decision": decision, "challenge": join["challenge"],
                "signature": self.sign(digest, key=self.approval_key)}
