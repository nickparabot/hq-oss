"""OAuth 2.0 access tokens for a Google service account (JWT bearer grant, RFC 7523).

Scope is only `firebase.messaging` (contract §9). Tokens are cached until 5 minutes before expiry.
"""

from __future__ import annotations

import base64
import json
import threading
import time
from typing import Callable
from urllib.parse import urlencode

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding

from .credentials import ServiceAccount
from .http import HttpFn, TransportError, http_request

FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer"
REFRESH_MARGIN = 300


class TokenError(Exception):
    """No access token could be obtained (contract: 503 provider_unavailable)."""


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def make_assertion(account: ServiceAccount, now: int) -> str:
    header = {"alg": "RS256", "typ": "JWT", "kid": account.private_key_id}
    claims = {
        "iss": account.client_email,
        "scope": FCM_SCOPE,
        "aud": account.token_uri,
        "iat": now,
        "exp": now + 3600,
    }
    signing_input = (
        _b64(json.dumps(header, separators=(",", ":")).encode())
        + "."
        + _b64(json.dumps(claims, separators=(",", ":")).encode())
    )
    sig = account.private_key.sign(signing_input.encode(), padding.PKCS1v15(), hashes.SHA256())
    return signing_input + "." + _b64(sig)


class TokenSource:
    def __init__(
        self,
        account: ServiceAccount,
        http: HttpFn = http_request,
        clock: Callable[[], float] = time.time,
        timeout: float = 10.0,
    ) -> None:
        self._account = account
        self._http = http
        self._clock = clock
        self._timeout = timeout
        self._lock = threading.Lock()
        self._token: str | None = None
        self._expires = 0.0

    def get(self) -> str:
        with self._lock:
            now = self._clock()
            if self._token and now < self._expires - REFRESH_MARGIN:
                return self._token
            self._token, self._expires = self._fetch(int(now))
            return self._token

    def invalidate(self, token: str) -> None:
        with self._lock:
            if self._token == token:
                self._token = None

    def _fetch(self, now: int) -> tuple[str, float]:
        body = urlencode(
            {"grant_type": GRANT_TYPE, "assertion": make_assertion(self._account, now)}
        ).encode()
        try:
            resp = self._http(
                "POST",
                self._account.token_uri,
                body,
                {"Content-Type": "application/x-www-form-urlencoded"},
                self._timeout,
            )
        except TransportError:
            raise TokenError("token endpoint unreachable") from None
        doc = resp.json()
        if resp.status != 200 or not isinstance(doc, dict):
            raise TokenError(f"token endpoint returned {resp.status}")
        token = doc.get("access_token")
        expires_in = doc.get("expires_in", 3600)
        if not isinstance(token, str) or not token or not isinstance(expires_in, (int, float)):
            raise TokenError("token endpoint returned no access_token")
        return token, now + float(expires_in)
