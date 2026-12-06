"""E3 units: the real Composio HTTP client (against a stub opener, no network), the Visa token
endpoint client, the JWKS file rules, and the connect CLI (`hqc connect-link` and friends)."""

from __future__ import annotations

import io
import json
import os
import re
import urllib.error

import pytest

from hq_broker import cli
from hq_broker.composio import ComposioError, ComposioHttpError
from hq_broker.composio_http import HttpComposio
from hq_broker.connect_store import ConnectStore
from hq_broker.oidc import HttpVisaOidc, OidcError, authorize_url, pkce_pair
from hq_broker.secretfile import Secret
from hq_broker.store import Store
from hq_broker.visa import JwksFile, VisaError

from .fakes import FakeComposio
from .fakevisa import FakeVisa
from .test_connect import LEAK

KEY = Secret("composio_api_key", b"ak_testkeyvalue000000")
UID = "t_" + "a" * 40


class _Resp:
    def __init__(self, status: int, body: bytes) -> None:
        self.status, self._body = status, body

    def read(self, n: int = -1) -> bytes:
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class StubOpener:
    def __init__(self, answers):
        self.answers = list(answers)
        self.requests = []

    def open(self, req, timeout=None):
        self.requests.append(req)
        status, body = self.answers.pop(0)
        raw = json.dumps(body).encode() if not isinstance(body, bytes) else body
        if status >= 400:
            raise urllib.error.HTTPError(req.full_url, status, "x", {}, io.BytesIO(raw))
        return _Resp(status, raw)


def client(answers):
    c = HttpComposio(KEY)
    c._opener = StubOpener(answers)
    return c


def test_leak_pattern_catches_ids():
    assert LEAK.search(b'{"x":"ca_fake00000001"}') and LEAK.search(b"https://backend.composio.dev")
    assert not LEAK.search(b'{"start_url":"https://connect.test/c/Tmk5vDB6iKrZbca_fUOW"}')


def test_link_sends_only_user_id_and_auth_config():
    c = client([(201, {"link_token": "lt", "redirect_url": "https://connect.composio.dev/link/lk_1",
                       "expires_at": "2026-11-03T20:26:30.693Z", "connected_account_id": "ca_abc123",
                       "experimental": {"account_type": "PRIVATE"}})])
    r = c.link(UID, "ac_fake_managed")
    req = c._opener.requests[0]
    assert req.full_url == "https://backend.composio.dev/api/v3.1/connected_accounts/link"
    assert req.get_method() == "POST"
    assert json.loads(req.data) == {"user_id": UID, "auth_config_id": "ac_fake_managed"}
    assert req.get_header("X-api-key") == "ak_testkeyvalue000000"
    assert r.connected_account_id == "ca_abc123" and r.redirect_url.startswith("https://")
    with pytest.raises(ValueError):
        c.link("ayanda@example.com", "ac_fake_managed")


def test_link_refuses_shared_or_odd_answers():
    for body in ({"redirect_url": "http://x", "expires_at": "x", "connected_account_id": "ca_abcd"},
                 {"redirect_url": "https://x", "expires_at": "x", "connected_account_id": "nope"},
                 {"redirect_url": "https://x", "expires_at": "x", "connected_account_id": "ca_abcd",
                  "experimental": {"account_type": "SHARED"}}):
        with pytest.raises(ComposioError):
            client([(201, body)]).link(UID, "ac_fake_managed")


def test_complete_auth_find_revoke_delete_shapes():
    c = client([
        (200, {"connected_account_id": "ca_abc123", "toolkit_slug": "googlecalendar"}),
        (200, {"items": [{"id": "ca_abc123", "status": "ACTIVE", "toolkit": {"slug": "googlecalendar"},
                          "experimental": {"account_type": "PRIVATE"}}]}),
        (200, {"items": []}),
        (200, {"revoked_tokens": ["x"], "connected_account": {"id": "ca_abc123", "status": "REVOKED"}}),
        (400, {"error": {"message": "m", "code": 1, "slug": "revoke_not_supported", "status": 400}}),
        (200, {"success": True}),
        (404, {"error": {"message": "m", "code": 1, "slug": "not_found", "status": 404}}),
    ])
    assert c.complete_auth(UID, "https://backend.composio.dev/s/x") == ("ca_abc123", "googlecalendar")
    info = c.find_account(UID, "ca_abc123")
    assert (info.status, info.account_type, info.user_id) == ("ACTIVE", "PRIVATE", UID)
    assert c.find_account(UID, "ca_abc123") is None
    assert c.revoke_account("ca_abc123") is True
    assert c.revoke_account("ca_abc123") is False
    c.delete_account("ca_abc123")
    c.delete_account("ca_abc123")  # 404: already gone
    reqs = c._opener.requests
    assert json.loads(reqs[0].data) == {"session_uri": "https://backend.composio.dev/s/x", "user_id": UID}
    assert reqs[0].full_url.endswith("/api/v3.1/connected_accounts/complete_auth")
    assert "user_ids=" + UID in reqs[1].full_url and "connected_account_ids=ca_abc123" in reqs[1].full_url
    assert reqs[3].full_url.endswith("/connected_accounts/ca_abc123/revoke")
    assert reqs[5].get_method() == "DELETE"


def test_errors_carry_status_and_slug_only():
    c = client([(404, {"error": {"message": "auth session not found ak_secret", "code": 606,
                                 "slug": "auth_session_not_found", "status": 404}})])
    with pytest.raises(ComposioHttpError) as exc:
        c.complete_auth(UID, "x")
    assert exc.value.status == 404 and "ak_secret" not in str(exc.value)
    assert str(exc.value) == "composio http 404 auth_session_not_found"


def test_redirects_are_not_followed_and_https_is_required():
    with pytest.raises(ValueError):
        HttpComposio(KEY, "http://backend.composio.dev")
    c = HttpComposio(KEY)
    assert any(type(h).__name__ == "_NoRedirect" for h in c._opener.handlers)
    assert "ak_" not in repr(c)


def test_visa_oidc_token_calls(monkeypatch):
    seen = []

    def fake_urlopen(req, timeout=None):
        seen.append(dict(p.split("=", 1) for p in req.data.decode().split("&")))
        if len(seen) == 1:
            return _Resp(200, json.dumps({"id_token": "i", "refresh_token": "r"}).encode())
        raise urllib.error.HTTPError(req.full_url, 400, "x", {}, io.BytesIO(b'{"error":"invalid_grant"}'))

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    o = HttpVisaOidc(issuer="https://visa.test/oidc", client_id="webclient01")
    t = o.exchange_code(code="c", code_verifier="v", redirect_uri="https://b/v/visa")
    assert (t.id_token, t.refresh_token) == ("i", "r")
    with pytest.raises(OidcError) as exc:
        o.org_token(refresh_token="r", organization_id="org1", resource="https://b")
    assert exc.value.code == "invalid_grant"
    assert seen[0]["grant_type"] == "authorization_code" and seen[0]["client_id"] == "webclient01"
    assert seen[1]["grant_type"] == "refresh_token" and seen[1]["organization_id"] == "org1"
    assert "client_secret" not in seen[0]  # public PKCE client: no secret exists


def test_authorize_url_shape():
    v, ch = pkce_pair()
    url = authorize_url(issuer="https://visa.test/oidc", client_id="c1", redirect_uri="https://b/v/visa",
                        state="s", nonce="n", code_challenge=ch, max_age=600, silent=True)
    assert url.startswith("https://visa.test/oidc/auth?")
    assert "prompt=none" in url and "max_age=600" in url and "code_challenge_method=S256" in url
    assert "offline_access" in url and len(v) >= 43


def test_jwks_file_rules(tmp_path):
    visa = FakeVisa(audience="https://connect.test")
    p = tmp_path / "jwks.json"
    visa.write_jwks(p)
    assert JwksFile(p).load()
    os.chmod(p, 0o666)
    with pytest.raises(VisaError, match="writable"):
        JwksFile(p).load()
    doc = json.loads(visa.jwks())
    doc["keys"][0]["d"] = "AAAA"
    p.write_bytes(json.dumps(doc).encode())
    os.chmod(p, 0o644)
    with pytest.raises(VisaError) as exc:
        JwksFile(p).load()
    assert exc.value.code == "jwks_private_key"
    with pytest.raises(VisaError) as exc:
        JwksFile(tmp_path / "missing.json").load()
    assert exc.value.code == "jwks_missing"


# -- the CLI ------------------------------------------------------------------------------------


@pytest.fixture
def cli_env(broker_env, monkeypatch, tmp_path):
    env = dict(broker_env)
    env.update({"HQC_PUBLIC_ORIGIN": "https://connect.test", "HQC_VISA_NATIVE_CLIENT_ID": "hqnativeapp01",
                "HQC_VISA_WEB_CLIENT_ID": "hqcbrokerweb01",
                "HQC_VISA_JWKS_FILE": str(tmp_path / "data" / "visa-jwks.json")})
    for k in list(os.environ):
        if k.startswith("HQC_"):
            monkeypatch.delenv(k)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    fake = FakeComposio(auth_configs={"ac_gcalManaged1": "googlecalendar"})
    monkeypatch.setattr(cli, "COMPOSIO_FACTORY", lambda config: fake)
    return env, fake


def run(capsys, *argv, stdin: bytes | None = None, monkeypatch=None):
    if stdin is not None:
        monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(stdin)))
    rc = cli.main(list(argv))
    out = capsys.readouterr()
    return rc, out.out, out.err


def test_cli_connect_link_and_disconnect(cli_env, capsys):
    env, fake = cli_env
    from .conftest import USER_ID_KEY  # noqa: F401  (the CLI derives with the file key)

    assert run(capsys, "tenant-add", "ayandas-salon", "--visa-org", "orgSalon01")[0] == 0
    assert run(capsys, "profile-token", "ayandas-salon", "frontdesk")[0] == 0
    rc, out, err = run(capsys, "connect-link", "ayandas-salon", "googlecalendar")
    assert rc == 1 and "unknown_app" in err
    assert run(capsys, "app-set", "googlecalendar", "--auth-config", "ac_gcalManaged1",
               "--kind", "managed")[0] == 0
    assert run(capsys, "app-allow", "ayandas-salon", "frontdesk", "googlecalendar")[0] == 0
    rc, out, err = run(capsys, "connect-link", "ayandas-salon", "googlecalendar")
    assert rc == 0, err
    assert re.fullmatch(r"https://connect\.test/c/[A-Za-z0-9_-]{43}\n", out)
    assert "owner" in err and not LEAK.search(out.encode() + err.encode())
    rc, out, err = run(capsys, "connect-link", "ayandas-salon", "googlecalendar")
    assert rc == 1 and "attempt_live" in err
    rc, out, _ = run(capsys, "apps")
    assert "googlecalendar  managed  ac_gcalManaged1" in out
    # complete it through the store, then disconnect from the CLI
    store = Store(env["HQC_DB"])
    cs = ConnectStore(store)
    t = store.tenant("ayandas-salon")
    a = store._db.execute("SELECT attempt_id FROM connect_attempts").fetchone()[0]
    store._db.execute("UPDATE connect_attempts SET status = 'completing' WHERE attempt_id = ?", (a,))
    cn = cs.complete(a, "managed")
    store.close()
    rc, out, _ = run(capsys, "connections", "ayandas-salon")
    assert cn in out and "googlecalendar  on" in out
    rc, out, _ = run(capsys, "disconnect", "ayandas-salon", cn)
    assert rc == 0 and "disconnected" in out and "myaccount.google.com" in out
    rc, _, err = run(capsys, "disconnect", "ayandas-salon", "cn_AAAAAAAAAAAAAAAAAAAAAA")
    assert rc == 1
    del t


def test_cli_connect_link_needs_the_connect_settings(cli_env, capsys, monkeypatch):
    monkeypatch.delenv("HQC_VISA_WEB_CLIENT_ID")
    run(capsys, "tenant-add", "ayandas-salon", "--visa-org", "orgSalon01")
    rc, _, err = run(capsys, "connect-link", "ayandas-salon", "googlecalendar")
    assert rc == 2 and "connect flow is off" in err


def test_cli_visa_jwks_installs_public_keys_only(cli_env, capsys, monkeypatch):
    env, _ = cli_env
    os.makedirs(os.path.dirname(env["HQC_VISA_JWKS_FILE"]), exist_ok=True)
    visa = FakeVisa(audience="https://connect.test")
    rc, out, err = run(capsys, "visa-jwks", stdin=visa.jwks(), monkeypatch=monkeypatch)
    assert rc == 0 and "installed 1" in out, err
    assert oct(os.stat(env["HQC_VISA_JWKS_FILE"]).st_mode & 0o777) == "0o644"
    assert JwksFile(env["HQC_VISA_JWKS_FILE"]).load()
    doc = json.loads(visa.jwks())
    doc["keys"][0]["d"] = "AAAA"
    rc, _, err = run(capsys, "visa-jwks", stdin=json.dumps(doc).encode(), monkeypatch=monkeypatch)
    assert rc == 2 and "private" in err


def test_cli_devices_and_revoke(cli_env, capsys):
    env, _ = cli_env
    run(capsys, "tenant-add", "ayandas-salon", "--visa-org", "orgSalon01")
    from hq_broker.devicejws import DeviceKey

    from .connectkit import Phone

    p = Phone(None)
    store = Store(env["HQC_DB"])
    t = store.tenant("ayandas-salon")
    dk = ConnectStore(store).enrol_device(t.tenant_id, DeviceKey(p.jwk()["x"], p.jwk()["y"]), "sub1")
    store.close()
    rc, out, _ = run(capsys, "devices", "ayandas-salon")
    assert dk in out and "active" in out
    assert run(capsys, "device-revoke", "ayandas-salon", dk)[0] == 0
    assert run(capsys, "device-revoke", "ayandas-salon", dk)[0] == 1
    rc, out, _ = run(capsys, "devices", "ayandas-salon")
    assert "revoked" in out
