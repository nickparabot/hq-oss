"""Payload, credentials, OAuth and the FCM sender, against the fake Google endpoint."""

from __future__ import annotations

import json
import os

import pytest

from hq_relay.config import Config, ConfigError
from hq_relay.credentials import load_service_account
from hq_relay.googleauth import FCM_SCOPE, TokenError, TokenSource
from hq_relay.http import http_request
from hq_relay.providers import (
    ApnsProvider,
    FcmProvider,
    Outcome,
    ProviderUnavailable,
    PushProvider,
    fcm_message,
    push_data,
)

from .conftest import PROJECT, fcm_token, service_account_doc

# -- payload (SR-14, AC-39) -------------------------------------------------------------------


def test_push_data_is_exactly_v_b_e_p_as_strings():
    data = push_data("B" * 22, "evt_12345678", 1)
    assert list(data) == ["v", "b", "e", "p"]
    assert data == {"v": "1", "b": "B" * 22, "e": "evt_12345678", "p": "1"}
    assert all(isinstance(v, str) for v in data.values())
    with pytest.raises(ValueError):
        push_data("B" * 22, "evt_12345678", 2)


def test_fcm_message_is_data_only_and_small():
    data = push_data("B" * 22, "e" * 64, 0)
    msg = fcm_message(fcm_token(1), data, high_priority=False)
    assert set(msg) == {"message"}
    assert set(msg["message"]) == {"token", "data", "android"}
    assert msg["message"]["android"] == {"priority": "NORMAL", "ttl": "86400s"}
    assert fcm_message(fcm_token(1), data, True)["message"]["android"]["priority"] == "HIGH"
    blob = json.dumps(msg).lower()
    for word in ("notification", "title", "body", "analytics", "collapse", "image"):
        assert word not in blob
    # G7: well inside the 4 KB limit of both FCM and APNs (max-size ids).
    assert len(json.dumps(data, separators=(",", ":"))) < 200
    with pytest.raises(ValueError):
        fcm_message(fcm_token(1), {**data, "title": "x"}, True)


def test_providers_implement_the_interface():
    assert isinstance(ApnsProvider(), PushProvider)
    assert ApnsProvider().available is False
    with pytest.raises(NotImplementedError, match="I3"):
        ApnsProvider().send("a" * 64, push_data("B" * 22, "e" * 8, 0), False)


# -- credentials (SR-18) ----------------------------------------------------------------------


def _write(path, doc, mode=0o600):
    fd = os.open(path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, mode)
    with os.fdopen(fd, "w") as fh:
        json.dump(doc, fh) if not isinstance(doc, str) else fh.write(doc)
    os.chmod(path, mode)


def test_credentials_load_from_systemd_credentials_dir(account):
    assert account.project_id == PROJECT
    assert "PRIVATE" not in repr(account)


@pytest.mark.parametrize("mode", [0o640, 0o604, 0o644, 0o660])
def test_credentials_refuse_group_or_other_access(rsa_key, fake_google, creds_dir, mode):
    p = creds_dir / "sa.json"
    _write(p, service_account_doc(rsa_key, fake_google.url + "/token"), mode)
    with pytest.raises(ConfigError, match="must be 0600"):
        load_service_account(str(p), credentials_dir=str(creds_dir))


def test_credentials_owned_by_the_relay_user_must_be_0400(rsa_key, fake_google, tmp_path):
    """The container case (R-RELAY-1): a read-only file mount owned by the relay's own uid."""
    if os.geteuid() == 0:
        pytest.skip("running as root")
    p = tmp_path / "sa.json"
    _write(p, service_account_doc(rsa_key, fake_google.url + "/token"), 0o600)
    with pytest.raises(ConfigError, match="must be 0400"):
        load_service_account(str(p), credentials_dir="")
    os.chmod(p, 0o400)
    assert load_service_account(str(p), credentials_dir="").project_id == PROJECT


def test_credentials_owned_by_another_user_are_refused(rsa_key, fake_google, tmp_path, monkeypatch):
    p = tmp_path / "sa.json"
    _write(p, service_account_doc(rsa_key, fake_google.url + "/token"), 0o400)
    owner = p.stat().st_uid
    if owner == 0:
        pytest.skip("running as root")
    monkeypatch.setattr(os, "geteuid", lambda: owner + 1)  # the file now belongs to "someone else"
    with pytest.raises(ConfigError, match="owned by root or by the relay user"):
        load_service_account(str(p), credentials_dir="")


def test_credentials_refuse_symlink(sa_file, creds_dir):
    link = creds_dir / "link.json"
    link.symlink_to(sa_file)
    with pytest.raises(ConfigError, match="cannot open"):
        load_service_account(str(link), credentials_dir=str(creds_dir))


@pytest.mark.parametrize(
    "mutate, msg",
    [
        (lambda d: "not json", "not valid JSON"),
        (lambda d: {**d, "type": "authorized_user"}, "not a service-account"),
        (lambda d: {k: v for k, v in d.items() if k != "client_email"}, "no client_email"),
        (lambda d: {**d, "token_uri": "http://evil.example/token"}, "https"),
        (lambda d: {**d, "private_key": "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n"}, "does not parse"),
    ],
)
def test_credentials_errors_never_quote_the_file(rsa_key, fake_google, creds_dir, mutate, msg):
    doc = service_account_doc(rsa_key, fake_google.url + "/token")
    p = creds_dir / "sa.json"
    _write(p, mutate(doc))
    with pytest.raises(ConfigError, match=msg) as exc:
        load_service_account(str(p), credentials_dir=str(creds_dir))
    assert "BEGIN" not in str(exc.value) and "MII" not in str(exc.value)


def test_config_from_env_and_endpoint_rule():
    c = Config.from_env({"HQ_RELAY_DB": "/x/relay.db"})
    assert (c.host, c.port, c.fcm_endpoint, c.trust_proxy) == (
        "127.0.0.1", 8787, "https://fcm.googleapis.com", False
    )
    with pytest.raises(ConfigError):
        Config.from_env({})
    with pytest.raises(ConfigError, match="https"):
        Config.from_env({"HQ_RELAY_DB": "/x", "HQ_RELAY_FCM_ENDPOINT": "http://fcm.example"})
    assert Config.from_env(
        {"HQ_RELAY_DB": "/x", "HQ_RELAY_FCM_ENDPOINT": "http://127.0.0.1:9/"}
    ).fcm_endpoint == "http://127.0.0.1:9"


# -- OAuth -------------------------------------------------------------------------------------


def test_assertion_is_rs256_scoped_to_fcm_and_cached(account, fake_google):
    now = [1_800_000_000.0]
    src = TokenSource(account, clock=lambda: now[0])
    t1 = src.get()
    t2 = src.get()
    assert t1 == t2 and len(fake_google.token_requests) == 1
    req = fake_google.token_requests[0]
    assert req["form"]["grant_type"] == "urn:ietf:params:oauth:grant-type:jwt-bearer"
    assert req["header"] == {"alg": "RS256", "typ": "JWT", "kid": "kid-test-1"}
    claims = req["claims"]
    assert claims["scope"] == FCM_SCOPE  # the one scope, nothing broader
    assert claims["aud"] == account.token_uri
    assert claims["iss"] == account.client_email
    assert claims["exp"] - claims["iat"] == 3600
    now[0] += 3599 - 300  # inside the refresh margin
    assert src.get() != t1 and len(fake_google.token_requests) == 2


def test_token_endpoint_failure_is_token_error(account, fake_google):
    fake_google.token_status = [500]
    with pytest.raises(TokenError):
        TokenSource(account).get()


def test_http_client_never_follows_redirects(fake_google):
    resp = http_request("POST", fake_google.url + "/redirect", b"", {}, 5)
    assert resp.status == 302


# -- FCM sender ----------------------------------------------------------------------------------


@pytest.fixture
def fcm(account, fake_google):
    return FcmProvider(account, endpoint=fake_google.url, sleep=lambda s: None)


DATA = push_data("B" * 22, "evt_12345678", 1)


def test_fcm_send_ok(fcm, fake_google):
    assert fcm.send(fcm_token(1), DATA, True) is Outcome.OK
    (sent,) = fake_google.sends
    assert sent["path"] == f"/v1/projects/{PROJECT}/messages:send"
    assert sent["auth"] == "Bearer ya29.fake-0"
    assert sent["body"]["message"]["data"] == DATA
    assert sent["body"]["message"]["android"]["priority"] == "HIGH"


@pytest.mark.parametrize(
    "status, code, expected",
    [
        (404, "UNREGISTERED", Outcome.DEAD_TOKEN),
        (403, "SENDER_ID_MISMATCH", Outcome.DEAD_TOKEN),
        (400, "INVALID_ARGUMENT", Outcome.FAILED),
        (403, "THIRD_PARTY_AUTH_ERROR", Outcome.FAILED),
    ],
)
def test_fcm_error_mapping(fcm, fake_google, status, code, expected):
    fake_google.script[fcm_token(1)] = [fake_google.fcm_error(status, code)]
    assert fcm.send(fcm_token(1), DATA, True) is expected
    assert len(fake_google.sends) == 1  # no retry for these


def test_fcm_transient_retries_once(fcm, fake_google):
    fake_google.script[fcm_token(1)] = [fake_google.fcm_error(503, "UNAVAILABLE")]
    assert fcm.send(fcm_token(1), DATA, True) is Outcome.OK
    assert len(fake_google.sends) == 2
    fake_google.script[fcm_token(2)] = [
        fake_google.fcm_error(429, "QUOTA_EXCEEDED"),
        fake_google.fcm_error(500, "INTERNAL"),
    ]
    assert fcm.send(fcm_token(2), DATA, True) is Outcome.TRANSIENT
    assert len(fake_google.sends) == 4


def test_fcm_401_refreshes_access_token_once(fcm, fake_google):
    fake_google.force_401 = 1
    assert fcm.send(fcm_token(1), DATA, True) is Outcome.OK
    assert len(fake_google.token_requests) == 2
    assert [s["auth"] for s in fake_google.sends] == ["Bearer ya29.fake-0", "Bearer ya29.fake-1"]


def test_fcm_without_access_token_is_unavailable(fcm, fake_google):
    fake_google.token_status = [503]
    with pytest.raises(ProviderUnavailable):
        fcm.send(fcm_token(1), DATA, True)
    assert fake_google.sends == []


def test_fcm_network_failure_is_transient(account):
    dead = FcmProvider(account, endpoint="http://127.0.0.1:9", sleep=lambda s: None,
                       tokens=_StaticTokens())
    assert dead.send(fcm_token(1), DATA, True) is Outcome.TRANSIENT


class _StaticTokens:
    def get(self):
        return "ya29.static"

    def invalidate(self, token):
        pass
