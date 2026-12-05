"""Plugin packaging: manifest, version gate, registration, dashboard API discovery."""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from conftest import PLUGIN_DIR, plugin_entry, write_config


class FakeCtx:
    def __init__(self):
        self.cli, self.providers = [], []

    def register_cli_command(self, name, help, setup_fn, handler_fn=None, description=""):
        self.cli.append(name)

    def register_dashboard_auth_provider(self, provider):
        self.providers.append(provider)


@pytest.fixture
def clean_routes():
    from hermes_cli.dashboard_auth.token_auth import clear_token_routes
    clear_token_routes()
    yield
    clear_token_routes()


def test_manifest_and_version_gate(monkeypatch):
    from hermes_cli import plugins_manifest as pm
    m = pm.parse_manifest_file(PLUGIN_DIR / "plugin.yaml", PLUGIN_DIR, "user", "")
    assert m.name == "hq" and m.requires_hermes == ">=0.23.2,<0.24" and m.kind == "standalone"
    monkeypatch.setattr(pm, "running_hermes_version", lambda: "0.23.2")
    assert pm.requires_hermes_error(m) is None
    monkeypatch.setattr(pm, "running_hermes_version", lambda: "0.24.0")
    assert "requires hermes" in pm.requires_hermes_error(m)


def test_running_hermes_is_in_range():
    from hermes_cli import plugins_manifest as pm
    m = pm.parse_manifest_file(PLUGIN_DIR / "plugin.yaml", PLUGIN_DIR, "user", "")
    assert pm.requires_hermes_error(m) is None, pm.running_hermes_version()


def test_register_enables_with_good_config(hermes_home, clean_routes):
    from hermes_cli.dashboard_auth.token_auth import is_token_route
    ctx = FakeCtx()
    plugin_entry.register(ctx)
    assert ctx.cli == ["hq"]
    assert [p.name for p in ctx.providers] == ["hq-device"]
    assert is_token_route("/api/plugins/hq/pair/redeem")
    import hermes_hq_connector as core
    assert core.get_provider() is ctx.providers[0]


def test_register_refuses_with_bad_config(hermes_home, clean_routes):
    from hermes_cli.dashboard_auth.token_auth import is_token_route
    write_config(hermes_home, "hq:\n  public_origin: https://hq.test\nvoice:\n  client_direct: true\n"
                              "dashboard:\n  public_url: https://ai.test\n")
    ctx = FakeCtx()
    plugin_entry.register(ctx)
    assert ctx.cli == ["hq"]  # the CLI stays available so `hermes hq doctor` can explain
    assert ctx.providers == []
    assert not is_token_route("/api/plugins/hq/pair/redeem")
    import hermes_hq_connector as core
    assert core.get_provider() is None


def test_dashboard_manifest_is_discoverable(hermes_home, monkeypatch, tmp_path):
    data = json.loads((PLUGIN_DIR / "dashboard" / "manifest.json").read_text())
    assert data["name"] == "hq" and data["api"] == "plugin_api.py" and data["tab"]["hidden"] is True
    from hermes_cli import web_server_dashboard as wsd
    entry = wsd._dashboard_plugin_entry(data, "hq", PLUGIN_DIR / "dashboard", "user")
    assert entry["name"] == "hq" and Path(entry["_api_file"]).name == "plugin_api.py"


def test_plugin_api_module_shares_the_core(hermes_home):
    import importlib.util
    import sys
    spec = importlib.util.spec_from_file_location("hq_api_under_test", PLUGIN_DIR / "dashboard" / "plugin_api.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    paths = {r.path for r in mod.router.routes}
    assert {"/pair/redeem", "/capabilities", "/devices", "/devices/{device_id}", "/admin/pairings"} <= paths
    assert mod._core() is sys.modules["hermes_hq_connector"]
