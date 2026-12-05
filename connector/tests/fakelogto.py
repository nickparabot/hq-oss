"""A local fake Logto 1.45 authorization server for the A-V2 app end-to-end test (no network).

The phone's ``VisaClient`` (src/visa) only ever talks to the endpoints pinned in its config, so this
server implements the four it calls, each shaped like Logto 1.45:

    GET  /oidc/auth   302 https://<app link host>/app/auth/callback?code=..&state=..&iss=..
    POST /oidc/token  authorization_code (PKCE S256) and refresh_token (organization_id [+ resource])
    GET  /oidc/me     userinfo, including ``organization_data`` for the business picker

Tokens are minted by :class:`fakevisa.FakeVisa` (ES384, P-384) at the current time, so the REAL
connector verifies them against the static JWKS file it reads from disk (C-V1 rules) — the e2e
proves the app's bytes are the bytes C-V1/C-V2 accept.

Test-only control endpoint (not part of Logto): ``POST /__sign_in_as {"sub": ...}`` chooses who the
next authorize request authenticates, i.e. which member is holding the phone.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional
from urllib.parse import parse_qs, urlencode, urlparse

from fakevisa import CLIENT, ISSUER, ORG, ROLE_SCOPES, FakeVisa

GENERIC_ORG_RESOURCE = "urn:logto:resource:organizations"
MFA_MESSAGE = "MFA is required for this organization: set up a second factor first"
NOT_MEMBER_MESSAGE = "User is not a member of the organization"
SIGN_IN_SCOPES = ("openid", "offline_access", "profile", "email",
                  "urn:logto:scope:organizations", "urn:logto:scope:organization_roles")


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


class FakeLogto:
    """Users are declared up front: ``sub -> {role, email, name, mfa}``; ``role`` is an HQ org
    role name (owner/staff/viewer) and is what Logto puts in ``organization_roles`` and in the
    tenant token's scope."""

    def __init__(self, visa: FakeVisa, *, org_name: str = "Ayanda's Mobile Salon",
                 description: Optional[str] = None, users: Optional[dict[str, dict]] = None,
                 other_orgs: tuple[tuple[str, str, str], ...] = (
                     ("orgdoro00000000000001", "Doro", "doro:v2 origin=https://doro.test"),
                 )):
        self.visa = visa
        self.org_id = ORG
        self.org_name = org_name
        self.description = description or f"hq:v1 origin={visa.origin}"
        self.users = users or {}
        self.other_orgs = list(other_orgs)
        self.issuer = ISSUER
        self._codes: dict[str, dict] = {}
        self._refresh: dict[str, str] = {}
        self._access: dict[str, str] = {}
        self._next_sub: Optional[str] = None
        self._lock = threading.Lock()
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        # Observations the test can assert on without reading the app's memory.
        self.requests: list[str] = []

    # ---- lifecycle -------------------------------------------------------------------------
    def start(self) -> str:
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - base signature
                pass

            def do_GET(self) -> None:  # noqa: N802
                fake._dispatch(self, "GET", b"")

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                fake._dispatch(self, "POST", self.rfile.read(length))

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self.base_url

    @property
    def base_url(self) -> str:
        assert self._server is not None, "FakeLogto.start() first"
        return f"http://127.0.0.1:{self._server.server_address[1]}"

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    def sign_in_as(self, sub: str) -> None:
        with self._lock:
            self._next_sub = sub

    # ---- routing ---------------------------------------------------------------------------
    def _dispatch(self, h: BaseHTTPRequestHandler, method: str, body: bytes) -> None:
        url = urlparse(h.path)
        path = url.path
        self.requests.append(f"{method} {path}")
        try:
            if path == "/__sign_in_as" and method == "POST":
                sub = (json.loads(body or b"{}") or {}).get("sub")
                if not isinstance(sub, str):
                    return self._json(h, 400, {"error": "invalid_request"})
                self.sign_in_as(sub)
                return self._json(h, 200, {"ok": True})
            if path == "/oidc/auth" and method == "GET":
                return self._authorize(h, parse_qs(url.query, keep_blank_values=True))
            if path == "/oidc/token" and method == "POST":
                form = parse_qs(body.decode("utf-8"), keep_blank_values=True)
                return self._token(h, form)
            if path == "/oidc/me" and method == "GET":
                return self._me(h)
            if path == "/oidc/token/revocation" and method == "POST":
                self._revoke(parse_qs(body.decode("utf-8"), keep_blank_values=True))
                return self._json(h, 200, {})
        except Exception as exc:  # a fake issuer must never hang the harness
            return self._json(h, 500, {"error": "fake_logto_bug", "error_description": str(exc)[:200]})
        return self._json(h, 404, {"error": "not_found", "error_description": path})

    # ---- responses -------------------------------------------------------------------------
    @staticmethod
    def _json(h: BaseHTTPRequestHandler, status: int, obj: dict) -> None:
        raw = json.dumps(obj, separators=(",", ":")).encode()
        h.send_response(status)
        h.send_header("Content-Type", "application/json")
        h.send_header("Content-Length", str(len(raw)))
        h.end_headers()
        h.wfile.write(raw)

    @staticmethod
    def _redirect(h: BaseHTTPRequestHandler, location: str) -> None:
        h.send_response(302)
        h.send_header("Location", location)
        h.send_header("Content-Length", "0")
        h.end_headers()

    # ---- endpoints -------------------------------------------------------------------------
    @staticmethod
    def _one(q: dict, name: str) -> str:
        values = q.get(name) or [""]
        return values[0]

    def _authorize(self, h: BaseHTTPRequestHandler, q: dict) -> None:
        errors: list[str] = []
        if self._one(q, "client_id") != CLIENT:
            errors.append("client_id")
        if self._one(q, "response_type") != "code":
            errors.append("response_type")
        if self._one(q, "code_challenge_method") != "S256":
            errors.append("code_challenge_method")
        challenge = self._one(q, "code_challenge")
        if not challenge or len(challenge) != 43:
            errors.append("code_challenge")
        nonce, state = self._one(q, "nonce"), self._one(q, "state")
        redirect_uri = self._one(q, "redirect_uri")
        if not nonce or not state or not redirect_uri.startswith("https://"):
            errors.append("nonce/state/redirect_uri")
        if "login" not in self._one(q, "prompt").split():
            errors.append("prompt (HQ always forces a fresh sign-in)")
        if errors:
            return self._json(h, 400, {"error": "invalid_request",
                                       "error_description": "fake issuer refused: " + ",".join(errors)})

        with self._lock:
            sub = self._next_sub
            if sub is None or sub not in self.users:
                return self._json(h, 400, {"error": "invalid_request",
                                           "error_description": "no sign-in selected (POST /__sign_in_as)"})
            code = "code-" + os.urandom(16).hex()
            self._codes[code] = {
                "sub": sub, "nonce": nonce, "redirect_uri": redirect_uri, "challenge": challenge,
                "resources": list(q.get("resource") or []), "scope": self._one(q, "scope"),
            }
        query = urlencode({"code": code, "state": state, "iss": self.issuer})
        return self._redirect(h, f"{redirect_uri}?{query}")

    def _token(self, h: BaseHTTPRequestHandler, form: dict) -> None:
        grant = self._one(form, "grant_type")
        if grant == "authorization_code":
            return self._code_grant(h, form)
        if grant == "refresh_token":
            return self._refresh_grant(h, form)
        return self._json(h, 400, {"error": "unsupported_grant_type",
                                   "error_description": f"grant_type {grant!r}"})

    def _code_grant(self, h: BaseHTTPRequestHandler, form: dict) -> None:
        if self._one(form, "client_id") != CLIENT:
            return self._json(h, 401, {"error": "invalid_client", "error_description": "not the HQ app"})
        code = self._one(form, "code")
        with self._lock:
            rec = self._codes.pop(code, None)
        if not rec:
            return self._json(h, 400, {"error": "invalid_grant",
                                       "error_description": "authorization code is unknown or already used"})
        if self._one(form, "redirect_uri") != rec["redirect_uri"]:
            return self._json(h, 400, {"error": "invalid_grant", "error_description": "redirect_uri mismatch"})
        verifier = self._one(form, "code_verifier")
        if _b64url(hashlib.sha256(verifier.encode("ascii", "ignore")).digest()) != rec["challenge"]:
            return self._json(h, 400, {"error": "invalid_grant",
                                       "error_description": "PKCE verification failed"})
        user = self.users[rec["sub"]]
        id_token = self.visa.id_token(
            nonce=rec["nonce"], sub=rec["sub"], email=user.get("email"), name=user.get("name"),
            organization_roles=[f"{self.org_id}:hq-{user['role']}"], organizations=[self.org_id],
        )
        access = "at-" + os.urandom(18).hex()
        refresh = "rt-" + os.urandom(24).hex()
        with self._lock:
            self._access[access] = rec["sub"]
            self._refresh[refresh] = rec["sub"]
        return self._json(h, 200, {
            "access_token": access, "token_type": "Bearer", "expires_in": 3600,
            "id_token": id_token, "refresh_token": refresh, "scope": " ".join(SIGN_IN_SCOPES),
        })

    def _refresh_grant(self, h: BaseHTTPRequestHandler, form: dict) -> None:
        if self._one(form, "client_id") != CLIENT:
            return self._json(h, 401, {"error": "invalid_client", "error_description": "not the HQ app"})
        refresh = self._one(form, "refresh_token")
        with self._lock:
            sub = self._refresh.get(refresh)
        if sub is None:
            # Logto rotates with reuse detection: a spent or unknown token is dead for good.
            return self._json(h, 400, {"error": "invalid_grant",
                                       "error_description": "refresh token is invalid (rotated or revoked)"})
        user = self.users[sub]
        if not user.get("mfa", True):
            return self._json(h, 403, {"error": "access_denied", "error_description": MFA_MESSAGE})
        org = self._one(form, "organization_id")
        if org and org != self.org_id:
            return self._json(h, 403, {"error": "access_denied", "error_description": NOT_MEMBER_MESSAGE})
        resource = self._one(form, "resource")
        if resource and resource != self.visa.origin:
            return self._json(h, 400, {"error": "invalid_target",
                                       "error_description": "resource is not a registered API resource"})
        role = user["role"]
        token = (self.visa.tenant_token(role, sub=sub) if resource
                 else self.visa.tenant_token(role, sub=sub, aud=GENERIC_ORG_RESOURCE))
        new_refresh = "rt-" + os.urandom(24).hex()
        with self._lock:
            self._refresh.pop(refresh, None)
            self._refresh[new_refresh] = sub
        return self._json(h, 200, {
            "access_token": token, "token_type": "Bearer", "expires_in": 300,
            "refresh_token": new_refresh, "scope": ROLE_SCOPES[role],
        })

    def _me(self, h: BaseHTTPRequestHandler) -> None:
        auth = h.headers.get("Authorization") or ""
        with self._lock:
            sub = self._access.get(auth[7:]) if auth.startswith("Bearer ") else None
        if not sub:
            return self._json(h, 401, {"error": "invalid_token", "error_description": "no or stale access token"})
        user = self.users[sub]
        organization_data = [{"id": self.org_id, "name": self.org_name, "description": self.description}]
        organization_data += [{"id": i, "name": n, "description": d} for i, n, d in self.other_orgs]
        return self._json(h, 200, {
            "sub": sub, "name": user.get("name"), "email": user.get("email"), "email_verified": True,
            "organization_data": organization_data,
        })

    def _revoke(self, form: dict) -> None:
        with self._lock:
            self._refresh.pop(self._one(form, "token"), None)
