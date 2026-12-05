"""hq-a1-devtoken: A1-only dashboard-auth provider for the throwaway hq-dev backend.

Why this exists: the A1 card asks for the runtime proof in "URL-remote token mode" with a
token pasted on the device, before C1's hq-device provider exists. Security addendum-1 makes
hq-dev an hq-device-only backend behind an edge that admits only bearers shaped like an
hq-device JWS. This provider is the smallest thing that satisfies both:

* The token IS a real ES256 compact JWS with the exact SA-4 protected header
  {"alg":"ES256","typ":"hq-device+jwt"}, signed by a P-256 key that is generated inside the
  container's named volume and never leaves it. The edge regexp matches it honestly.
* verify_session pins ES256, requires the exact header, aud == the hq-dev origin, sub in the
  "a1-test:" namespace, exp - iat <= 24 h, not expired, and a key whose id matches (so
  `mint.py --rotate` revokes every token at once).
* It never registers unless dashboard.public_url is exactly https://hq-dev.ourhost.example and no
  password provider is configured (SA-13 posture), so it cannot be switched on for agentbox.

What it deliberately is NOT: per-request jti tokens, device binding or hardware keys. Those are
C1 + A2. Delete this plugin when C1's hq-device provider is installed on hq-dev.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import time
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

NAME = "hq-a1-devtoken"
ALLOWED_ORIGIN = "https://hq-dev.ourhost.example"
EXPECTED_HEADER = {"alg": "ES256", "typ": "hq-device+jwt"}
SUB_PREFIX = "a1-test:"
MAX_LIFETIME_S = 24 * 3600
LEEWAY_S = 30


def key_dir() -> Path:
    from hermes_constants import get_hermes_home

    return Path(get_hermes_home()) / "hq-a1"


def _b64url_json(segment: str) -> dict:
    pad = "=" * (-len(segment) % 4)
    return json.loads(base64.urlsafe_b64decode(segment + pad))


def _public_origin() -> str:
    from hermes_cli.dashboard_auth.prefix import resolve_public_url

    url = (resolve_public_url() or "").rstrip("/")
    return url


def _password_provider_configured() -> bool:
    """True if a basic/password provider could register in this process (SA-13)."""
    # Same trigger the bundled basic provider uses: a username from env or config.
    if os.environ.get("HERMES_DASHBOARD_BASIC_AUTH_USERNAME", "").strip():
        return True
    try:
        from hermes_cli.config import load_config

        basic = ((load_config() or {}).get("dashboard") or {}).get("basic_auth") or {}
        if str(basic.get("username") or "").strip():
            return True
        # Any provider already registered that offers a password form.
        from hermes_cli.dashboard_auth.registry import list_providers

        return any(getattr(p, "supports_password", False) for p in list_providers())
    except Exception:
        return True  # fail closed


def _load_provider_base():
    from hermes_cli.dashboard_auth import DashboardAuthProvider, Session

    return DashboardAuthProvider, Session


DashboardAuthProvider, Session = _load_provider_base()


class HqA1DevTokenProvider(DashboardAuthProvider):
    name = NAME
    display_name = "HQ A1 dev token (hq-dev only)"
    supports_password = False
    supports_token = False
    supports_session = True

    def __init__(self, *, public_pem: bytes, kid: str, audience: str) -> None:
        from cryptography.hazmat.primitives.serialization import load_pem_public_key

        self._key = load_pem_public_key(public_pem)
        self._kid = kid
        self._aud = audience

    # --- the only real method -------------------------------------------------
    def verify_session(self, *, access_token: str) -> Optional[Session]:
        import jwt

        token = (access_token or "").strip()
        parts = token.split(".")
        if len(parts) != 3:
            return None
        try:
            header = _b64url_json(parts[0])
        except Exception:
            return None
        if header != EXPECTED_HEADER:
            return None
        try:
            claims = jwt.decode(
                token,
                self._key,
                algorithms=["ES256"],
                audience=self._aud,
                leeway=LEEWAY_S,
                options={"require": ["exp", "iat", "sub", "aud", "kid"]},
            )
        except jwt.InvalidTokenError:
            return None
        sub = str(claims.get("sub", ""))
        if not sub.startswith(SUB_PREFIX) or claims.get("kid") != self._kid:
            return None
        try:
            if int(claims["exp"]) - int(claims["iat"]) > MAX_LIFETIME_S:
                return None
        except (TypeError, ValueError):
            return None
        return Session(
            user_id=f"{NAME}:{sub[len(SUB_PREFIX):]}",
            email="",
            display_name="HQ A1 test device",
            org_id="",
            provider=NAME,
            expires_at=int(claims["exp"]),
            access_token=token,
            refresh_token="",
        )

    # --- no interactive login, no refresh --------------------------------------
    def start_login(self, *, redirect_uri: str):
        raise NotImplementedError("hq-a1-devtoken has no login flow")

    def complete_login(self, *, code: str, state: str, code_verifier: str, redirect_uri: str):
        raise NotImplementedError("hq-a1-devtoken has no login flow")

    def refresh_session(self, *, refresh_token: str):
        from hermes_cli.dashboard_auth import RefreshExpiredError

        raise RefreshExpiredError("hq-a1-devtoken tokens are not refreshable; mint a new one")

    def revoke_session(self, *, refresh_token: str) -> None:
        return None


def register(ctx) -> None:
    origin = _public_origin()
    if origin != ALLOWED_ORIGIN:
        logger.warning("%s: refusing to register: dashboard.public_url is %r, not %s", NAME, origin, ALLOWED_ORIGIN)
        return
    if _password_provider_configured():
        logger.warning("%s: refusing to register: a password provider is configured (SA-13)", NAME)
        return
    pub = key_dir() / "devtoken.pub.pem"
    kid_file = key_dir() / "devtoken.kid"
    if not pub.is_file() or not kid_file.is_file():
        logger.warning("%s: no key yet; run mint.py to create one (provider not registered)", NAME)
        return
    provider = HqA1DevTokenProvider(public_pem=pub.read_bytes(), kid=kid_file.read_text().strip(), audience=ALLOWED_ORIGIN)
    ctx.register_dashboard_auth_provider(provider)
    logger.info("%s: registered (aud=%s)", NAME, ALLOWED_ORIGIN)
