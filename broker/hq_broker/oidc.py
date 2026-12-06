"""The broker's Visa web client for the owner check in the browser tab (spike §5 step 4; SR-C6,
AC-49).

Flow (Logto, checked against its docs 2026-11-03): an authorization-code + PKCE sign-in with
`prompt=none` and `max_age` first (silent when Chrome still holds the Visa session), `prompt=login`
if Visa answers `login_required`; then, server-side, the code is exchanged for an ID token and a
refresh token, and the refresh token for an **organization token** for the broker resource
(`grant_type=refresh_token`, `resource=<broker origin>`, `organization_id=<tenant org>`). Logto
does not issue organization tokens from the code grant directly, and it refuses the refresh grant
for an organization the user is not a member of. The org token's scopes come from the user's org
role, so only an owner gets `hqc:connect` (G5 links it to the owner role only).

The client is public (PKCE, no client secret: nothing to file-mount or leak). The refresh token
and both access tokens live only for the duration of one request and are never stored or logged.

G5 settings this code assumes (UNVERIFIED until G5): a Visa application for the broker with redirect
URI `<broker origin>/v/visa`, refresh tokens issued for it ("always issue refresh token", so
`prompt=consent` is not needed), the API resource `<broker origin>` with `hqc:connect` and
`hqc:approve` on the owner org role only, and org MFA required.
"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Protocol

SIGN_IN_SCOPE = "openid offline_access urn:logto:scope:organizations"
RETRY_WITH_LOGIN = frozenset({"login_required", "interaction_required", "consent_required",
                              "account_selection_required"})


class OidcError(Exception):
    """A Visa token endpoint call failed. `code` is the OAuth error code or a transport code; the
    message never contains token material."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=")
    return verifier, challenge.decode()


def authorize_url(*, issuer: str, client_id: str, redirect_uri: str, state: str, nonce: str,
                  code_challenge: str, max_age: int, silent: bool) -> str:
    params = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "scope": SIGN_IN_SCOPE,
        "state": state,
        "nonce": nonce,
        "code_challenge": code_challenge,
        "code_challenge_method": "S256",
        "max_age": str(max_age),
        "prompt": "none" if silent else "login",
    }
    return f"{issuer}/auth?" + urllib.parse.urlencode(params)


@dataclass(frozen=True)
class CodeTokens:
    id_token: str
    refresh_token: str


class VisaOidc(Protocol):
    def exchange_code(self, *, code: str, code_verifier: str, redirect_uri: str) -> CodeTokens: ...

    def org_token(self, *, refresh_token: str, organization_id: str, resource: str) -> str: ...


class HttpVisaOidc:
    """The real token endpoint client (stdlib only)."""

    def __init__(self, *, issuer: str, client_id: str, timeout: float = 10.0) -> None:
        self.token_url = f"{issuer}/token"
        self.client_id = client_id
        self.timeout = timeout

    def _post(self, form: dict[str, str]) -> dict:
        data = urllib.parse.urlencode({**form, "client_id": self.client_id}).encode()
        req = urllib.request.Request(
            self.token_url, data=data, method="POST",
            headers={"Content-Type": "application/x-www-form-urlencoded",
                     "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:  # noqa: S310 https only
                body = resp.read(64 * 1024)
        except urllib.error.HTTPError as exc:
            try:
                err = json.loads(exc.read(8 * 1024)).get("error", "")
            except (ValueError, AttributeError, OSError):
                err = ""
            finally:
                exc.close()
            raise OidcError(err if isinstance(err, str) and err.isidentifier() else
                            f"http_{exc.code}") from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise OidcError("unreachable") from None
        try:
            doc = json.loads(body)
        except ValueError:
            raise OidcError("bad_response") from None
        if not isinstance(doc, dict):
            raise OidcError("bad_response")
        return doc

    def exchange_code(self, *, code: str, code_verifier: str, redirect_uri: str) -> CodeTokens:
        doc = self._post({"grant_type": "authorization_code", "code": code,
                          "code_verifier": code_verifier, "redirect_uri": redirect_uri})
        idt, rt = doc.get("id_token"), doc.get("refresh_token")
        if not isinstance(idt, str) or not isinstance(rt, str):
            raise OidcError("no_refresh_token")
        return CodeTokens(idt, rt)

    def org_token(self, *, refresh_token: str, organization_id: str, resource: str) -> str:
        doc = self._post({"grant_type": "refresh_token", "refresh_token": refresh_token,
                          "organization_id": organization_id, "resource": resource})
        at = doc.get("access_token")
        if not isinstance(at, str):
            raise OidcError("no_access_token")
        return at
