from __future__ import annotations

import base64
import json

import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from hqclient import DEVICE_HEADER, DeviceClient, b64url, b64url_json

from hermes_hq_connector import constants, jws

ORIGIN = "https://hq.test"


def test_header_constants_match_the_edge_allowlist_bytes():
    # The Caddy allowlist (addendum-1, 00-hq-allowlist.caddy) matches these exact prefixes.
    assert constants.DEVICE_HEADER_B64 == "eyJhbGciOiJFUzI1NiIsInR5cCI6ImhxLWRldmljZStqd3QifQ"
    assert constants.PAIR_HEADER_B64 == "eyJhbGciOiJFUzI1NiIsInR5cCI6ImhxLXBhaXIrand0In0"
    assert json.loads(base64.urlsafe_b64decode(constants.DEVICE_HEADER_B64 + "==")) == DEVICE_HEADER


def _parse(token):
    return jws.parse_compact(token, header_b64=constants.DEVICE_HEADER_B64)


def test_roundtrip_verifies():
    c = DeviceClient(ORIGIN)
    c.device_id = "d_abc"
    parsed = _parse(c.device_token())
    key = jws.device_key_from_jwk(c.jwk)
    assert jws.verify_es256(key.public_key, parsed)
    assert parsed.payload["sub"] == "d_abc"


@pytest.mark.parametrize("header", [
    {"typ": "hq-device+jwt", "alg": "ES256"},  # reordered
    {"alg": "ES256", "typ": "hq-device+jwt", "kid": "x"},  # extra member
    {"alg": "none", "typ": "hq-device+jwt"},
    {"alg": "HS256", "typ": "hq-device+jwt"},
    {"alg": "ES256", "typ": "hq-pair+jwt"},
])
def test_any_other_header_is_rejected(header):
    c = DeviceClient(ORIGIN)
    c.device_id = "d_abc"
    with pytest.raises(jws.JwsError):
        _parse(c.device_token(header=header))


def test_header_with_whitespace_is_rejected():
    c = DeviceClient(ORIGIN)
    seg = b64url(b'{"alg": "ES256", "typ": "hq-device+jwt"}')
    token = c.compact(None, {"sub": "d", "aud": ORIGIN, "iat": 1, "exp": 2, "jti": "x" * 16}, header_segment=seg)
    with pytest.raises(jws.JwsError):
        _parse(token)


def test_der_signature_and_wrong_lengths_rejected():
    c = DeviceClient(ORIGIN)
    c.device_id = "d_abc"
    head, body, _sig = c.device_token().split(".")
    from cryptography.hazmat.primitives import hashes
    der = c.key.sign(f"{head}.{body}".encode(), ec.ECDSA(hashes.SHA256()))
    for bad in (b64url(der), "A" * 85, "A" * 87, "A" * 86 + "="):
        with pytest.raises(jws.JwsError):
            _parse(f"{head}.{body}.{bad}")
    with pytest.raises(jws.JwsError):
        _parse(f"{head}.{body}")
    with pytest.raises(jws.JwsError):
        _parse(f"{head}.{'A' * 1001}.{'A' * 86}")
    with pytest.raises(jws.JwsError):
        _parse(f"{head}.{b64url_json([1, 2, 3, 4, 5, 6, 7, 8])}.{'A' * 86}")


def test_signature_by_another_key_fails():
    c, other = DeviceClient(ORIGIN), DeviceClient(ORIGIN)
    c.device_id = "d_abc"
    parsed = _parse(c.device_token(key=other.key))
    assert not jws.verify_es256(jws.device_key_from_jwk(c.jwk).public_key, parsed)


def test_tampered_payload_fails():
    c = DeviceClient(ORIGIN)
    c.device_id = "d_abc"
    head, _body, sig = c.device_token().split(".")
    body = b64url_json({"sub": "d_other", "aud": ORIGIN, "iat": 1, "exp": 2, "jti": "x" * 16})
    assert not jws.verify_es256(jws.device_key_from_jwk(c.jwk).public_key, _parse(f"{head}.{body}.{sig}"))


def test_jwk_validation():
    c = DeviceClient(ORIGIN)
    good = c.jwk
    key = jws.device_key_from_jwk(good)
    assert len(key.sec1) == 65 and key.sec1[0] == 4
    assert len(key.thumbprint) == 43
    with pytest.raises(jws.JwsError):
        jws.device_key_from_jwk(dict(good, d="secret"))  # private key material
    with pytest.raises(jws.JwsError):
        jws.device_key_from_jwk(dict(good, crv="P-384"))
    with pytest.raises(jws.JwsError):
        jws.device_key_from_jwk(dict(good, kty="RSA"))
    with pytest.raises(jws.JwsError):
        jws.device_key_from_jwk(dict(good, y=good["x"]))  # off-curve point
    with pytest.raises(jws.JwsError):
        jws.device_key_from_jwk("not a dict")


def test_thumbprint_matches_rfc7638_shape():
    c = DeviceClient(ORIGIN)
    import hashlib
    j = c.jwk
    canonical = f'{{"crv":"P-256","kty":"EC","x":"{j["x"]}","y":"{j["y"]}"}}'
    assert jws.device_key_from_jwk(j).thumbprint == b64url(hashlib.sha256(canonical.encode()).digest())


def test_strict_base64url():
    for bad in ("ab+c", "ab/c", "abc=", "a"):
        with pytest.raises(jws.JwsError):
            jws.b64url_decode(bad)
