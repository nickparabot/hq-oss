"""Phone and browser stand-ins for the connect-flow tests (E3), plus the two-tenant world they run
in: a real broker (uvicorn on loopback) wired to the fake Composio and the fake Visa issuer."""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import time
from dataclasses import dataclass, field
from http.cookies import SimpleCookie
from typing import Any
from urllib.parse import urlencode, urlsplit

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

from hq_broker.connect import ConnectService
from hq_broker.connect_store import ConnectStore
from hq_broker.devicejws import ENROL_TYP, REQ_TYP, body_hash, header_b64
from hq_broker.visa import JwksFile, VisaVerifier, ath, enrol_nonce

from .fakes import FakeComposio
from .fakevisa import ISSUER, NATIVE_CLIENT, WEB_CLIENT, FakeOidc, FakeVisa

ORIGIN = "https://connect.test"
APP_DONE = "https://hq.test/app/connect/done"


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def es256(key: ec.EllipticCurvePrivateKey, typ: str, payload: dict) -> str:
    body = b64u(json.dumps(payload, separators=(",", ":")).encode())
    head = header_b64(typ)
    der = key.sign(f"{head}.{body}".encode(), ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(der)
    return f"{head}.{body}.{b64u(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"


class Phone:
    """An HQ phone: an approval key (P-256) that enrols with the broker, then signs requests."""

    def __init__(self, client, origin: str = ORIGIN) -> None:
        self.client = client
        self.origin = origin
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.dk: str | None = None

    def jwk(self) -> dict:
        n = self.key.public_key().public_numbers()
        return {"kty": "EC", "crv": "P-256", "x": b64u(n.x.to_bytes(32, "big")),
                "y": b64u(n.y.to_bytes(32, "big"))}

    @property
    def jkt(self) -> str:
        canonical = json.dumps({"crv": "P-256", "kty": "EC", "x": self.jwk()["x"],
                                "y": self.jwk()["y"]}, separators=(",", ":"), sort_keys=True)
        return b64u(hashlib.sha256(canonical.encode()).digest())

    def challenge(self) -> str:
        s, body, _, _ = self.client.call("POST", "/v1/challenge")
        assert s == 201, (s, body)
        return body["challenge"]

    def enrol_tokens(self, visa: FakeVisa, sub: str, org: str | None, chal: str, **kw):
        nonce = enrol_nonce(base64.urlsafe_b64decode(chal + "="), self.jkt)
        return (kw.pop("visa_token", None) or visa.org_token(sub, org),
                kw.pop("id_token", None) or visa.id_token(sub, nonce))

    def enrol(self, visa: FakeVisa, sub: str, org: str | None, *, chal: str | None = None,
              visa_token: str | None = None, id_token: str | None = None,
              jws_overrides: dict | None = None, body: dict | None = None):
        chal = chal or self.challenge()
        vt, it = self.enrol_tokens(visa, sub, org, chal, visa_token=visa_token, id_token=id_token)
        now = int(time.time())
        payload = {"jwk": self.jwk(), "aud": self.origin, "iat": now, "exp": now + 60,
                   "jti": secrets.token_urlsafe(16), "chal": chal, "ath": ath(vt)}
        payload.update(jws_overrides or {})
        token = es256(self.key, ENROL_TYP, payload)
        res = self.client.call("POST", "/v1/devices/enrol",
                               body=body if body is not None else {"visa_token": vt, "id_token": it},
                               headers={"Authorization": f"HQC-Enrol {token}"})
        if res[0] == 201:
            self.dk = res[1]["device_key_id"]
        return res

    def sign(self, method: str, path: str, raw: bytes, *, chal: str | None = None,
             overrides: dict | None = None) -> str:
        now = int(time.time())
        payload = {"dk": self.dk, "aud": self.origin, "htm": method, "htu": path, "iat": now,
                   "exp": now + 60, "chal": chal or self.challenge(), "bh": body_hash(raw)}
        payload.update(overrides or {})
        return es256(self.key, REQ_TYP, payload)

    def call(self, method: str, path: str, body: Any = None, *, chal: str | None = None,
             overrides: dict | None = None, bearer: str | None = None):
        raw = json.dumps(body).encode() if body is not None else b""
        headers = {"Authorization": f"HQC-Device {self.sign(method, path, raw, chal=chal, overrides=overrides)}"}
        if raw:
            headers["Content-Type"] = "application/json"
        if bearer:
            headers["Authorization"] = f"Bearer {bearer}"
        return self.client.call(method, path, raw=raw or None, headers=headers)


@dataclass
class Browser:
    """A Custom Tab: a cookie jar for the broker origin, and a redirect follower that plays Visa's
    /auth (FakeVisa.authorize) and Composio's hosted link + Google consent (FakeComposio.consent)."""

    client: Any
    visa: FakeVisa
    composio: FakeComposio
    cookies: dict[str, str] = field(default_factory=dict)
    trail: list[str] = field(default_factory=list)
    send_cookies: bool = True

    def get(self, url: str):
        assert url.startswith(ORIGIN), url
        path = url[len(ORIGIN):]
        headers = {}
        if self.cookies and self.send_cookies:
            headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
        status, body, h, raw = self.client.call("GET", path, headers=headers)
        for line in h.get("_set_cookie", []):
            c = SimpleCookie()
            c.load(line)
            for name, morsel in c.items():
                if morsel["max-age"] == "0":
                    self.cookies.pop(name, None)
                else:
                    self.cookies[name] = morsel.value
        return status, h, raw

    def go(self, url: str, *, stop_at_composio: bool = False, max_hops: int = 12):
        """Follow redirects. Returns (status, final_url, raw body)."""
        for _ in range(max_hops):
            self.trail.append(url)
            if url.startswith(ISSUER + "/auth"):
                url = self.visa.authorize(url)
                continue
            if url.startswith("https://connect.composio.dev/link/lk_"):
                if stop_at_composio:
                    return 302, url, b""
                ca = url.split("/lk_", 1)[1]
                url = f"{ORIGIN}/v/oauth?" + urlencode({"session_uri": self.composio.consent(ca)})
                continue
            if url.startswith(APP_DONE):
                return 302, url, b""
            status, h, raw = self.get(url)
            if status in (301, 302, 303, 307):
                url = h["location"]
                continue
            return status, url, raw
        raise AssertionError("too many redirects")


@dataclass
class ConnectWorld:
    client: Any
    store: Any
    cs: ConnectStore
    svc: ConnectService
    composio: FakeComposio
    visa: FakeVisa
    tenants: dict[str, Any]  # slug -> TenantWorld (conftest)

    def browser(self) -> Browser:
        return Browser(self.client, self.visa, self.composio)

    def owner_phone(self, slug: str = "salon-a") -> Phone:
        p = Phone(self.client)
        s, body, _, _ = p.enrol(self.visa, f"owner-{slug}", self.org(slug))
        assert s == 201, (s, body)
        return p

    def org(self, slug: str) -> str:
        return self.store.tenant(slug).visa_org_id


def build_service(store, composio: FakeComposio, visa: FakeVisa, jwks_path: str,
                  app_done: str = APP_DONE) -> ConnectService:
    from hq_broker.config import ConnectSettings

    settings = ConnectSettings(public_origin=ORIGIN, visa_issuer=ISSUER,
                               native_client_id=NATIVE_CLIENT, web_client_id=WEB_CLIENT,
                               jwks_path=jwks_path, app_done_url=app_done)
    verifier = VisaVerifier(issuer=ISSUER, audience=ORIGIN, jwks=JwksFile(jwks_path))
    return ConnectService(store, composio, settings, verifier=verifier, oidc=FakeOidc(visa))
