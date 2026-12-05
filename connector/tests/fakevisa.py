"""A local fake Muchiround Visa issuer for C-V2 tests (no network; the tenant can't reach Visa).

Mints Logto 1.45-shaped tokens with its own P-384 key, at the CURRENT time by default (the C-V1
unit tests in test_visa.py pin a fixed clock instead), and writes the JWKS file the connector reads.
"""
from __future__ import annotations

import base64
import json
import os
import time
from pathlib import Path
from typing import Optional

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

ISSUER = "https://visa.fake.test/oidc"
CLIENT = "hqnativeclient0000001"
OTHER_CLIENT = "duranativeclient00001"
ORG = "orgayandassalon000001"
OTHER_ORG = "orgothertenant0000001"
OWNER_SUB = "user0ayanda000000001"
VIEWER_SUB = "user0kuda00000000001"
SUPPORT_SUB = "user0support000000001"
STAFF_SUB = "user0tendai000000001"
ROLE_SCOPES = {"owner": "hq:approve hq:chat hq:read", "staff": "hq:chat hq:read", "viewer": "hq:read"}
DROP = object()


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _b64json(obj) -> str:
    return _b64(json.dumps(obj, separators=(",", ":")).encode())


class FakeVisa:
    def __init__(self, *, origin: str, kid: str = "fake-kid-0001", clock=time.time):
        self.origin = origin
        self.kid = kid
        self.key = ec.generate_private_key(ec.SECP384R1())
        self.clock = clock

    def jwk(self) -> dict:
        n = self.key.public_key().public_numbers()
        return {"kty": "EC", "use": "sig", "alg": "ES384", "crv": "P-384", "kid": self.kid,
                "x": _b64(n.x.to_bytes(48, "big")), "y": _b64(n.y.to_bytes(48, "big"))}

    def write_jwks(self, path: Path) -> Path:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"keys": [self.jwk()]}))
        os.chmod(path, 0o644)
        return path

    def config_block(self, jwks_path: Path) -> str:
        return (f"  visa:\n    enabled: true\n    issuer: {ISSUER}\n    client_id: {CLIENT}\n"
                f"    organization_id: {ORG}\n    jwks_path: {jwks_path}\n")

    def _sign(self, header: dict, claims: dict) -> str:
        si = f"{_b64json(header)}.{_b64json(claims)}"
        r, s = decode_dss_signature(self.key.sign(si.encode(), ec.ECDSA(hashes.SHA384())))
        return f"{si}.{_b64(r.to_bytes(48, 'big') + s.to_bytes(48, 'big'))}"

    def tenant_token(self, role: str = "owner", *, sub: str = OWNER_SUB, **overrides) -> str:
        now = int(self.clock())
        claims = {"jti": f"at-{os.urandom(8).hex()}", "sub": sub, "iat": now - 2, "exp": now + 298,
                  "scope": ROLE_SCOPES[role], "client_id": CLIENT, "iss": ISSUER, "aud": self.origin,
                  "organization_id": ORG}
        claims.update(overrides)
        claims = {k: v for k, v in claims.items() if v is not DROP}
        return self._sign({"alg": "ES384", "typ": "at+jwt", "kid": self.kid}, claims)

    def id_token(self, *, nonce: str, sub: str = OWNER_SUB, email: Optional[str] = "ayanda@example.test",
                 name: Optional[str] = "Ayanda", auth_age_s: int = 20, **overrides) -> str:
        now = int(self.clock())
        claims = {"jti": f"id-{os.urandom(8).hex()}", "sub": sub, "iat": now - 2, "exp": now + 3598,
                  "iss": ISSUER, "aud": CLIENT, "nonce": nonce, "auth_time": now - auth_age_s,
                  "email": email, "email_verified": True, "name": name}
        claims.update(overrides)
        claims = {k: v for k, v in claims.items() if v is not DROP and v is not None}
        return self._sign({"alg": "ES384", "kid": self.kid}, claims)
