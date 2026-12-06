"""Offline verification of Muchiround Visa (Logto) tokens for HQ D11 sign-in (slice C-V1).

What this module checks, and why (spike 2026-10-31 section 2, Security delta section 3.2 / SR-38):

* **Tenant token** (the access token the phone mints with the refresh grant, ``organization_id``
  and ``resource=<this tenant's origin>``):
  header ``alg`` ES384 and ``typ`` ``at+jwt``; signature by a key in the static JWKS file;
  ``iss`` pinned; ``aud`` exactly ``hq.public_origin`` (one string, never a list); the generic
  ``urn:logto:resource:organizations`` / ``urn:logto:organization:<id>`` shapes refused (F-2);
  ``organization_id`` present and equal to ``hq.visa.organization_id`` (F-3); ``client_id`` the HQ
  Native app; ``iat``/``nbf``/``exp`` inside 30 s of skew and a lifetime of at most 15 min; ``jti``
  present (single use is enforced by the caller's replay cache through ``consume_jti``); the role
  derived from the ``hq:*`` scopes, which must form one of the three role sets exactly.
* **ID token** from the same sign-in: same header rules except ``typ`` (Logto >= 1.42 omits it;
  ``JWT`` is tolerated, ``at+jwt`` refused so an access token cannot pose as an ID token);
  ``aud`` the HQ client id; ``sub`` equal to the tenant token's; ``nonce`` equal to the value the
  connector expects (SR-38: it binds the connector challenge and the new device key); ``auth_time``
  present and no older than ``owner_auth_max_age_s`` (freshness, the stand-in for the missing
  ``amr``; spike rule 10, F-5).

The key set comes ONLY from a file (``hq.visa.jwks_path``) that ops write with
``deploy/tenant/bin/tenant-visa-jwks``. Tenants cannot reach Visa (the tenant firewall drops the
host's public IP, which is where Visa lives), so there is no fetch here at all. An unknown ``kid``
re-reads the file once (it may just have been refreshed) and then fails closed with a message that
tells ops what to run.

Nothing here holds or accepts a credential (SR-39): the issuer, the org id and the client id are
public identifiers, and the JWKS is a public key set. Error messages never contain token material.
"""
from __future__ import annotations

import base64
import binascii
import calendar
import hashlib
import hmac
import json
import os
import re
import stat
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

DEFAULT_ISSUER = "https://visa.ourco.example/oidc"
DEFAULT_JWKS_PATH = "hq/visa-jwks.json"  # relative to the Hermes root
ALG = "ES384"
ACCESS_TYP = "at+jwt"
ID_TYP_ALLOWED = (None, "JWT")  # Logto >= 1.42 sends no typ on ID tokens

SCOPE_APPROVE, SCOPE_CHAT, SCOPE_READ = "hq:approve", "hq:chat", "hq:read"
ROLE_SCOPES: dict[str, frozenset[str]] = {
    "owner": frozenset({SCOPE_APPROVE, SCOPE_CHAT, SCOPE_READ}),
    "staff": frozenset({SCOPE_CHAT, SCOPE_READ}),
    "viewer": frozenset({SCOPE_READ}),
}
ROLES = tuple(ROLE_SCOPES)

CLOCK_SKEW_S = 30
ACCESS_MAX_LIFETIME_S = 900  # the per-tenant resource TTL is 300 s (V0); generic org tokens are 3600 s
ID_MAX_LIFETIME_S = 3600  # Logto's ID token TTL
TOKEN_MAX_CHARS = 8192
JWKS_MAX_BYTES = 64 * 1024
JWKS_MAX_KEYS = 16
_P384_COORD = 48
_SIG_LEN = 2 * _P384_COORD
_PRIVATE_JWK_MEMBERS = frozenset({"d", "p", "q", "dp", "dq", "qi", "k", "oth"})
_ALLOWED_HEADER_MEMBERS = frozenset({"alg", "typ", "kid"})  # no jku/jwk/x5u/x5c/crit: keys come from the file only
_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,64}$")  # Logto ids are 21 lowercase alphanumerics
_SECRETISH_RE = re.compile(r"(?i)(secret|password|passwd|token|private|credential|m2m|management|api_?key|admin)")
_VISA_KEYS = frozenset({"enabled", "issuer", "client_id", "organization_id", "jwks_path",
                        "owner_auth_max_age_s", "membership_recheck_s",
                        "first_owner_auto_adopt", "first_owner_mfa_attested_at"})

# SR-43 / PO-1 (Anton's verdict P1): auto-adopt is gated on an ops-attested org MFA state, recorded
# as the date ``provision.py mfa verify`` last exited 0 for this tenant and re-run monthly. The
# attestation goes stale after one missed cycle plus slack; a stale note means "not attested".
FIRST_OWNER_ATTESTATION_MAX_AGE_S = 45 * 86400


REFRESH_HINT = ("ops: refresh the tenant's Visa key file with "
                "`deploy/tenant/bin/tenant-visa-jwks <slug>` (Visa may have rotated its signing key)")


class VisaError(ValueError):
    """A Visa token or the key file was refused. ``code`` is stable for audit lines and tests;
    the message never contains token material."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


# ---- settings ------------------------------------------------------------------------------

_ATTESTED_AT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _attestation_age(value: Any, now: Optional[float] = None) -> Optional[int]:
    """Seconds since the ``YYYY-MM-DD`` attestation date, or None if it is not a usable date.

    Ops records the date ``provision.py mfa verify`` last exited 0. A date-only value is midnight
    UTC (the start of that day), so a note dated today is never in the future whatever the hour,
    and a note dated tomorrow is still rejected as future."""
    if not isinstance(value, str) or not _ATTESTED_AT_RE.match(value.strip()):
        return None
    try:
        stamped = calendar.timegm(time.strptime(value.strip() + " 00:00:00", "%Y-%m-%d %H:%M:%S"))
    except (ValueError, OverflowError):
        return None
    return int((time.time() if now is None else now) - stamped)


@dataclass(frozen=True)
class VisaFinding:
    level: str  # "error" | "warn"
    code: str
    message: str


@dataclass(frozen=True)
class VisaSettings:
    enabled: bool = False
    issuer: str = DEFAULT_ISSUER
    client_id: str = ""
    organization_id: str = ""
    jwks_path: Optional[Path] = None
    owner_auth_max_age_s: int = 300
    membership_recheck_s: int = 86400
    # SR-43 / PO-1: the ops-attested org MFA state. ``first_owner_auto_adopt`` is the flag ops flip
    # after ``provision.py mfa verify`` exits 0 for this tenant; ``first_owner_mfa_attested_at`` is
    # that date. Auto-adopt fires only when BOTH are present and the date is fresh (see
    # ``auto_adopts_first_owner``) — absent, false or stale is the ops-confirm fallback (verdict §7).
    first_owner_auto_adopt: bool = False
    first_owner_mfa_attested_at: str = ""
    findings: tuple[VisaFinding, ...] = field(default=())

    @property
    def first_owner_attestation_age_s(self) -> Optional[int]:
        """Age of the recorded ``mfa verify`` attestation, or None when it is missing/unparsable."""
        return _attestation_age(self.first_owner_mfa_attested_at)

    @property
    def auto_adopts_first_owner(self) -> bool:
        """P1 / C-e': true only with the attested flag AND a recorded, fresh attestation note.

        Anything we cannot evaluate — absent key, a non-bool flag, a missing or unparsable date, a
        date from the future, a note older than one missed monthly re-run — is **not** attested, so
        the first owner falls back to the ops-confirm path (C-i: fail closed, never fail open)."""
        age = self.first_owner_attestation_age_s
        return bool(self.first_owner_auto_adopt and age is not None
                    and 0 <= age <= FIRST_OWNER_ATTESTATION_MAX_AGE_S)

    @property
    def usable(self) -> bool:
        return self.enabled and not any(f.level == "error" for f in self.findings)


def _int_in(value: Any, default: int, lo: int, hi: int, name: str, errors: list) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or not (lo <= value <= hi):
        errors.append(VisaFinding("error", f"visa_{name}_invalid", f"hq.visa.{name} must be an integer in [{lo}, {hi}]."))
        return default
    return value


def _secretish_keys(obj: Any, prefix: str = "hq.visa") -> list[str]:
    out: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            path = f"{prefix}.{k}"
            if _SECRETISH_RE.search(str(k)):
                out.append(path)
            out.extend(_secretish_keys(v, path))
    return out


def valid_issuer(value: Any) -> Optional[str]:
    """An https issuer URL with a path and no query/fragment/userinfo, not the admin endpoint."""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parts = urlsplit(value.strip())
        parts.port  # noqa: B018 (raises on a bad port)
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    if parts.scheme != "https" or not host or parts.username or parts.password or parts.query or parts.fragment:
        return None
    if host.startswith("admin.") or value.strip().endswith("/"):
        return None
    return value.strip()


def load_visa_settings(section: Any, hermes_root: Optional[Path] = None) -> VisaSettings:
    """Parse ``hq.visa``. Absent or ``enabled: false`` means off (the default). When enabled, every
    field is validated, and any secret-looking key is an error (SR-39: a tenant never holds a Visa
    credential, so the presence of one is a misconfiguration to stop on)."""
    if section is None:
        return VisaSettings()
    errors: list[VisaFinding] = []
    if not isinstance(section, dict):
        return VisaSettings(findings=(VisaFinding("error", "visa_invalid", "hq.visa must be a mapping."),))
    leaked = _secretish_keys(section)
    if leaked:
        errors.append(VisaFinding(
            "error", "visa_secret_in_config",
            "hq.visa must never hold a Visa/Logto credential (SR-39); remove: " + ", ".join(sorted(leaked)) + "."))
    unknown = sorted(set(map(str, section)) - _VISA_KEYS - {p.rsplit(".", 1)[-1] for p in leaked})
    if unknown:
        errors.append(VisaFinding("error", "visa_unknown_key", "unknown hq.visa keys: " + ", ".join(unknown) + "."))
    enabled = section.get("enabled", False) is True
    if not enabled:
        return VisaSettings(enabled=False, findings=tuple(errors))

    issuer = valid_issuer(section.get("issuer", DEFAULT_ISSUER))
    if issuer is None:
        errors.append(VisaFinding("error", "visa_issuer_invalid",
                                  "hq.visa.issuer must be the https issuer URL (no trailing slash, never admin.*)."))
    client_id = section.get("client_id")
    if not isinstance(client_id, str) or not _ID_RE.match(client_id):
        errors.append(VisaFinding("error", "visa_client_id_invalid", "hq.visa.client_id must be the HQ Native app id."))
        client_id = ""
    org = section.get("organization_id")
    if not isinstance(org, str) or not _ID_RE.match(org):
        errors.append(VisaFinding("error", "visa_organization_id_invalid",
                                  "hq.visa.organization_id must be this tenant's Visa organization id."))
        org = ""
    raw_path = section.get("jwks_path", DEFAULT_JWKS_PATH)
    jwks_path: Optional[Path] = None
    if not isinstance(raw_path, str) or not raw_path.strip():
        errors.append(VisaFinding("error", "visa_jwks_path_invalid", "hq.visa.jwks_path must be a file path."))
    else:
        p = Path(raw_path.strip())
        if not p.is_absolute():
            if hermes_root is None:
                from .store import hermes_root as _root
                hermes_root = _root()
            p = hermes_root / p
        jwks_path = p
    owner_age = _int_in(section.get("owner_auth_max_age_s"), 300, 60, 600, "owner_auth_max_age_s", errors)
    recheck = _int_in(section.get("membership_recheck_s"), 86400, 300, 86400, "membership_recheck_s", errors)
    # SR-43 / PO-1 P1: the flag and its attestation note. Both are ops-only, both fail closed.
    flag = section.get("first_owner_auto_adopt", False)
    if not isinstance(flag, bool):
        errors.append(VisaFinding("error", "visa_first_owner_auto_adopt_invalid",
                                  "hq.visa.first_owner_auto_adopt must be true or false."))
        flag = False
    raw_attested = section.get("first_owner_mfa_attested_at", "")
    if hasattr(raw_attested, "isoformat"):  # an unquoted YAML date arrives as a date object
        raw_attested = raw_attested.isoformat()
    attested = raw_attested.strip() if isinstance(raw_attested, str) else ""
    age = _attestation_age(attested) if attested else None
    if attested and age is None:
        errors.append(VisaFinding("warn", "visa_first_owner_attestation_invalid",
                                  "hq.visa.first_owner_mfa_attested_at must be the YYYY-MM-DD date "
                                  "`provision.py mfa verify` last exited 0; first-owner auto-adopt is off."))
        attested = ""
    if flag and age is None:
        errors.append(VisaFinding("warn", "visa_first_owner_attestation_missing",
                                  "hq.visa.first_owner_auto_adopt is true but no mfa verify attestation is "
                                  "recorded: run `provision.py mfa verify <slug>` and set "
                                  "first_owner_mfa_attested_at to its date. The first owner phone waits for "
                                  "ops (`hermes hq devices confirm`) until then."))
    elif flag and age is not None and age > FIRST_OWNER_ATTESTATION_MAX_AGE_S:
        errors.append(VisaFinding("warn", "visa_first_owner_attestation_stale",
                                  "hq.visa.first_owner_mfa_attested_at is older than the monthly re-run: "
                                  "re-run `provision.py mfa verify <slug>` and update the date. First-owner "
                                  "auto-adopt is off until then (ops confirm is the fallback)."))
    return VisaSettings(enabled=True, issuer=issuer or DEFAULT_ISSUER, client_id=client_id, organization_id=org,
                        jwks_path=jwks_path, owner_auth_max_age_s=owner_age, membership_recheck_s=recheck,
                        first_owner_auto_adopt=flag, first_owner_mfa_attested_at=attested,
                        findings=tuple(errors))


def visa_findings(settings: VisaSettings) -> list[VisaFinding]:
    """Config findings plus a key-file check (doctor / start-up). A missing or bad key file is a
    warning: Visa sign-in refuses every token, CLI pairing (break-glass) keeps working."""
    out = list(settings.findings)
    if settings.enabled and settings.jwks_path is not None and not any(f.level == "error" for f in out):
        try:
            ks = JwksFile(settings.jwks_path)
            ks.load()
        except VisaError as exc:
            out.append(VisaFinding("warn", exc.code, f"Visa sign-in is unavailable: {exc}"))
    return out


# ---- JWKS file -----------------------------------------------------------------------------

def _b64url_decode(segment: Any) -> bytes:
    if not isinstance(segment, str) or not segment or not _B64URL_RE.match(segment) or len(segment) % 4 == 1:
        raise VisaError("malformed", "bad base64url")
    try:
        return base64.urlsafe_b64decode(segment + "=" * (-len(segment) % 4))
    except (binascii.Error, ValueError) as exc:
        raise VisaError("malformed", "bad base64url") from exc


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def p384_key_from_jwk(jwk: Any) -> ec.EllipticCurvePublicKey:
    """A public EC P-384 signing JWK. Private members refuse the whole file (it was not exported by
    the provisioning script and must not sit on a tenant)."""
    if not isinstance(jwk, dict):
        raise VisaError("jwks_invalid", "JWKS entry is not an object")
    if _PRIVATE_JWK_MEMBERS & set(jwk):
        raise VisaError("jwks_private_key", "JWKS file contains private key material; refusing it")
    if jwk.get("kty") != "EC" or jwk.get("crv") != "P-384":
        raise VisaError("jwks_unsupported_key", "JWKS key is not EC P-384")
    if jwk.get("alg") not in (None, ALG) or jwk.get("use") not in (None, "sig"):
        raise VisaError("jwks_unsupported_key", "JWKS key is not an ES384 signing key")
    x, y = _b64url_decode(jwk.get("x")), _b64url_decode(jwk.get("y"))
    if len(x) != _P384_COORD or len(y) != _P384_COORD:
        raise VisaError("jwks_invalid", "bad P-384 coordinate length")
    try:
        return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP384R1(), b"\x04" + x + y)
    except ValueError as exc:
        raise VisaError("jwks_invalid", "JWKS point is not on P-384") from exc


def parse_jwks(raw: bytes) -> tuple[dict[str, ec.EllipticCurvePublicKey], frozenset[str]]:
    """``({kid: key}, unsupported kids)``. Non-P-384 keys are skipped (Logto can publish other key
    types during a rotation) but remembered, so a token naming one gets a precise error."""
    if len(raw) > JWKS_MAX_BYTES:
        raise VisaError("jwks_invalid", "JWKS file is too large")
    try:
        doc = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise VisaError("jwks_invalid", "JWKS file is not JSON") from exc
    keys = doc.get("keys") if isinstance(doc, dict) else None
    if not isinstance(keys, list) or not keys or len(keys) > JWKS_MAX_KEYS:
        raise VisaError("jwks_invalid", f"JWKS file must hold 1-{JWKS_MAX_KEYS} keys")
    good: dict[str, ec.EllipticCurvePublicKey] = {}
    skipped: set[str] = set()
    for jwk in keys:
        kid = jwk.get("kid") if isinstance(jwk, dict) else None
        if not isinstance(kid, str) or not kid:
            raise VisaError("jwks_invalid", "JWKS key without kid")
        if kid in good or kid in skipped:
            raise VisaError("jwks_invalid", "duplicate kid in JWKS file")
        try:
            good[kid] = p384_key_from_jwk(jwk)
        except VisaError as exc:
            if exc.code != "jwks_unsupported_key":
                raise
            skipped.add(kid)
    if not good:
        raise VisaError("jwks_invalid", "JWKS file has no EC P-384 signing key")
    return good, frozenset(skipped)


class JwksFile:
    """The static key set. Re-read when the file changes (mtime/size/inode), so a refresh pushed by
    ops applies without a restart. A group- or world-writable file is refused: whoever can write it
    can mint tenant tokens."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self._lock = threading.Lock()
        self._stamp: Optional[tuple] = None
        self._keys: dict[str, ec.EllipticCurvePublicKey] = {}
        self._skipped: frozenset[str] = frozenset()

    def load(self, *, force: bool = False) -> dict[str, ec.EllipticCurvePublicKey]:
        with self._lock:
            try:
                st = os.stat(self.path)
            except FileNotFoundError as exc:
                raise VisaError("jwks_missing", f"Visa key file {self.path} does not exist; {REFRESH_HINT}") from exc
            except OSError as exc:
                raise VisaError("jwks_unreadable", f"Visa key file {self.path} cannot be read") from exc
            if not stat.S_ISREG(st.st_mode):
                raise VisaError("jwks_unreadable", f"Visa key file {self.path} is not a regular file")
            if st.st_mode & 0o022:
                raise VisaError("jwks_writable", f"Visa key file {self.path} is group/world-writable; chmod 0644 it")
            stamp = (st.st_ino, st.st_mtime_ns, st.st_size)
            if force or stamp != self._stamp:
                try:
                    raw = self.path.read_bytes()
                except OSError as exc:
                    raise VisaError("jwks_unreadable", f"Visa key file {self.path} cannot be read") from exc
                self._keys, self._skipped = parse_jwks(raw)
                self._stamp = stamp
            return self._keys

    def key_for(self, kid: str) -> ec.EllipticCurvePublicKey:
        keys = self.load()
        if kid not in keys:
            keys = self.load(force=True)  # the file may have been replaced within the same mtime tick
        if kid in keys:
            return keys[kid]
        short = kid[:12]
        if kid in self._skipped:
            raise VisaError("kid_unsupported", f"Visa signing key {short}... is not an EC P-384 key; refusing")
        raise VisaError("kid_unknown", f"Visa signing key {short}... is not in {self.path}; {REFRESH_HINT}")


# ---- tokens --------------------------------------------------------------------------------

@dataclass(frozen=True)
class _Jwt:
    header: dict[str, Any]
    claims: dict[str, Any]
    signing_input: bytes
    signature: bytes


def _split(token: Any) -> _Jwt:
    if not isinstance(token, str) or len(token) > TOKEN_MAX_CHARS or token.count(".") != 2:
        raise VisaError("malformed", "not a compact JWS")
    head, body, sig = token.split(".")
    try:
        header = json.loads(_b64url_decode(head))
        claims = json.loads(_b64url_decode(body))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise VisaError("malformed", "header or payload is not JSON") from exc
    if not isinstance(header, dict) or not isinstance(claims, dict):
        raise VisaError("malformed", "header or payload is not an object")
    raw_sig = _b64url_decode(sig)
    return _Jwt(header=header, claims=claims, signing_input=f"{head}.{body}".encode("ascii"), signature=raw_sig)


def _check_header(jwt: _Jwt, *, typ_allowed: tuple) -> str:
    h = jwt.header
    if set(h) - _ALLOWED_HEADER_MEMBERS:
        raise VisaError("header", "unexpected protected header member")
    if h.get("alg") != ALG:  # pinned; never chosen from the header
        raise VisaError("alg", "token is not ES384")
    if h.get("typ") not in typ_allowed:
        raise VisaError("typ", "unexpected token type")
    kid = h.get("kid")
    if not isinstance(kid, str) or not kid or len(kid) > 128:
        raise VisaError("header", "token has no kid")
    return kid


def _verify_signature(jwt: _Jwt, key: ec.EllipticCurvePublicKey) -> None:
    if len(jwt.signature) != _SIG_LEN:
        raise VisaError("signature", "signature length")
    r = int.from_bytes(jwt.signature[:_P384_COORD], "big")
    s = int.from_bytes(jwt.signature[_P384_COORD:], "big")
    if r == 0 or s == 0:
        raise VisaError("signature", "signature is invalid")
    try:
        key.verify(encode_dss_signature(r, s), jwt.signing_input, ec.ECDSA(hashes.SHA384()))
    except InvalidSignature as exc:
        raise VisaError("signature", "signature is invalid") from exc


def _int_claim(claims: dict, name: str, *, required: bool) -> Optional[int]:
    v = claims.get(name)
    if v is None:
        if required:
            raise VisaError("claims", f"{name} is missing")
        return None
    if isinstance(v, bool) or not isinstance(v, int):
        raise VisaError("claims", f"{name} is not an integer")
    return v


def _req_int(claims: dict, name: str) -> int:
    v = _int_claim(claims, name, required=True)
    assert v is not None
    return v


def _check_times(claims: dict, now: int, max_lifetime: int) -> tuple[int, int]:
    iat = _req_int(claims, "iat")
    exp = _req_int(claims, "exp")
    nbf = _int_claim(claims, "nbf", required=False)
    if exp <= iat or exp - iat > max_lifetime:
        raise VisaError("lifetime", "token lifetime is out of range")
    if iat > now + CLOCK_SKEW_S or (nbf is not None and nbf > now + CLOCK_SKEW_S):
        raise VisaError("time", "token is not valid yet")
    if exp <= now - CLOCK_SKEW_S:
        raise VisaError("time", "token has expired")
    return iat, exp


def _str_claim(claims: dict, name: str) -> str:
    v = claims.get(name)
    if not isinstance(v, str) or not v or len(v) > 256:
        raise VisaError("claims", f"{name} is missing")
    return v


def _decode_verified(token: Any, keys: JwksFile, *, typ_allowed: tuple) -> _Jwt:
    jwt = _split(token)
    kid = _check_header(jwt, typ_allowed=typ_allowed)
    _verify_signature(jwt, keys.key_for(kid))
    return jwt


@dataclass(frozen=True)
class TenantToken:
    sub: str
    role: str
    scopes: frozenset[str]
    organization_id: str
    client_id: str
    jti: str
    iat: int
    exp: int


@dataclass(frozen=True)
class IdToken:
    sub: str
    auth_time: int
    jti: Optional[str]
    iat: int
    exp: int
    email: Optional[str] = None
    name: Optional[str] = None


def role_from_scopes(scope: Any) -> tuple[str, frozenset[str]]:
    """Spike rule 9, strictly: the ``hq:*`` scopes must be exactly one role's set. Anything else
    (an unknown scope, ``hq:approve`` without ``hq:chat``, no hq scope) is refused."""
    if not isinstance(scope, str):
        raise VisaError("scope", "scope is missing")
    scopes = frozenset(scope.split())
    for role, wanted in ROLE_SCOPES.items():
        if scopes == wanted:
            return role, scopes
    raise VisaError("scope", "scope does not match an HQ role")


class VisaVerifier:
    """Verify Visa tokens for ONE tenant: its origin, its organization, the HQ client."""

    def __init__(self, settings: VisaSettings, *, audience: str, clock: Callable[[], float] = time.time,
                 jwks: Optional[JwksFile] = None):
        if not settings.usable:
            raise VisaError("disabled", "Visa sign-in is not enabled on this tenant (hq.visa)")
        if not audience or audience.startswith("urn:"):
            raise VisaError("disabled", "the tenant has no public origin")
        self.settings = settings
        self.audience = audience
        self._clock = clock
        self.jwks = jwks or JwksFile(settings.jwks_path)  # type: ignore[arg-type]

    def _now(self) -> int:
        return int(self._clock())

    def verify_tenant_token(self, token: Any) -> TenantToken:
        jwt = _decode_verified(token, self.jwks, typ_allowed=(ACCESS_TYP,))
        c, s = jwt.claims, self.settings
        if c.get("iss") != s.issuer:
            raise VisaError("iss", "issuer is not Visa")
        aud = c.get("aud")
        if not isinstance(aud, str):
            raise VisaError("aud", "audience must be a single string")
        if aud.startswith("urn:logto:"):
            # F-2: urn:logto:resource:organizations is not role-filtered; urn:logto:organization:<id>
            # is not bound to this tenant's origin. Neither is a tenant token.
            raise VisaError("aud_generic_org_token", "generic Visa organization token; a tenant token is required")
        if aud != self.audience:
            raise VisaError("aud", "token is for another tenant")
        org = c.get("organization_id")
        if org is None:
            raise VisaError("org_missing", "token has no organization_id")  # F-3
        if org != s.organization_id:
            raise VisaError("org", "token is for another organization")
        if c.get("client_id") != s.client_id:
            raise VisaError("client_id", "token was not issued to the HQ app")
        iat, exp = _check_times(c, self._now(), ACCESS_MAX_LIFETIME_S)
        sub, jti = _str_claim(c, "sub"), _str_claim(c, "jti")
        role, scopes = role_from_scopes(c.get("scope"))
        return TenantToken(sub=sub, role=role, scopes=scopes, organization_id=org, client_id=s.client_id,
                           jti=jti, iat=iat, exp=exp)

    def verify_id_token(self, token: Any, *, expected_sub: str, expected_nonce: str,
                        max_auth_age_s: Optional[int] = None) -> IdToken:
        jwt = _decode_verified(token, self.jwks, typ_allowed=ID_TYP_ALLOWED)
        c, s = jwt.claims, self.settings
        if c.get("iss") != s.issuer:
            raise VisaError("iss", "issuer is not Visa")
        aud = c.get("aud")
        if aud != s.client_id:  # a single string; Logto never lists extra audiences
            raise VisaError("aud", "ID token was not issued to the HQ app")
        azp = c.get("azp")
        if azp is not None and azp != s.client_id:
            raise VisaError("aud", "ID token was not issued to the HQ app")
        now = self._now()
        iat, exp = _check_times(c, now, ID_MAX_LIFETIME_S)
        sub = _str_claim(c, "sub")
        if not hmac.compare_digest(sub.encode(), expected_sub.encode()):
            raise VisaError("sub_mismatch", "ID token and tenant token are for different users")
        nonce = c.get("nonce")
        if not isinstance(nonce, str) or not expected_nonce or not hmac.compare_digest(
                nonce.encode(), expected_nonce.encode()):
            raise VisaError("nonce", "ID token nonce does not match this registration")
        auth_time = _req_int(c, "auth_time")
        max_age = s.owner_auth_max_age_s if max_auth_age_s is None else max_auth_age_s
        if auth_time > now + CLOCK_SKEW_S:
            raise VisaError("auth_time", "auth_time is in the future")
        if now - auth_time > max_age:
            raise VisaError("auth_stale", "sign-in is not fresh; sign in to Visa again")
        jti = c.get("jti") if isinstance(c.get("jti"), str) else None
        email = c.get("email") if isinstance(c.get("email"), str) and c.get("email_verified") is True else None
        name = c.get("name") if isinstance(c.get("name"), str) else None
        return IdToken(sub=sub, auth_time=auth_time, jti=jti, iat=iat, exp=exp, email=email, name=name)

    def verify_registration(self, tenant_token: Any, id_token: Any, *, expected_nonce: str,
                            consume_jti: Optional[Callable[[str, str, int], bool]] = None
                            ) -> tuple[TenantToken, IdToken]:
        """Both tokens of one Visa sign-in (SR-38). ``auth_time`` freshness applies to every role
        (the app always signs in with ``prompt=login``); owners are what it protects most, since an
        owner device is active at once. ``consume_jti(namespace, jti, exp)`` is the connector's
        replay cache (``Store.consume_jti``); False from it is a replay."""
        tt = self.verify_tenant_token(tenant_token)
        it = self.verify_id_token(id_token, expected_sub=tt.sub, expected_nonce=expected_nonce)
        if consume_jti is not None:
            if not consume_jti(f"visa:{tt.sub}", f"at:{tt.jti}", tt.exp):
                raise VisaError("replay", "tenant token was already used")
            if it.jti and not consume_jti(f"visa:{tt.sub}", f"id:{it.jti}", it.exp):
                raise VisaError("replay", "ID token was already used")
        return tt, it


# ---- binding helpers (used by C-V2's hq-visa-pair+jwt) ---------------------------------------

def ath(token: str) -> str:
    """``b64url(SHA-256(token))``: binds a Visa token to the device-signed pairing JWS (DPoP-style)."""
    return b64url_encode(hashlib.sha256(token.encode("ascii")).digest())


def registration_nonce(challenge: bytes, jkt: str) -> str:
    """SR-38: ``b64url(SHA-256("hq-visa-reg-v1" || c || jkt))`` for the authorize request."""
    if not isinstance(challenge, (bytes, bytearray)) or len(challenge) < 32:
        raise ValueError("challenge must be at least 32 bytes")
    return b64url_encode(hashlib.sha256(b"hq-visa-reg-v1" + bytes(challenge) + jkt.encode("ascii")).digest())
