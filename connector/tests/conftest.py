from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path

import pytest

CONNECTOR_DIR = Path(__file__).resolve().parent.parent
PLUGIN_DIR = CONNECTOR_DIR / "hq"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # hqclient

LIVE_HERMES = Path(os.path.expanduser("~/.hermes")).resolve()
ORIGIN = "https://hq.test"


def _load_plugin_entry():
    """Load the plugin exactly as Hermes would (its __init__), which loads the core under the
    fixed name ``hermes_hq_connector``."""
    name = "hq_plugin_under_test"
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(
        name, PLUGIN_DIR / "__init__.py", submodule_search_locations=[str(PLUGIN_DIR)])
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    mod._core()
    return mod


plugin_entry = _load_plugin_entry()


def write_config(home: Path, text: str) -> None:
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.yaml").write_text(text, encoding="utf-8")


GOOD_CONFIG = f"""\
hq:
  public_origin: {ORIGIN}
voice:
  client_direct: false
dashboard:
  public_url: https://ai.test
"""


@pytest.fixture
def hermes_home(tmp_path, monkeypatch):
    home = tmp_path / "home"
    assert LIVE_HERMES not in home.resolve().parents, "tests must never run under ~/.hermes"
    write_config(home, GOOD_CONFIG)
    monkeypatch.setenv("HERMES_HOME", str(home))
    for var in ("HERMES_DASHBOARD_PUBLIC_URL", "HERMES_DASHBOARD_BASIC_AUTH_USERNAME"):
        monkeypatch.delenv(var, raising=False)
    # Kanban: the throwaway home's own boards, never the board of the worker running the suite.
    for var in [v for v in os.environ if v.startswith(("HERMES_KANBAN", "HERMES_DELEGATED"))]:
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("HERMES_KANBAN_HOME", str(home))
    from hermes_hq_connector import ratelimit  # noqa: F401
    from hermes_hq_connector.routes import redeem_global_limiter, redeem_limiter
    from hermes_hq_connector.sockets import ticket_limiter
    redeem_limiter.reset()
    redeem_global_limiter.reset()
    ticket_limiter.reset()
    from hermes_hq_connector.routes_push import decision_limiter, registration_limiter
    decision_limiter.reset()
    registration_limiter.reset()
    from hermes_hq_connector import integrations
    from hermes_hq_connector.routes_integrations import answer_limiter, read_limiter
    answer_limiter.reset()
    read_limiter.reset()
    from hermes_hq_connector.routes_briefs import read_limiter as brief_limiter
    brief_limiter.reset()
    from hermes_hq_connector.routes_projects import reset_limits as reset_project_limits
    reset_project_limits()
    from hermes_hq_connector.routes_visa import LIMITERS as visa_limiters
    for lim in visa_limiters:
        lim.reset()
    integrations.cache.clear()
    yield home


def pytest_collection_modifyitems(config, items):
    """``requires_hermes``: a test that asserts a Hermes seam only runs on the pinned range
    (``plugin.yaml`` -> ``constants.HERMES_RANGE``). Out of range it is skipped, not failed, so a
    local checkout of another Hermes version reports the gap instead of a false regression."""
    from hermes_cli.plugins_manifest import running_hermes_version, version_satisfies
    from hermes_hq_connector.constants import HERMES_RANGE

    running = running_hermes_version()
    # version_satisfies(spec, current) — the range is the SPEC, the box's version is CURRENT.
    # Swapped they read as an unparseable spec, which the helper answers permissively (always
    # true), so the skip never fired and every seam test ran on any Hermes.
    if version_satisfies(HERMES_RANGE, running):
        return
    skip = pytest.mark.skip(reason=f"requires_hermes {HERMES_RANGE} (running {running})")
    for item in items:
        if item.get_closest_marker("requires_hermes"):
            item.add_marker(skip)


@pytest.fixture(scope="session", autouse=True)
def _live_hermes_untouched():
    """The live ~/.hermes must never gain (or lose) connector state because of a test run."""
    live = LIVE_HERMES / "hq"
    before = live.exists()
    yield
    assert live.exists() == before, f"tests changed {live}"


@pytest.fixture
def store(hermes_home):
    from hermes_hq_connector.store import Store
    return Store()


@pytest.fixture
def settings(hermes_home):
    from hermes_hq_connector.config import load_settings
    return load_settings()


@pytest.fixture
def runtime_state():
    return {"auth_required": True, "bound_host": "127.0.0.1", "providers": ["hq-device"]}


@pytest.fixture
def provider(settings, store, runtime_state):
    from hermes_hq_connector.provider import HqDeviceProvider
    return HqDeviceProvider(settings, store, runtime_probe=lambda: dict(runtime_state), start_watcher=False)


@pytest.fixture
def client():
    from hqclient import DeviceClient
    return DeviceClient(ORIGIN)


@pytest.fixture
def paired(store, client):
    """An active device for ``client``."""
    from hermes_hq_connector.provider import PairClaims  # noqa: F401
    new = store.create_pairing(label="Kuda S26", require_confirm=False)
    from hermes_hq_connector.jws import device_key_from_jwk
    key = device_key_from_jwk(client.jwk)
    device, _ = store.redeem(pairing_id=new.pairing.id, key=key, reported_name="S26", mac_ok=lambda s, c: True)
    client.device_id = device.id
    return device


def audit_text(home: Path) -> str:
    p = home / "hq" / "audit.log"
    return p.read_text() if p.exists() else ""


# ---- C2: fake relay, enrolment, kanban ------------------------------------------------------------

@pytest.fixture
def fake_relay():
    import fakerelay
    srv, fake = fakerelay.start()
    yield fake
    srv.shutdown()
    srv.server_close()


@pytest.fixture
def enrolled(hermes_home, fake_relay):
    """This backend enrolled with the fake relay (credentials file written like the CLI does)."""
    import time as _t

    from hermes_hq_connector.relay_client import RelayClient, RelayCredentials, save_credentials
    b, k = RelayClient(fake_relay.url).enrol(fake_relay.new_enrol_token())
    creds = RelayCredentials(fake_relay.url, b, k, int(_t.time()))
    save_credentials(creds)
    return creds


@pytest.fixture
def kanban(hermes_home):
    """A real Hermes Kanban board (``default``) in the throwaway home."""
    from hermes_cli import kanban_db as kb
    from hermes_cli.kanban_db_connect import connect
    conn = connect(board="default")
    assert str(kb.kanban_db_path("default")).startswith(str(hermes_home))
    yield conn
    conn.close()


def active_device(store, name="Kuda S26"):
    """Pair + activate a software-key device directly in the store; returns (client, device)."""
    from hqclient import DeviceClient

    from hermes_hq_connector.jws import device_key_from_jwk
    c = DeviceClient(ORIGIN)
    new = store.create_pairing(label=name, require_confirm=False)
    device, _ = store.redeem(pairing_id=new.pairing.id, key=device_key_from_jwk(c.jwk), reported_name=name,
                             mac_ok=lambda s, code: True)
    c.device_id = device.id
    return c, device


def fcm_token(n: int) -> str:
    return f"dTok{n:04d}:APA91b" + "x" * 140
