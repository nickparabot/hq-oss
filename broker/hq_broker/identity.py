"""Identity primitives: bearers, opaque ids and the Composio `user_id`.

- Bearer (SR-C3, AC-45): `hqcb_` + 43 chars of base64url over 32 random bytes (256 bits). Only its
  SHA-256 is stored. A bearer is high-entropy, so a plain hash is enough (no salt or KDF needed:
  there is nothing to brute-force), and lookup stays one indexed equality.
- Broker ids (BR-3): our own opaque ids with a kind prefix (`tn_`, `ev_`, ...), 128 random bits.
  Composio ids (`trs_`, `ca_`, `ac_`) never leave the broker.
- `user_id` (SR-C4, spec v1.3 AC-2): `t_` + 40 hex chars of HMAC-SHA256(user-id key, domain || Visa org id). Opaque
  and stable; no name, email or phone ever reaches a Composio field. The key is a file secret, so a
  Composio-side reader cannot map user_ids back to Visa orgs.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets

BEARER_PREFIX = "hqcb_"
BEARER_RE = re.compile(r"hqcb_[A-Za-z0-9_-]{43}")
USER_ID_RE = re.compile(r"t_[0-9a-f]{40}")
USER_ID_DOMAIN = b"hq-connect/user_id/v1\x00"
MIN_USER_ID_KEY_BYTES = 32

SLUG_RE = re.compile(r"[a-z0-9][a-z0-9-]{1,62}")
PROFILE_RE = re.compile(r"[a-z][a-z0-9_-]{0,31}")
ORG_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,128}")
ID_RE = re.compile(r"(tn|pr|ev|cn|at|dk|d|ss)_[A-Za-z0-9]{22}")


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def new_bearer() -> str:
    return BEARER_PREFIX + _b64(secrets.token_bytes(32))


def bearer_hash(bearer: str) -> bytes:
    return hashlib.sha256(bearer.encode()).digest()


def new_id(kind: str) -> str:
    """`<kind>_` + 22 alphanumerics (~131 bits). Alphanumeric only, so it never looks like an
    option to the CLI and survives any URL or shell quoting."""
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
    return f"{kind}_" + "".join(secrets.choice(alphabet) for _ in range(22))


def derive_user_id(key: bytes, visa_org_id: str) -> str:
    if len(key) < MIN_USER_ID_KEY_BYTES:
        raise ValueError("the user-id key is shorter than 32 bytes")
    if not ORG_ID_RE.fullmatch(visa_org_id):
        raise ValueError("not a Visa organization id")
    mac = hmac.new(key, USER_ID_DOMAIN + visa_org_id.encode(), hashlib.sha256).hexdigest()
    return "t_" + mac[:40]


def check_slug(slug: str) -> str:
    if not SLUG_RE.fullmatch(slug):
        raise ValueError("tenant slug: 2-63 chars of a-z, 0-9 and '-', starting with a letter/digit")
    return slug


def check_profile(name: str) -> str:
    if not PROFILE_RE.fullmatch(name):
        raise ValueError("profile name: 1-32 chars of a-z, 0-9, '_' and '-', starting with a letter")
    return name


def check_org_id(org_id: str) -> str:
    if not ORG_ID_RE.fullmatch(org_id):
        raise ValueError("Visa organization id: 1-128 chars of A-Z, a-z, 0-9, '_' and '-'")
    return org_id
