"""FU-B6 hardening — two installed hq-connector copies in one process.

The 2026-11-17 agentbox miss: a ``*.bak`` copy left inside ``~/.hermes/plugins/`` made
``resolve_manifest_winners`` load the **pre-FU-B6** copy as the fixed module
``hermes_hq_connector`` while the dashboard mounted the **post-FU-B6** ``plugin_api.py``. The api
file adopted the foreign core, called *its* ``build_router()`` (which has no guard call), and the
method-dispatch guard was never installed — silently, with no log line at any level.

These tests fail on the pre-hardening code: the mounted api file adopts the foreign core and
``_hq_guarded`` stays ``False`` with nothing logged.
"""
from __future__ import annotations

import importlib.util
import logging
import sys
import threading
import types

import pytest

from conftest import PLUGIN_DIR
from hermes_hq_connector import method_guard as guard

MISMATCH = "two hq connector copies are installed in this process"


@pytest.fixture
def registry(monkeypatch):
    """A stand-in ``tui_gateway.server`` with the v0.22.2 attributes the guard patches."""

    def inner(rid, params):
        return {"jsonrpc": "2.0", "id": rid, "result": {"resolved": 1}}

    server = types.ModuleType("tui_gateway.server")
    server._methods = {
        name: (lambda rid, params, _n=name: {"jsonrpc": "2.0", "id": rid, "result": {"called": _n}})
        for name in guard.GUARDED_METHODS
    }
    server._methods[guard.APPROVAL_METHOD] = inner
    server._inner = inner
    server._sessions = {"sess-room": {"session_key": "room-key", "source": "bot_room"}}
    server._sessions_lock = threading.Lock()
    server._approval_respond_session_fallback = lambda params: None
    monkeypatch.setitem(sys.modules, "tui_gateway.server", server)
    return server


@pytest.fixture
def foreign_copy(tmp_path, monkeypatch):
    """A valid core from another install with **no** ``method_guard`` module (the pre-FU-B6 build),
    pre-loaded under the fixed shared name the way the plugin registry would load it first."""
    pkg = tmp_path / "hq.bak-fub6" / "hq_connector"
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text(
        '"""Pre-FU-B6 stand-in: a valid core that has no method_guard."""\n'
        "def build_router():\n"
        "    return None\n", encoding="utf-8")
    spec = importlib.util.spec_from_file_location(
        "hermes_hq_connector", pkg / "__init__.py", submodule_search_locations=[str(pkg)])
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    monkeypatch.setitem(sys.modules, "hermes_hq_connector", mod)
    return mod


@pytest.fixture(autouse=True)
def _drop_local_core():
    """The hardening loads this copy under a private name; never leak it between tests."""
    yield
    for name in [n for n in list(sys.modules)
                 if n == "hermes_hq_connector__local" or n.startswith("hermes_hq_connector__local.")]:
        del sys.modules[name]


def _load(monkeypatch, name, path, submodule_dir=None):
    spec = importlib.util.spec_from_file_location(
        name, path, submodule_search_locations=[str(submodule_dir)] if submodule_dir else None)
    mod = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, name, mod)
    return mod, spec


def _mismatch_errors(caplog):
    return [r for r in caplog.records if r.levelno == logging.ERROR and MISMATCH in r.getMessage()]


def test_mounted_api_installs_the_guard_from_its_own_copy(registry, foreign_copy, monkeypatch, caplog):
    """The dashboard mounts *this* copy's api file while the registry won with a foreign core: the
    api file must log the hazard AND install the guard from this copy, so dispatch is guarded."""
    mod, spec = _load(monkeypatch, "hq_dashboard_plugin_api_under_test",
                      PLUGIN_DIR / "dashboard" / "plugin_api.py")
    with caplog.at_level(logging.ERROR, logger="hq_connector"):
        spec.loader.exec_module(mod)  # module-level `_core()` runs here

    assert _mismatch_errors(caplog), [r.getMessage() for r in caplog.records]

    helper = getattr(mod, "_install_guard_from_this_copy", None)
    assert helper is not None, "plugin_api has no copy-identity guard helper (FU-B6 hardening)"
    assert helper() is True

    # the process-global registry entry dispatch will call now carries the guard, wrapping the
    # registry's own handler (not the foreign copy's)
    wrapped = registry._methods[guard.APPROVAL_METHOD]
    assert wrapped._hq_guarded is True
    assert wrapped._hq_wrapped is registry._inner
    assert all(getattr(registry._methods[n], "_hq_guarded", False) for n in guard.GUARDED_METHODS)


def test_plugin_entry_logs_the_mismatch(foreign_copy, monkeypatch, caplog):
    """The other entry point (``connector/hq/__init__.py``) names the same hazard."""
    mod, spec = _load(monkeypatch, "hq_plugin_entry_under_test", PLUGIN_DIR / "__init__.py",
                      submodule_dir=PLUGIN_DIR)
    spec.loader.exec_module(mod)
    with caplog.at_level(logging.ERROR, logger="hq_connector"):
        assert mod._core() is foreign_copy
    assert _mismatch_errors(caplog), [r.getMessage() for r in caplog.records]


def test_single_copy_logs_no_mismatch_and_installs_via_build_router(registry, monkeypatch, caplog):
    """One copy installed (the conftest-loaded shared module is ours): no ERROR, and the existing
    ``build_router()`` path installs the guard exactly as before."""
    shared = sys.modules["hermes_hq_connector"]
    assert str(shared.__file__).startswith(str(PLUGIN_DIR)), shared.__file__
    mod, spec = _load(monkeypatch, "hq_dashboard_plugin_api_single_copy",
                      PLUGIN_DIR / "dashboard" / "plugin_api.py")
    with caplog.at_level(logging.ERROR, logger="hq_connector"):
        spec.loader.exec_module(mod)
    assert not _mismatch_errors(caplog), [r.getMessage() for r in caplog.records]
    assert registry._methods[guard.APPROVAL_METHOD]._hq_guarded is True
