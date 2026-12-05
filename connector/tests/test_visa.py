"""C-V1: Visa token verifier against a LOCAL fake issuer (own P-384 key and JWKS file).

Token shapes mirror what Visa (Logto 1.45.0) issued in the V0 live run (t_64fd2553): tenant token
header {alg ES384, typ at+jwt, kid}, claims jti sub iat exp scope client_id iss aud organization_id,
TTL 300 s; ID token header {alg ES384, kid} (no typ since 1.42), claims incl. auth_time and nonce.
No network: nothing here can reach Visa, by design (the tenant can't either).
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path

import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

from hermes_hq_connector import config, visa
from hermes_hq_connector.store import Store

ISSUER = "https://visa.fake.test/oidc"
ORIGIN = "https://ayandas-salon.hq.test"
OTHER_ORIGIN = "https://other-tenant.hq.test"
CLIENT = "hqnativeclient0000001"
OTHER_CLIENT = "duranativeclient00001"
ORG = "orgayandassalon000001"
OTHER_ORG = "orgothertenant0000001"
SUB = "user0ayanda000000001"
NONCE = visa.registration_nonce(b"\x01" * 32, "jkt-of-the-new-device-key")
NOW = 1_793_550_000


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def b64json(obj) -> str:
    return b64(json.dumps(obj, separators=(",", ":")).encode())


class FakeIssuer:
    """A P-384 signer that mints Logto-shaped tokens, and its public JWKS."""

    def __init__(self, kid: str = "fake-kid-0001", curve: ec.EllipticCurve = ec.SECP384R1()):
        self.kid = kid
        self.key = ec.generate_private_key(curve)

    def jwk(self) -> dict:
        n = self.key.public_key().public_numbers()
        size = (self.key.curve.key_size + 7) // 8
        crv = {384: "P-384", 256: "P-256", 521: "P-521"}[self.key.curve.key_size]
        return {"kty": "EC", "use": "sig", "alg": "ES384" if crv == "P-384" else "ES256", "crv": crv,
                "kid": self.kid, "x": b64(n.x.to_bytes(size, "big")), "y": b64(n.y.to_bytes(size, "big"))}

    def sign(self, header: dict, claims: dict, *, hash_alg=hashes.SHA384()) -> str:
        si = f"{b64json(header)}.{b64json(claims)}"
        r, s = decode_dss_signature(self.key.sign(si.encode(), ec.ECDSA(hash_alg)))
        size = (self.key.curve.key_size + 7) // 8
        return f"{si}.{b64(r.to_bytes(size, 'big') + s.to_bytes(size, 'big'))}"

    def tenant_token(self, role: str = "owner", *, header: dict | None = None, **overrides) -> str:
        scopes = {"owner": "hq:approve hq:chat hq:read", "staff": "hq:chat hq:read", "viewer": "hq:read"}[role]
        claims = {"jti": f"at-{os.urandom(6).hex()}", "sub": SUB, "iat": NOW - 5, "exp": NOW + 295,
                  "scope": scopes, "client_id": CLIENT, "iss": ISSUER, "aud": ORIGIN, "organization_id": ORG}
        claims.update(overrides)
        claims = {k: v for k, v in claims.items() if v is not DROP}
        return self.sign(header or {"alg": "ES384", "typ": "at+jwt", "kid": self.kid}, claims)

    def id_token(self, *, header: dict | None = None, **overrides) -> str:
        claims = {"jti": f"id-{os.urandom(6).hex()}", "sub": SUB, "iat": NOW - 5, "exp": NOW + 3595,
                  "iss": ISSUER, "aud": CLIENT, "nonce": NONCE, "auth_time": NOW - 60, "at_hash": None,
                  "email": "ayanda@example.test", "email_verified": True, "name": "Ayanda"}
        claims.pop("at_hash")  # Logto >= 1.42 sends none
        claims.update(overrides)
        claims = {k: v for k, v in claims.items() if v is not DROP}
        return self.sign(header or {"alg": "ES384", "kid": self.kid}, claims)


DROP = object()


def write_jwks(path: Path, *issuers: FakeIssuer, extra: list | None = None, mode: int = 0o644) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"keys": [i.jwk() for i in issuers] + (extra or [])}))
    os.chmod(path, mode)
    return path


def settings_for(jwks_path: Path, **over) -> visa.VisaSettings:
    block = {"enabled": True, "issuer": ISSUER, "client_id": CLIENT, "organization_id": ORG,
             "jwks_path": str(jwks_path)}
    block.update(over)
    s = visa.load_visa_settings(block)
    assert s.usable, s.findings
    return s


@pytest.fixture
def issuer():
    return FakeIssuer()


@pytest.fixture
def jwks_path(tmp_path, issuer):
    return write_jwks(tmp_path / "hq" / "visa-jwks.json", issuer)


@pytest.fixture
def verifier(jwks_path):
    return visa.VisaVerifier(settings_for(jwks_path), audience=ORIGIN, clock=lambda: NOW)


def code_of(fn, *a, **k) -> str:
    with pytest.raises(visa.VisaError) as ei:
        fn(*a, **k)
    return ei.value.code


# ---- accepted shapes ------------------------------------------------------------------------

@pytest.mark.parametrize("role,scopes", [
    ("owner", {"hq:approve", "hq:chat", "hq:read"}), ("staff", {"hq:chat", "hq:read"}), ("viewer", {"hq:read"})])
def test_tenant_token_role_from_scope(verifier, issuer, role, scopes):
    t = verifier.verify_tenant_token(issuer.tenant_token(role))
    assert (t.role, set(t.scopes), t.sub, t.organization_id, t.client_id) == (role, scopes, SUB, ORG, CLIENT)


def test_registration_accepts_matching_pair_and_burns_both_jtis(verifier, issuer, tmp_path):
    store = Store(tmp_path / "state.db")
    consume = lambda ns, jti, exp: store.consume_jti(ns, jti, token_exp=exp, now=NOW)  # noqa: E731
    at, idt = issuer.tenant_token("owner"), issuer.id_token()
    tt, it = verifier.verify_registration(at, idt, expected_nonce=NONCE, consume_jti=consume)
    assert tt.role == "owner" and it.sub == SUB and it.email == "ayanda@example.test"
    assert code_of(verifier.verify_registration, at, idt, expected_nonce=NONCE, consume_jti=consume) == "replay"
    # A fresh tenant token with the same (already used) ID token is a replay too.
    assert code_of(verifier.verify_registration, issuer.tenant_token("owner"), idt,
                   expected_nonce=NONCE, consume_jti=consume) == "replay"


def test_id_token_with_typ_jwt_is_tolerated(verifier, issuer):
    it = verifier.verify_id_token(issuer.id_token(header={"alg": "ES384", "typ": "JWT", "kid": issuer.kid}),
                                  expected_sub=SUB, expected_nonce=NONCE)
    assert it.auth_time == NOW - 60


def test_unverified_email_is_not_reported(verifier, issuer):
    it = verifier.verify_id_token(issuer.id_token(email_verified=False), expected_sub=SUB, expected_nonce=NONCE)
    assert it.email is None


def test_clock_skew_is_tolerated_both_ways(jwks_path, issuer):
    v = visa.VisaVerifier(settings_for(jwks_path), audience=ORIGIN, clock=lambda: NOW + 295 + 29)
    v.verify_tenant_token(issuer.tenant_token())  # expired 29 s ago: within skew
    v2 = visa.VisaVerifier(settings_for(jwks_path), audience=ORIGIN, clock=lambda: NOW - 30)
    v2.verify_tenant_token(issuer.tenant_token(iat=NOW, exp=NOW + 300))  # issued 30 s ahead


# ---- F-2 / F-3 regressions ----------------------------------------------------------------

def test_F2_generic_organizations_resource_token_is_rejected_even_with_role_scopes(verifier, issuer):
    # The shape whose scope Logto did NOT filter by role (staff got approve). Valid signature, our
    # org, our client: still refused, by its audience.
    tok = issuer.tenant_token("owner", aud="urn:logto:resource:organizations", exp=NOW + 3595)
    assert code_of(verifier.verify_tenant_token, tok) == "aud_generic_org_token"


def test_F2_plain_organization_token_is_rejected(verifier, issuer):
    tok = issuer.tenant_token("owner", aud=f"urn:logto:organization:{ORG}", organization_id=DROP,
                              scope="hq-spike:read hq-spike:chat")
    assert code_of(verifier.verify_tenant_token, tok) == "aud_generic_org_token"


def test_F3_resource_token_without_organization_id_is_rejected(verifier, issuer):
    # Minted without organization_id it still carried the role's resource scopes (owner: approve).
    assert code_of(verifier.verify_tenant_token, issuer.tenant_token("owner", organization_id=DROP)) == "org_missing"


def test_F3_owner_of_another_org_minting_our_audience_is_rejected(verifier, issuer):
    # The role template is shared: an owner of org B can mint aud=origin-A with organization_id=B.
    assert code_of(verifier.verify_tenant_token, issuer.tenant_token("owner", organization_id=OTHER_ORG)) == "org"


@pytest.mark.parametrize("value", [None, "", 123, [ORG]])
def test_organization_id_wrong_type(verifier, issuer, value):
    assert code_of(verifier.verify_tenant_token, issuer.tenant_token(organization_id=value)) in ("org", "org_missing")


# ---- every other reject case ---------------------------------------------------------------

@pytest.mark.parametrize("over,code", [
    ({"aud": OTHER_ORIGIN}, "aud"),
    ({"aud": ORIGIN + "/"}, "aud"),
    ({"aud": [ORIGIN]}, "aud"),
    ({"aud": [ORIGIN, OTHER_ORIGIN]}, "aud"),
    ({"aud": DROP}, "aud"),
    ({"iss": "https://admin.visa.ourco.example/oidc"}, "iss"),
    ({"iss": ISSUER + "/"}, "iss"),
    ({"iss": DROP}, "iss"),
    ({"client_id": OTHER_CLIENT}, "client_id"),
    ({"client_id": DROP}, "client_id"),
    ({"exp": NOW - 31, "iat": NOW - 331}, "time"),
    ({"iat": NOW + 31, "exp": NOW + 331}, "time"),
    ({"nbf": NOW + 31}, "time"),
    ({"exp": NOW + 3600, "iat": NOW}, "lifetime"),
    ({"exp": NOW, "iat": NOW}, "lifetime"),
    ({"iat": DROP}, "claims"),
    ({"exp": DROP}, "claims"),
    ({"exp": "9999999999"}, "claims"),
    ({"iat": True}, "claims"),
    ({"jti": DROP}, "claims"),
    ({"sub": DROP}, "claims"),
    ({"sub": ""}, "claims"),
    ({"scope": DROP}, "scope"),
    ({"scope": ""}, "scope"),
    ({"scope": "hq:approve"}, "scope"),
    ({"scope": "hq:approve hq:read"}, "scope"),
    ({"scope": "hq:chat"}, "scope"),
    ({"scope": "hq:read openid"}, "scope"),
    ({"scope": "hq:approve hq:chat hq:read hq:admin"}, "scope"),
    ({"scope": "hq-spike:read hq-spike:chat"}, "scope"),
])
def test_tenant_token_rejects(verifier, issuer, over, code):
    assert code_of(verifier.verify_tenant_token, issuer.tenant_token("owner", **over)) == code


@pytest.mark.parametrize("header,code", [
    ({"alg": "ES256", "typ": "at+jwt", "kid": "fake-kid-0001"}, "alg"),
    ({"alg": "none", "typ": "at+jwt", "kid": "fake-kid-0001"}, "alg"),
    ({"alg": "HS384", "typ": "at+jwt", "kid": "fake-kid-0001"}, "alg"),
    ({"typ": "at+jwt", "kid": "fake-kid-0001"}, "alg"),
    ({"alg": "ES384", "kid": "fake-kid-0001"}, "typ"),
    ({"alg": "ES384", "typ": "JWT", "kid": "fake-kid-0001"}, "typ"),
    ({"alg": "ES384", "typ": "at+jwt"}, "header"),
    ({"alg": "ES384", "typ": "at+jwt", "kid": "fake-kid-0001", "jku": "https://evil.test/jwks"}, "header"),
    ({"alg": "ES384", "typ": "at+jwt", "kid": "fake-kid-0001", "jwk": {"kty": "EC"}}, "header"),
    ({"alg": "ES384", "typ": "at+jwt", "kid": "fake-kid-0001", "crit": ["exp"]}, "header"),
])
def test_tenant_token_header_rejects(verifier, issuer, header, code):
    assert code_of(verifier.verify_tenant_token, issuer.tenant_token(header=header)) == code


def test_id_token_cannot_pose_as_tenant_token_and_vice_versa(verifier, issuer):
    assert code_of(verifier.verify_tenant_token, issuer.id_token()) == "typ"
    assert code_of(verifier.verify_id_token, issuer.tenant_token(), expected_sub=SUB, expected_nonce=NONCE) == "typ"


def test_tampered_payload_and_foreign_signer_fail_signature(verifier, issuer):
    good = issuer.tenant_token("staff")
    h, _b, s = good.split(".")
    forged_body = b64json({**json.loads(base64.urlsafe_b64decode(_b + "==")), "scope": "hq:approve hq:chat hq:read"})
    assert code_of(verifier.verify_tenant_token, f"{h}.{forged_body}.{s}") == "signature"
    attacker = FakeIssuer(kid=issuer.kid)  # same kid, different key
    assert code_of(verifier.verify_tenant_token, attacker.tenant_token("owner")) == "signature"


def test_signature_encoding_rejects(verifier, issuer):
    h, b, s = issuer.tenant_token().split(".")
    raw = base64.urlsafe_b64decode(s + "==")
    assert code_of(verifier.verify_tenant_token, f"{h}.{b}.{b64(raw[:-1])}") == "signature"
    assert code_of(verifier.verify_tenant_token, f"{h}.{b}.{b64(bytes(96))}") == "signature"
    # The same r,s signed over SHA-256 (an ES384 key used as "ES256"-hash) is not accepted.
    sha256_sig = issuer.sign({"alg": "ES384", "typ": "at+jwt", "kid": issuer.kid},
                             json.loads(base64.urlsafe_b64decode(b + "==")), hash_alg=hashes.SHA256())
    assert code_of(verifier.verify_tenant_token, sha256_sig) == "signature"


@pytest.mark.parametrize("token", [None, 42, "", "a.b", "a.b.c.d", "x" * 9000, "e30.e30.@@@", "W10.e30.AAAA"])
def test_malformed_tokens(verifier, token):
    assert code_of(verifier.verify_tenant_token, token) in ("malformed",)


# ---- ID token -------------------------------------------------------------------------------

@pytest.mark.parametrize("over,code", [
    ({"aud": OTHER_CLIENT}, "aud"),
    ({"aud": [CLIENT]}, "aud"),
    ({"aud": ORIGIN}, "aud"),
    ({"azp": OTHER_CLIENT}, "aud"),
    ({"iss": "https://admin.visa.ourco.example/oidc"}, "iss"),
    ({"sub": "someone-else-00000001"}, "sub_mismatch"),
    ({"nonce": DROP}, "nonce"),
    ({"nonce": visa.registration_nonce(b"\x01" * 32, "jkt-of-ANOTHER-key")}, "nonce"),
    ({"auth_time": DROP}, "claims"),
    ({"auth_time": NOW - 301}, "auth_stale"),
    ({"auth_time": NOW + 31}, "auth_time"),
    ({"exp": NOW - 31, "iat": NOW - 3000}, "time"),
    ({"exp": NOW + 7200, "iat": NOW}, "lifetime"),
])
def test_id_token_rejects(verifier, issuer, over, code):
    assert code_of(verifier.verify_id_token, issuer.id_token(**over), expected_sub=SUB, expected_nonce=NONCE) == code


def test_owner_auth_max_age_from_config(jwks_path, issuer):
    v = visa.VisaVerifier(settings_for(jwks_path, owner_auth_max_age_s=600), audience=ORIGIN, clock=lambda: NOW)
    v.verify_id_token(issuer.id_token(auth_time=NOW - 590), expected_sub=SUB, expected_nonce=NONCE)
    assert code_of(v.verify_id_token, issuer.id_token(auth_time=NOW - 601),
                   expected_sub=SUB, expected_nonce=NONCE) == "auth_stale"


def test_registration_rejects_stale_sign_in_for_every_role(verifier, issuer):
    for role in visa.ROLES:
        assert code_of(verifier.verify_registration, issuer.tenant_token(role), issuer.id_token(auth_time=NOW - 900),
                       expected_nonce=NONCE) == "auth_stale"


def test_registration_rejects_tokens_from_two_users(verifier, issuer):
    assert code_of(verifier.verify_registration, issuer.tenant_token(sub="mallory000000000001"), issuer.id_token(),
                   expected_nonce=NONCE) == "sub_mismatch"


def test_empty_expected_nonce_never_matches(verifier, issuer):
    assert code_of(verifier.verify_id_token, issuer.id_token(nonce=""), expected_sub=SUB, expected_nonce="") == "nonce"


# ---- JWKS file ------------------------------------------------------------------------------

def test_unknown_kid_fails_closed_with_refresh_hint(verifier):
    rotated = FakeIssuer(kid="rotated-kid-0002")
    with pytest.raises(visa.VisaError) as ei:
        verifier.verify_tenant_token(rotated.tenant_token())
    assert ei.value.code == "kid_unknown"
    assert "tenant-visa-jwks" in str(ei.value) and "rotated-kid-" in str(ei.value)


def test_refreshed_file_is_picked_up_without_restart(verifier, jwks_path, issuer):
    rotated = FakeIssuer(kid="rotated-kid-0002")
    assert code_of(verifier.verify_tenant_token, rotated.tenant_token()) == "kid_unknown"
    write_jwks(jwks_path, issuer, rotated)
    assert verifier.verify_tenant_token(rotated.tenant_token()).role == "owner"
    write_jwks(jwks_path, rotated)  # old key retired by ops
    assert code_of(verifier.verify_tenant_token, issuer.tenant_token()) == "kid_unknown"


def test_missing_and_writable_files_fail_closed(tmp_path, issuer):
    v = visa.VisaVerifier(settings_for(tmp_path / "nope.json"), audience=ORIGIN, clock=lambda: NOW)
    assert code_of(v.verify_tenant_token, issuer.tenant_token()) == "jwks_missing"
    p = write_jwks(tmp_path / "w.json", issuer, mode=0o666)
    v = visa.VisaVerifier(settings_for(p), audience=ORIGIN, clock=lambda: NOW)
    assert code_of(v.verify_tenant_token, issuer.tenant_token()) == "jwks_writable"


def test_jwks_with_private_member_is_refused(tmp_path, issuer):
    jwk = issuer.jwk()
    jwk["d"] = b64(issuer.key.private_numbers().private_value.to_bytes(48, "big"))
    p = tmp_path / "j.json"
    p.write_text(json.dumps({"keys": [jwk]}))
    os.chmod(p, 0o644)
    v = visa.VisaVerifier(settings_for(p), audience=ORIGIN, clock=lambda: NOW)
    assert code_of(v.verify_tenant_token, issuer.tenant_token()) == "jwks_private_key"


def test_non_p384_key_in_file_is_skipped_and_named(tmp_path, issuer):
    p256 = FakeIssuer(kid="p256-kid", curve=ec.SECP256R1())
    p = write_jwks(tmp_path / "j.json", issuer, p256, extra=[{"kty": "RSA", "kid": "rsa-kid", "n": "AQAB", "e": "AQAB"}])
    v = visa.VisaVerifier(settings_for(p), audience=ORIGIN, clock=lambda: NOW)
    assert v.verify_tenant_token(issuer.tenant_token()).role == "owner"
    tok = p256.sign({"alg": "ES384", "typ": "at+jwt", "kid": "p256-kid"}, {"sub": SUB})
    assert code_of(v.verify_tenant_token, tok) == "kid_unsupported"


@pytest.mark.parametrize("doc", [
    b"not json", b"{}", b'{"keys": []}', b'{"keys": [{"kty": "EC", "crv": "P-384"}]}',
    json.dumps({"keys": [{"kty": "RSA", "kid": "r", "n": "AQAB", "e": "AQAB"}]}).encode(),
])
def test_bad_jwks_documents(tmp_path, doc):
    with pytest.raises(visa.VisaError):
        visa.parse_jwks(doc)


def test_duplicate_kid_and_off_curve_point_refused(issuer):
    jwk = issuer.jwk()
    with pytest.raises(visa.VisaError):
        visa.parse_jwks(json.dumps({"keys": [jwk, jwk]}).encode())
    bad = dict(jwk, y=b64(bytes(48)))
    with pytest.raises(visa.VisaError) as ei:
        visa.parse_jwks(json.dumps({"keys": [bad]}).encode())
    assert ei.value.code == "jwks_invalid"


def test_live_jwks_shape_parses():
    # Exact public key shape Visa 1.45.0 publishes (members and sizes; values are a fresh fake key).
    jwk = FakeIssuer(kid="vtEmUV-kOtNiaNn8VUOiU_dAqpd_4-4ejAWzeQuT-bE").jwk()
    keys, skipped = visa.parse_jwks(json.dumps({"keys": [jwk]}).encode())
    assert list(keys) == ["vtEmUV-kOtNiaNn8VUOiU_dAqpd_4-4ejAWzeQuT-bE"] and not skipped


# ---- settings -------------------------------------------------------------------------------

def test_visa_is_off_by_default(hermes_home):
    s = config.load_settings()
    assert s.visa.enabled is False and not s.visa.usable
    assert not [f for f in config.config_findings(s, profiles={}) if f.code.startswith("visa")]
    with pytest.raises(visa.VisaError) as ei:
        visa.VisaVerifier(s.visa, audience=ORIGIN)
    assert ei.value.code == "disabled"


def test_relative_jwks_path_resolves_under_hermes_root(hermes_home):
    s = visa.load_visa_settings({"enabled": True, "client_id": CLIENT, "organization_id": ORG})
    assert s.usable and s.jwks_path == hermes_home / "hq" / "visa-jwks.json"
    assert s.issuer == visa.DEFAULT_ISSUER and s.owner_auth_max_age_s == 300 and s.membership_recheck_s == 86400


@pytest.mark.parametrize("block,code", [
    ({"client_secret": "x"}, "visa_secret_in_config"),
    ({"management_api": {"id": "x"}}, "visa_secret_in_config"),
    ({"m2m_app_id": "x"}, "visa_secret_in_config"),
    ({"refresh_token": "x"}, "visa_secret_in_config"),
    ({"resource": ORIGIN}, "visa_unknown_key"),
    ({"issuer": "http://visa.ourco.example/oidc"}, "visa_issuer_invalid"),
    ({"issuer": "https://admin.visa.ourco.example/oidc"}, "visa_issuer_invalid"),
    ({"issuer": "https://visa.ourco.example/oidc/"}, "visa_issuer_invalid"),
    ({"client_id": "short"}, "visa_client_id_invalid"),
    ({"organization_id": None}, "visa_organization_id_invalid"),
    ({"organization_id": "../../etc"}, "visa_organization_id_invalid"),
    ({"owner_auth_max_age_s": 3600}, "visa_owner_auth_max_age_s_invalid"),
    ({"owner_auth_max_age_s": True}, "visa_owner_auth_max_age_s_invalid"),
    ({"membership_recheck_s": 172800}, "visa_membership_recheck_s_invalid"),
    ({"jwks_path": ""}, "visa_jwks_path_invalid"),
])
def test_invalid_visa_block_is_an_error(hermes_home, block, code):
    base = {"enabled": True, "client_id": CLIENT, "organization_id": ORG}
    s = visa.load_visa_settings({**base, **block})
    assert code in {f.code for f in s.findings if f.level == "error"} and not s.usable


def test_secret_in_disabled_block_is_still_an_error(hermes_home):
    # SR-39: the doctor fails on a credential in tenant config, enabled or not.
    s = visa.load_visa_settings({"enabled": False, "client_secret": "x"})
    assert [f.code for f in s.findings] == ["visa_secret_in_config"]


def test_config_findings_surface_visa(hermes_home):
    from conftest import GOOD_CONFIG, write_config
    write_config(hermes_home, GOOD_CONFIG.replace(
        "hq:\n", f"hq:\n  visa:\n    enabled: true\n    client_id: {CLIENT}\n    organization_id: {ORG}\n"))
    findings = config.config_findings(config.load_settings(), profiles={})
    missing = [f for f in findings if f.code == "jwks_missing"]
    assert missing and missing[0].level == "warn" and "tenant-visa-jwks" in missing[0].message
    write_config(hermes_home, GOOD_CONFIG.replace("hq:\n", "hq:\n  visa:\n    enabled: true\n    client_secret: x\n"))
    findings = config.config_findings(config.load_settings(), profiles={})
    assert config.has_errors(findings) and "visa_secret_in_config" in {f.code for f in findings}


def test_verifier_end_to_end_from_config(hermes_home, issuer):
    from conftest import ORIGIN as CONF_ORIGIN
    from conftest import GOOD_CONFIG, write_config
    write_jwks(hermes_home / "hq" / "visa-jwks.json", issuer)
    write_config(hermes_home, GOOD_CONFIG.replace(
        "hq:\n", f"hq:\n  visa:\n    enabled: true\n    issuer: {ISSUER}\n    client_id: {CLIENT}\n"
                 f"    organization_id: {ORG}\n"))
    s = config.load_settings()
    assert not [f for f in config.config_findings(s, profiles={}) if f.code.startswith(("visa", "jwks"))]
    v = visa.VisaVerifier(s.visa, audience=s.public_origin, clock=lambda: NOW)
    assert v.verify_tenant_token(issuer.tenant_token("viewer", aud=CONF_ORIGIN)).role == "viewer"
    assert code_of(v.verify_tenant_token, issuer.tenant_token("viewer")) == "aud"  # ORIGIN != hq.test


# ---- binding helpers ------------------------------------------------------------------------

def test_ath_and_registration_nonce():
    assert visa.ath("a.b.c") == b64(hashlib.sha256(b"a.b.c").digest())
    c = bytes(range(32))
    assert visa.registration_nonce(c, "jkt") == b64(hashlib.sha256(b"hq-visa-reg-v1" + c + b"jkt").digest())
    assert visa.registration_nonce(c, "jkt") != visa.registration_nonce(c, "jkt2")
    with pytest.raises(ValueError):
        visa.registration_nonce(b"short", "jkt")


def test_error_messages_never_echo_token_material(verifier, issuer):
    tok = issuer.tenant_token(aud=OTHER_ORIGIN)
    with pytest.raises(visa.VisaError) as ei:
        verifier.verify_tenant_token(tok)
    msg = str(ei.value)
    assert all(part not in msg for part in tok.split(".")) and OTHER_ORIGIN not in msg and SUB not in msg
