"""Shared fixtures: an RSA service-account key made at test time (nothing committed), a fake
Google OAuth + FCM HTTP v1 endpoint on loopback, and a real relay server on an ephemeral port.
"""

from __future__ import annotations

import base64
import http.client
import json
import os
import threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlsplit

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

from hq_relay.api import RelayApp
from hq_relay.config import Limits
from hq_relay.credentials import load_service_account
from hq_relay.providers import ApnsProvider, FcmProvider
from hq_relay.server import RelayServer
from hq_relay.store import Store

PROJECT = "hq-test-project"


def b64d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


@pytest.fixture(scope="session")
def rsa_key():
    return rsa.generate_private_key(public_exponent=65537, key_size=2048)


@dataclass
class FakeGoogle:
    """Fake https://oauth2.googleapis.com/token and https://fcm.googleapis.com/v1/... ."""

    public_key: Any
    url: str = ""
    token_requests: list[dict] = field(default_factory=list)
    token_status: list[int] = field(default_factory=list)  # consumed per request; default 200
    issued: list[str] = field(default_factory=list)
    sends: list[dict] = field(default_factory=list)  # {"auth":..., "path":..., "body":...}
    # device token -> list of (status, body, headers) consumed per send; default 200
    script: dict[str, list[tuple[int, Any, dict]]] = field(default_factory=dict)
    force_401: int = 0
    lock: threading.Lock = field(default_factory=threading.Lock)

    def fcm_error(self, status: int, code: str | None, rpc: str = "") -> tuple[int, Any, dict]:
        err: dict[str, Any] = {"code": status, "message": "x", "status": rpc or "ERR"}
        if code:
            err["details"] = [
                {"@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", "errorCode": code}
            ]
        return (status, {"error": err}, {})

    def sent_tokens(self) -> list[str]:
        return [s["body"]["message"]["token"] for s in self.sends]


def _make_handler(fake: FakeGoogle):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _reply(self, status: int, body: Any, headers: dict | None = None):
            data = json.dumps(body).encode() if body is not None else b""
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            path = urlsplit(self.path).path
            if path == "/token":
                form = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
                h, c, s = form["assertion"].split(".")
                fake.public_key.verify(
                    b64d(s), f"{h}.{c}".encode(), padding.PKCS1v15(), hashes.SHA256()
                )
                with fake.lock:
                    fake.token_requests.append(
                        {"form": form, "header": json.loads(b64d(h)), "claims": json.loads(b64d(c))}
                    )
                    status = fake.token_status.pop(0) if fake.token_status else 200
                    if status != 200:
                        return self._reply(status, {"error": "nope"})
                    tok = f"ya29.fake-{len(fake.issued)}"
                    fake.issued.append(tok)
                return self._reply(200, {"access_token": tok, "expires_in": 3599, "token_type": "Bearer"})
            if path == f"/v1/projects/{PROJECT}/messages:send":
                body = json.loads(raw)
                auth = self.headers.get("Authorization", "")
                with fake.lock:
                    fake.sends.append({"auth": auth, "path": path, "body": body})
                    if fake.force_401 > 0:
                        fake.force_401 -= 1
                        return self._reply(*fake.fcm_error(401, None, "UNAUTHENTICATED")[:2])
                    if auth.removeprefix("Bearer ") not in fake.issued:
                        return self._reply(*fake.fcm_error(401, None, "UNAUTHENTICATED")[:2])
                    queue = fake.script.get(body["message"]["token"])
                    if queue:
                        status, rbody, headers = queue.pop(0)
                        return self._reply(status, rbody, headers)
                return self._reply(200, {"name": f"projects/{PROJECT}/messages/1"})
            if path == "/redirect":
                self.send_response(302)
                self.send_header("Location", "http://127.0.0.1:9/elsewhere")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return None
            return self._reply(404, {"error": "no route"})

    return H


@pytest.fixture
def fake_google(rsa_key):
    fake = FakeGoogle(public_key=rsa_key.public_key())
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(fake))
    srv.daemon_threads = True
    fake.url = f"http://127.0.0.1:{srv.server_address[1]}"
    t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    t.start()
    yield fake
    srv.shutdown()
    srv.server_close()


def service_account_doc(rsa_key, token_uri: str) -> dict:
    pem = rsa_key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()
    return {
        "type": "service_account",
        "project_id": PROJECT,
        "private_key_id": "kid-test-1",
        "private_key": pem,
        "client_email": f"hq-relay@{PROJECT}.iam.gserviceaccount.com",
        "client_id": "1",
        "token_uri": token_uri,
    }


@pytest.fixture
def creds_dir(tmp_path):
    d = tmp_path / "credentials"
    d.mkdir(mode=0o700)
    return d


@pytest.fixture
def sa_file(rsa_key, fake_google, creds_dir):
    """Service-account JSON in a stand-in for systemd's $CREDENTIALS_DIRECTORY, mode 0600 (VM variant)."""
    path = creds_dir / "fcm-service-account.json"
    fd = os.open(path, os.O_CREAT | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump(service_account_doc(rsa_key, fake_google.url + "/token"), fh)
    return path


@pytest.fixture
def account(sa_file, creds_dir):
    return load_service_account(str(sa_file), credentials_dir=str(creds_dir))


class FakeApns:
    """G7: the relay's contract tests run against a fake APNs sender too."""

    platform = "apns"
    available = True

    def __init__(self):
        self.sent: list[tuple[str, dict, bool]] = []

    def send(self, token, data, high_priority):
        from hq_relay.providers import Outcome

        self.sent.append((token, dict(data), high_priority))
        return Outcome.OK


class Client:
    def __init__(self, port: int):
        self.port = port

    def call(
        self,
        method: str,
        path: str,
        body: Any = None,
        key: str | None = None,
        headers: dict | None = None,
        raw: bytes | None = None,
    ) -> tuple[int, Any, dict]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        hdrs = dict(headers or {})
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            hdrs.setdefault("Content-Type", "application/json")
        if key:
            hdrs["Authorization"] = f"Bearer {key}"
        conn.request(method, path, body=data, headers=hdrs)
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        return resp.status, (json.loads(payload) if payload else None), dict(resp.getheaders())


@dataclass
class Relay:
    app: RelayApp
    store: Store
    client: Client
    fake: FakeGoogle

    def call(self, *a, **kw):
        return self.client.call(*a, **kw)

    def enrol(self) -> tuple[str, str]:
        token = self.store.create_enrol_token()
        status, body, _ = self.call("POST", "/v1/backends", {}, key=token)
        assert status == 201, body
        return body["backend_id"], body["backend_key"]


def start_relay(tmp_path, account, fake, providers_extra=None, limits=None):
    store = Store(str(tmp_path / "state" / "relay.db"))
    providers = {
        "fcm": FcmProvider(account, endpoint=fake.url, sleep=lambda s: None),
        "apns": ApnsProvider(),
    }
    providers.update(providers_extra or {})
    app = RelayApp(store, providers, limits or Limits())
    srv = RelayServer(("127.0.0.1", 0), app)
    t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    t.start()
    return srv, Relay(app=app, store=store, client=Client(srv.server_address[1]), fake=fake)


@pytest.fixture
def relay(tmp_path, account, fake_google):
    srv, r = start_relay(tmp_path, account, fake_google)
    yield r
    srv.shutdown()
    srv.server_close()
    r.store.close()


def fcm_token(n: int) -> str:
    """A plausible FCM registration token (shape only)."""
    return f"dTok{n:04d}:APA91b" + "x" * 140
