"""Fake Muchiround Visa (Logto) issuer for the broker tests. No network.

It signs real ES384 tokens with a throwaway P-384 key (published through a JWKS file the broker
reads exactly like production), and plays Logto's parts of the two flows:

* phone enrolment: `org_token()` / `id_token()` mint what the HQ Native app would hold;
* the tab: `authorize()` answers the broker's /auth redirect like Logto would (silent `prompt=none`
  -> `login_required` without a browser session; `prompt=login` -> whoever `sign_in_as` names), and
  `exchange_code()` / `org_token_grant()` implement the VisaOidc protocol, including Logto's refusal
  of an organization token for an org the user is not a member of.

Roles follow G5's plan: the owner org role carries `hqc:connect hqc:approve` on the broker
resource; staff and viewer carry no `hqc:*` scope.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import secrets
import time
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import parse_qs, urlencode, urlsplit

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

from hq_broker.oidc import CodeTokens, OidcError

ISSUER = "https://visa.test/oidc"
NATIVE_CLIENT = "hqnativeapp01"
WEB_CLIENT = "hqcbrokerweb01"
OWNER_SCOPE = "hqc:connect hqc:approve"


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def sign_es384(key: ec.EllipticCurvePrivateKey, header: dict, claims: dict) -> str:
    h = b64u(json.dumps(header, separators=(",", ":")).encode())
    c = b64u(json.dumps(claims, separators=(",", ":")).encode())
    der = key.sign(f"{h}.{c}".encode(), ec.ECDSA(hashes.SHA384()))
    r, s = decode_dss_signature(der)
    return f"{h}.{c}.{b64u(r.to_bytes(48, 'big') + s.to_bytes(48, 'big'))}"


@dataclass
class FakeVisa:
    audience: str  # the broker origin = the broker's API resource indicator
    clock: Callable[[], float] = time.time
    key: ec.EllipticCurvePrivateKey = field(default_factory=lambda: ec.generate_private_key(ec.SECP384R1()))
    kid: str = "fakekid1"
    members: dict[str, dict[str, str]] = field(default_factory=dict)  # sub -> {org: role}
    browser_sub: str | None = None  # the Visa session Chrome holds (silent check)
    sign_in_as: str | None = None  # who signs in when Visa shows its login page
    _codes: dict[str, dict] = field(default_factory=dict)
    _refresh: dict[str, str] = field(default_factory=dict)
    authorize_log: list[dict] = field(default_factory=list)

    # -- keys -------------------------------------------------------------------------------

    def jwks(self) -> bytes:
        nums = self.key.public_key().public_numbers()
        jwk = {"kty": "EC", "crv": "P-384", "kid": self.kid, "alg": "ES384", "use": "sig",
               "x": b64u(nums.x.to_bytes(48, "big")), "y": b64u(nums.y.to_bytes(48, "big"))}
        return json.dumps({"keys": [jwk]}).encode()

    def write_jwks(self, path) -> str:
        with open(path, "wb") as fh:
            fh.write(self.jwks())
        os.chmod(path, 0o644)
        return str(path)

    def add_member(self, sub: str, org: str, role: str) -> None:
        self.members.setdefault(sub, {})[org] = role

    # -- tokens -----------------------------------------------------------------------------

    def org_token(self, sub: str, org: str | None, *, client_id: str = NATIVE_CLIENT,
                  scope: str | None = None, aud: str | None = None, ttl: int = 300,
                  **extra: Any) -> str:
        now = int(self.clock())
        if scope is None:
            scope = OWNER_SCOPE if self.members.get(sub, {}).get(org or "") == "owner" else ""
        claims = {"iss": ISSUER, "aud": aud or self.audience, "sub": sub, "client_id": client_id,
                  "scope": scope, "iat": now, "exp": now + ttl, "jti": secrets.token_urlsafe(16)}
        if org is not None:
            claims["organization_id"] = org
        claims.update(extra)
        return sign_es384(self.key, {"alg": "ES384", "typ": "at+jwt", "kid": self.kid}, claims)

    def id_token(self, sub: str, nonce: str, *, client_id: str = NATIVE_CLIENT,
                 auth_time: int | None = None, **extra: Any) -> str:
        now = int(self.clock())
        claims = {"iss": ISSUER, "aud": client_id, "sub": sub, "nonce": nonce, "iat": now,
                  "exp": now + 3600, "auth_time": now if auth_time is None else auth_time,
                  "jti": secrets.token_urlsafe(16)}
        claims.update(extra)
        return sign_es384(self.key, {"alg": "ES384", "kid": self.kid}, claims)

    # -- the tab (authorization endpoint, as a browser would see it) -------------------------

    def authorize(self, url: str) -> str:
        """Answer GET <issuer>/auth?...: returns the redirect Location back to the broker."""
        q = {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
        self.authorize_log.append(q)
        assert q["client_id"] == WEB_CLIENT and q["response_type"] == "code"
        assert q["code_challenge_method"] == "S256"
        back = q["redirect_uri"]
        if q.get("prompt") == "none":
            sub = self.browser_sub
            if sub is None:
                return f"{back}?" + urlencode({"error": "login_required", "state": q["state"]})
        else:
            sub = self.sign_in_as
            if sub is None:
                return f"{back}?" + urlencode({"error": "access_denied", "state": q["state"]})
            self.browser_sub = sub
        code = secrets.token_urlsafe(24)
        self._codes[code] = {"sub": sub, "nonce": q["nonce"], "challenge": q["code_challenge"],
                             "redirect_uri": back, "auth_time": int(self.clock())}
        return f"{back}?" + urlencode({"code": code, "state": q["state"]})

    # -- VisaOidc protocol (the broker's server-side token calls) ----------------------------

    def exchange_code(self, *, code: str, code_verifier: str, redirect_uri: str) -> CodeTokens:
        c = self._codes.pop(code, None)
        if c is None or c["redirect_uri"] != redirect_uri:
            raise OidcError("invalid_grant")
        expect = b64u(hashlib.sha256(code_verifier.encode()).digest())
        if expect != c["challenge"]:
            raise OidcError("invalid_grant")
        rt = secrets.token_urlsafe(24)
        self._refresh[rt] = c["sub"]
        return CodeTokens(self.id_token(c["sub"], c["nonce"], client_id=WEB_CLIENT,
                                        auth_time=c["auth_time"]), rt)

    def org_token_grant(self, *, refresh_token: str, organization_id: str, resource: str) -> str:
        sub = self._refresh.get(refresh_token)
        if sub is None:
            raise OidcError("invalid_grant")
        if organization_id not in self.members.get(sub, {}):
            raise OidcError("invalid_grant")  # Logto: not a member of that organization
        if resource != self.audience:
            raise OidcError("invalid_target")
        return self.org_token(sub, organization_id, client_id=WEB_CLIENT)


class FakeOidc:
    """Adapter: FakeVisa as the broker's VisaOidc."""

    def __init__(self, visa: FakeVisa) -> None:
        self.visa = visa

    def exchange_code(self, *, code: str, code_verifier: str, redirect_uri: str) -> CodeTokens:
        return self.visa.exchange_code(code=code, code_verifier=code_verifier,
                                       redirect_uri=redirect_uri)

    def org_token(self, *, refresh_token: str, organization_id: str, resource: str) -> str:
        return self.visa.org_token_grant(refresh_token=refresh_token,
                                         organization_id=organization_id, resource=resource)
