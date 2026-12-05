from __future__ import annotations

import os
import sqlite3
import stat
import time

import pytest
from conftest import audit_text
from hqclient import DeviceClient

from hermes_hq_connector.constants import PAIR_MAX_FAILURES
from hermes_hq_connector.jws import device_key_from_jwk
from hermes_hq_connector.pairing import pairing_uri, qr_matrix, render_qr_terminal
from hermes_hq_connector.provider import TokenRejected
from hermes_hq_connector.store import RedeemError

ORIGIN = "https://hq.test"


def _redeem(provider, store, token):
    claims = provider.parse_pair_token(token)
    return store.redeem(pairing_id=claims.pairing_id, key=claims.key, reported_name=claims.name,
                        mac_ok=claims.mac_ok)


def test_pairing_secret_strength_and_ttl(store):
    new = store.create_pairing()
    import base64
    assert len(base64.urlsafe_b64decode(new.secret + "=")) * 8 >= 128
    assert len(new.short_code) * 5 >= 40
    assert new.pairing.expires_at - new.pairing.created_at <= 300
    with pytest.raises(ValueError):
        store.create_pairing(ttl_s=301)
    with pytest.raises(ValueError):
        store.create_pairing(ttl_s=10)


def test_qr_uri_shape(store):
    new = store.create_pairing(profile="linus")
    uri = pairing_uri(ORIGIN, new)
    assert uri == f"hq-pair:v1?b=https%3A%2F%2Fhq.test&id={new.pairing.id}&s={new.secret}&p=linus"
    # Strip the random id/secret first: a random base64url secret can spell "key" (flaked once in CI).
    fixed = uri.replace(new.pairing.id, "").replace(new.secret, "")
    assert "password" not in fixed.lower() and "key" not in fixed.lower().replace("hq-pair", "")


def test_terminal_qr_roundtrips_the_matrix():
    text = "hq-pair:v1?b=https%3A%2F%2Fhq.ourhost.example&id=ABCD2345&s=" + "A" * 43
    grid = qr_matrix(text)
    rendered = render_qr_terminal(text, border=0).splitlines()
    size = len(grid)
    decoded = [[False] * size for _ in range(size)]
    for row_i, line in enumerate(rendered):
        for x, ch in enumerate(line):
            top_dark = ch in (" ", "\u2584")
            bottom_dark = ch in (" ", "\u2580")
            decoded[2 * row_i][x] = top_dark
            if 2 * row_i + 1 < size:
                decoded[2 * row_i + 1][x] = bottom_dark
    assert decoded == grid
    assert size >= 21 and (size - 17) % 4 == 0  # a valid QR version


def test_redeem_with_qr_secret(provider, store):
    c = DeviceClient(ORIGIN)
    new = store.create_pairing(label="Kuda S26")
    device, pairing = _redeem(provider, store, c.pair_token(pairing_id=new.pairing.id, secret=new.secret))
    assert device.status == "pending" and device.label == "Kuda S26" and device.reported_name == "Test Phone"
    assert device.key.x == c.jwk["x"]
    assert pairing.state == "redeemed" and pairing.device_id == device.id


def test_redeem_with_manual_code_any_case(provider, store):
    c = DeviceClient(ORIGIN)
    new = store.create_pairing(require_confirm=False)
    code = new.manual_code.split("-", 1)[1].lower()  # "xxxxx-xxxxx", lower-cased by the user
    device, _ = _redeem(provider, store, c.pair_token(pairing_id=new.pairing.id, short_code=code))
    assert device.status == "active"


def test_single_use(provider, store):
    new = store.create_pairing()
    c1, c2 = DeviceClient(ORIGIN), DeviceClient(ORIGIN)
    _redeem(provider, store, c1.pair_token(pairing_id=new.pairing.id, secret=new.secret))
    with pytest.raises(RedeemError) as e:
        _redeem(provider, store, c2.pair_token(pairing_id=new.pairing.id, secret=new.secret))
    assert (e.value.code, e.value.status) == ("pairing_unavailable", 410)


def test_expired_pairing(provider, store):
    new = store.create_pairing(ttl_s=30, now=int(time.time()) - 31)
    c = DeviceClient(ORIGIN)
    with pytest.raises(RedeemError) as e:
        _redeem(provider, store, c.pair_token(pairing_id=new.pairing.id, secret=new.secret))
    assert e.value.status == 410


def test_five_bad_macs_invalidate(provider, store):
    new = store.create_pairing()
    c = DeviceClient(ORIGIN)
    for i in range(PAIR_MAX_FAILURES):
        with pytest.raises(RedeemError) as e:
            _redeem(provider, store, c.pair_token(pairing_id=new.pairing.id, short_code="0000000000"))
        assert e.value.code == "bad_mac"
    assert store.get_pairing(new.pairing.id).state == "invalidated"
    with pytest.raises(RedeemError) as e:  # even the right secret is useless now
        _redeem(provider, store, c.pair_token(pairing_id=new.pairing.id, secret=new.secret))
    assert e.value.code == "pairing_unavailable"


def test_pubkey_is_bound_by_the_mac(provider, store):
    """A MAC made for key A cannot be reused with key B (stolen-QR relay)."""
    new = store.create_pairing()
    victim, attacker = DeviceClient(ORIGIN), DeviceClient(ORIGIN)
    token = attacker.pair_token(pairing_id=new.pairing.id, secret=new.secret, mac_sec1=victim.sec1)
    with pytest.raises(RedeemError) as e:
        _redeem(provider, store, token)
    assert e.value.code == "bad_mac"


def test_jwk_must_be_the_signing_key(provider, store):
    new = store.create_pairing()
    a, b = DeviceClient(ORIGIN), DeviceClient(ORIGIN)
    token = a.pair_token(pairing_id=new.pairing.id, secret=new.secret, jwk=b.jwk)
    with pytest.raises(TokenRejected) as e:
        provider.parse_pair_token(token)
    assert e.value.reason == "bad_signature"


@pytest.mark.parametrize("kwargs,reason", [
    ({"aud": "https://ai.test"}, "bad_aud"),
    ({"lifetime": 61}, "lifetime"),
    ({"name": ""}, "bad_name"),
    ({"name": "x" * 65}, "bad_name"),
    ({"name": "bad\nname"}, "bad_name"),
    # B2: the name is validated, never transformed, and the MAC covers it as sent.
    ({"name": " Kuda"}, "bad_name"),                    # untrimmed (ASCII space)
    ({"name": "Kuda\u00a0"}, "bad_name"),               # untrimmed (NBSP: Java trim() keeps it)
    ({"name": "Kuda\t"}, "bad_name"),                   # untrimmed C0
    ({"name": "Ku\x00da"}, "bad_name"),                 # C0 control (NUL)
    ({"name": "Ku\x1bda"}, "bad_name"),                 # C0 control (ESC: terminal escapes)
    ({"name": "Ku\x7fda"}, "bad_name"),                 # DEL
    ({"name": "Ku\u0085da"}, "bad_name"),               # C1 control (NEL)
    ({"name": "Ku\u009bda"}, "bad_name"),               # C1 control (CSI)
    ({"name": "Kuda \u202eenohp"}, "bad_name"),         # bidi: RLO
    ({"name": "\u2066Kuda\u2069"}, "bad_name"),         # bidi: isolates
    ({"name": "Ku\u200fda"}, "bad_name"),               # bidi: RLM
    ({"name": "Ku\u200bda"}, "bad_name"),               # zero-width space
    ({"name": "Ku\u200dda"}, "bad_name"),               # zero-width joiner
    ({"name": "\ufeffKuda"}, "bad_name"),               # BOM / ZWNBSP
    ({"name": "Ku\u2028da"}, "bad_name"),               # Zl line separator
    ({"name": "Ku\u2029da"}, "bad_name"),               # Zp paragraph separator
    ({"name": "Cafe\u0301"}, "bad_name"),               # not NFC (decomposed e + acute)
    ({"name": "\u00e9" * 65}, "bad_name"),              # 65 code points
    ({"name": "\U0001f4f1" * 33}, "bad_name"),           # 33 cp but 132 UTF-8 bytes (> 128)
    ({"name": 42, "mac": "A" * 43}, "bad_name"),        # not a string
    ({"mac": "short"}, "bad_mac_format"),
])
def test_pair_token_checks(provider, store, kwargs, reason):
    new = store.create_pairing()
    c = DeviceClient(ORIGIN)
    with pytest.raises(TokenRejected) as e:
        provider.parse_pair_token(c.pair_token(pairing_id=new.pairing.id, secret=new.secret, **kwargs))
    assert e.value.reason == reason


def test_key_cannot_be_registered_twice(provider, store):
    c = DeviceClient(ORIGIN)
    first, second = store.create_pairing(), store.create_pairing()
    _redeem(provider, store, c.pair_token(pairing_id=first.pairing.id, secret=first.secret))
    with pytest.raises(RedeemError) as e:
        _redeem(provider, store, c.pair_token(pairing_id=second.pairing.id, secret=second.secret))
    assert (e.value.code, e.value.status) == ("key_already_registered", 409)


def test_token_kinds_do_not_cross(provider, store, client, paired):
    new = store.create_pairing()
    pair = DeviceClient(ORIGIN).pair_token(pairing_id=new.pairing.id, secret=new.secret)
    assert provider.verify_session(access_token=pair) is None  # a pair token is never a session
    assert provider.verify_token(token=client.device_token()) is None  # a device token is never a pair proof
    principal = provider.verify_token(token=pair)
    assert principal.provider == "hq-device" and principal.scopes == ("hq-pair",)


def test_confirmation(store, provider):
    c = DeviceClient(ORIGIN)
    new = store.create_pairing()
    device, _ = _redeem(provider, store, c.pair_token(pairing_id=new.pairing.id, secret=new.secret))
    denied = store.confirm_device(device.id, approve=False, by="cli")
    assert denied.status == "revoked" and denied.revoked_by == "cli"
    with pytest.raises(ValueError):
        store.confirm_device(device.id, approve=True, by="cli")


def test_confirmation_window(store, provider):
    c = DeviceClient(ORIGIN)
    new = store.create_pairing()
    device, _ = _redeem(provider, store, c.pair_token(pairing_id=new.pairing.id, secret=new.secret))
    late = store.confirm_device(device.id, approve=True, by="cli", now=int(time.time()) + 301)
    assert late.status == "revoked"


def test_secrets_are_wiped_and_files_private(provider, store, hermes_home):
    used, expired, cancelled = (store.create_pairing() for _ in range(3))
    _redeem(provider, store, DeviceClient(ORIGIN).pair_token(pairing_id=used.pairing.id, secret=used.secret))
    store.cancel_pairing(cancelled.pairing.id)
    store.create_pairing(now=int(time.time()) + 400)  # triggers the sweep with expired.expires_at in the past
    db = hermes_home / "hq" / "hq.db"
    conn = sqlite3.connect(db)
    rows = dict(conn.execute("SELECT id, secret FROM pairings").fetchall())
    conn.close()
    assert rows[used.pairing.id] is None and rows[cancelled.pairing.id] is None and rows[expired.pairing.id] is None
    assert stat.S_IMODE(os.stat(db.parent).st_mode) == 0o700
    assert stat.S_IMODE(os.stat(db).st_mode) == 0o600


def test_no_secret_in_audit(provider, store, hermes_home):
    from hermes_hq_connector import audit
    new = store.create_pairing()
    audit.audit("pairing_created", pairing_id=new.pairing.id, secret=new.secret, mac="m", token="t")
    text = audit_text(hermes_home)
    assert new.pairing.id in text and new.secret not in text and '"token"' not in text and '"mac"' not in text


def test_device_key_helper():
    c = DeviceClient(ORIGIN)
    assert device_key_from_jwk(c.jwk).sec1 == c.sec1


@pytest.mark.parametrize("name", ["Kuda S26", "Caf\u00e9 phone", "\u4e2d\u6587\u624b\u673a",
                                  "\U0001f4f1" * 32, "x" * 64, "a b"])
def test_valid_names_redeem_with_mac_over_exact_bytes(provider, store, name):
    """NFC, trimmed, printable names up to 64 code points / 128 bytes pass, and the server keeps
    the claim byte-for-byte (the MAC is computed over exactly what the client sent)."""
    new = store.create_pairing()
    c = DeviceClient(ORIGIN)
    claims = provider.parse_pair_token(c.pair_token(pairing_id=new.pairing.id, secret=new.secret, name=name))
    assert claims.name == name
    device, _ = _redeem(provider, store,
                        DeviceClient(ORIGIN).pair_token(pairing_id=new.pairing.id, secret=new.secret, name=name))
    assert device.reported_name == name


def test_name_rules_unit():
    from hermes_hq_connector.names import name_problem
    assert name_problem("Kuda") == ""
    assert name_problem("") == "length"
    assert name_problem(" Kuda") == "untrimmed"
    assert name_problem("Cafe\u0301") == "not_nfc"
    assert name_problem("a\u202eb") == "control_or_format_char"
    assert name_problem("\ud800") == "control_or_format_char"  # lone surrogate (Cs)
    assert name_problem("\U0001f4f1" * 33) == "utf8_length"
    assert name_problem(None) == "not_a_string"
    # Security R-1: default-ignorables, braille blank, private use and unassigned are rejected.
    for c in ("\u3164", "\u115f", "\u034f", "\ufe0f", "\U000e0100", "\u2800", "\ue000", "\U000f0000", "\U0010ffff",
              "\u0378"):
        assert name_problem(f"a{c}b") == "control_or_format_char", hex(ord(c))
    # Still accepted: NBSP inside, RTL script, accents, emoji.
    for ok in ("Kuda\u00a0S26", "\u05d8\u05dc\u05e4\u05d5\u05df", "T\u00e9l\u00e9phone", "\U0001f4f1 phone"):
        assert name_problem(ok) == "", ok
