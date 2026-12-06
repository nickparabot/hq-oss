"""Shared fixtures: throwaway secret files, a store, a real broker (uvicorn on an ephemeral loopback
port, real HTTP), and the two-tenant world the tenancy suite runs in."""

from __future__ import annotations

import http.client
import json
import os
import secrets
import socket
import threading
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

import pytest
import uvicorn

from hq_broker.app import BrokerApp
from hq_broker.calls import ToolGateway
from hq_broker.catalog import Catalog, load_catalog
from hq_broker.config import Limits
from hq_broker.identity import derive_user_id
from hq_broker.store import Principal, Store

from .fakes import FakeComposio

USER_ID_KEY = secrets.token_bytes(32)


def write_secret(path, value: bytes, mode: int = 0o400) -> str:
    fd = os.open(path, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as fh:
        fh.write(value)
    os.chmod(path, mode)
    return str(path)


@pytest.fixture
def secret_dir(tmp_path):
    d = tmp_path / "secrets"
    d.mkdir(mode=0o700)
    return d


@pytest.fixture
def broker_env(tmp_path, secret_dir) -> dict[str, str]:
    """HQC_* env for the CLI: three throwaway secret files, 0400, owned by the test user."""
    return {
        "HQC_DB": str(tmp_path / "data" / "broker.db"),
        "HQC_USER_ID_KEY_FILE": write_secret(secret_dir / "hqc-user-id-key",
                                             secrets.token_urlsafe(32).encode()),
        "HQC_COMPOSIO_API_KEY_FILE": write_secret(secret_dir / "composio-api-key",
                                                  b"ak_fake" + secrets.token_hex(8).encode()),
        "HQC_COMPOSIO_WEBHOOK_SECRET_FILE": write_secret(
            secret_dir / "composio-webhook-secret", b"whsec_" + secrets.token_hex(16).encode()),
    }


@pytest.fixture
def store(tmp_path):
    s = Store(str(tmp_path / "state" / "broker.db"))
    yield s
    s.close()


@pytest.fixture
def fake_composio() -> FakeComposio:
    return FakeComposio()


class Client:
    def __init__(self, port: int):
        self.port = port

    def call(self, method: str, path: str, body: Any = None, bearer: str | None = None,
             headers: dict | None = None, raw: bytes | None = None,
             query: dict | None = None) -> tuple[int, Any, dict, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        hdrs = dict(headers or {})
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            hdrs.setdefault("Content-Type", "application/json")
        if bearer:
            hdrs["Authorization"] = f"Bearer {bearer}"
        if query:
            path = f"{path}?{urlencode(query)}"
        conn.request(method, path, body=data, headers=hdrs)
        resp = conn.getresponse()
        payload = resp.read()
        conn.close()
        try:
            parsed = json.loads(payload) if payload else None
        except ValueError:
            parsed = None
        hdrs_out: dict[str, Any] = {k.lower(): v for k, v in resp.getheaders()}
        hdrs_out["_set_cookie"] = [v for k, v in resp.getheaders() if k.lower() == "set-cookie"]
        return resp.status, parsed, hdrs_out, payload


def start_broker(store: Store, limits: Limits | None = None, composio: FakeComposio | None = None,
                 catalog: Catalog | None = None, host: str = "127.0.0.1", connect=None):
    gateway = ToolGateway(store, catalog or load_catalog(), composio or FakeComposio())
    app = BrokerApp(store, limits or Limits(max_wait_s=2), gateway=gateway, connect=connect)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((host, 0))
    port = sock.getsockname()[1]
    config = uvicorn.Config(app.asgi, log_config=None, access_log=False, server_header=False,
                            lifespan="off", timeout_keep_alive=1)
    server = uvicorn.Server(config)
    t = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    t.start()
    for _ in range(200):
        if server.started:
            break
        time.sleep(0.01)
    assert server.started, "broker did not start"
    return server, t, Client(port)


@pytest.fixture
def broker(store, fake_composio):
    server, t, client = start_broker(store, composio=fake_composio)
    yield client
    server.should_exit = True
    t.join(timeout=5)


@dataclass
class TenantWorld:
    slug: str
    bearer: str
    principal: Principal
    other_profile_bearer: str
    other_principal: Principal
    event_ids: list[str]


def make_tenant(store: Store, slug: str, org: str, n_events: int = 3) -> TenantWorld:
    store.add_tenant(slug, org, derive_user_id(USER_ID_KEY, org))
    bearer = store.issue_profile_token(slug, "frontdesk")
    other = store.issue_profile_token(slug, "marketing")
    p = store.authenticate(bearer)
    q = store.authenticate(other)
    assert p and q
    ids = [store.add_event((p.tenant_id, p.profile_id), "googlecalendar", "EVENT_CREATED",
                           {"n": i, "slug": slug}) for i in range(n_events)]
    return TenantWorld(slug, bearer, p, other, q, ids)  # type: ignore[arg-type]


@pytest.fixture
def two_tenants(store) -> tuple[TenantWorld, TenantWorld]:
    a = make_tenant(store, "salon-a", "orgAAAA1111")
    b = make_tenant(store, "salon-b", "orgBBBB2222")
    return a, b


# -- E3: the connect world -----------------------------------------------------------------------

@pytest.fixture
def cw(store, tmp_path):
    """Two tenants (salon-a, salon-b), each with an owner, a staff member and Google Calendar in
    Front Desk's allow-list; a broker wired to the fake Composio and the fake Visa issuer."""
    from hq_broker.connect_store import ConnectStore

    from .connectkit import ORIGIN, ConnectWorld, build_service
    from .fakevisa import FakeVisa

    a = make_tenant(store, "salon-a", "orgAAAA1111")
    b = make_tenant(store, "salon-b", "orgBBBB2222")
    composio = FakeComposio(auth_configs={"ac_gcalManaged1": "googlecalendar",
                                          "ac_gbpCustom01": "google_my_business"})
    visa = FakeVisa(audience=ORIGIN)
    for slug, org in (("salon-a", "orgAAAA1111"), ("salon-b", "orgBBBB2222")):
        visa.add_member(f"owner-{slug}", org, "owner")
        visa.add_member(f"staff-{slug}", org, "staff")
    cs = ConnectStore(store)
    cs.catalogue_set("googlecalendar", "ac_gcalManaged1", "managed")
    cs.catalogue_set("google_my_business", "ac_gbpCustom01", "custom")
    for slug in ("salon-a", "salon-b"):
        cs.allow_toolkit(slug, "frontdesk", "googlecalendar")
        cs.allow_toolkit(slug, "marketing", "google_my_business")
    jwks = visa.write_jwks(tmp_path / "visa-jwks.json")
    svc = build_service(store, composio, visa, jwks)
    server, t, client = start_broker(store, connect=svc)
    yield ConnectWorld(client, store, cs, svc, composio, visa, {"salon-a": a, "salon-b": b})
    server.should_exit = True
    t.join(timeout=5)
