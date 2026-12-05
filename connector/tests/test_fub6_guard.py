"""FU-B6 unit tests — the guard's own logic, against a stand-in ``tui_gateway.server`` registry.

The real registry is exercised in ``test_contract_fub6_guard.py`` (child process). Here the point is
the wrapper contract: idempotency, fail-closed, passthrough for every non-``hq-device`` caller, and
exactly one audit row per refusal.
"""
from __future__ import annotations

import json
import logging
import sys
import threading
import time
import types

import pytest

from hermes_hq_connector import method_guard as guard
from hermes_hq_connector.audit import audit_path


class _FakeTransport:
    def __init__(self, provider, user_id="hq-device:d_unit"):
        self.auth_identity = {"provider": provider, "user_id": user_id}

    def write(self, obj):
        return True

    def close(self):
        pass


@pytest.fixture
def registry(monkeypatch):
    """A stand-in ``tui_gateway.server`` with the v0.22.2 attributes the guard reads."""
    calls = []

    def inner(rid, params):
        calls.append((rid, dict(params or {})))
        return {"jsonrpc": "2.0", "id": rid, "result": {"resolved": 1}}

    room = {"session_key": "room-key", "source": "bot_room"}
    plain = {"session_key": "plain-key", "source": "desktop"}
    server = types.ModuleType("tui_gateway.server")
    server._methods = {name: (lambda rid, params, _n=name: {"jsonrpc": "2.0", "id": rid,
                                                           "result": {"called": _n}})
                       for name in guard.GUARDED_METHODS}
    server._methods[guard.APPROVAL_METHOD] = inner
    server._sessions = {"sess-room": room, "sess-plain": plain}
    server._sessions_lock = threading.Lock()

    def fallback(params):
        request_id = params.get("request_id")
        if request_id == "req-room":
            return room
        if request_id == "req-plain":
            return plain
        return None

    server._approval_respond_session_fallback = fallback
    monkeypatch.setitem(sys.modules, "tui_gateway.server", server)
    server.calls = calls
    return server


@pytest.fixture
def as_provider():
    """Bind a fake transport for the duration of a call (the real ``tui_gateway.transport`` seam)."""
    from tui_gateway import transport as tp

    def bind(provider, user_id="hq-device:d_unit"):
        return tp.bind_transport(_FakeTransport(provider, user_id))

    yield bind


def _rows(home):
    path = audit_path()
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _refused(response, field=None):
    assert "error" in response, response
    assert response["error"]["code"] == guard.ERR_REFUSED, response
    if field is not None:
        assert response["error"]["data"]["refused"] == field, response


def test_install_marks_the_entry_and_is_idempotent(registry):
    assert guard.install_method_guard() is True
    wrapped = registry._methods[guard.APPROVAL_METHOD]
    assert wrapped._hq_guarded is True
    assert callable(wrapped._hq_wrapped)
    assert guard.install_method_guard() is True
    assert registry._methods[guard.APPROVAL_METHOD] is wrapped  # no double wrap
    status = guard.guard_status()
    assert status["installed"] is True and status["missing"] == []
    assert set(status["guarded"]) == set(guard.GUARDED_METHODS)


def test_install_line_is_logged_at_warning(registry, caplog):
    """D-1: the live dashboard unit does not route ``hq_connector`` INFO, so the positive install
    line must be WARNING or the box can prove failure but never success after a restart."""
    with caplog.at_level(logging.INFO, logger="hq_connector"):
        assert guard.install_method_guard() is True
    installs = [r for r in caplog.records if "FU-B6 method guard installed" in r.getMessage()]
    assert installs, [r.getMessage() for r in caplog.records]
    assert all(r.levelno == logging.WARNING for r in installs), [(r.levelname, r.getMessage()) for r in installs]


def test_install_without_a_gateway_returns_false(monkeypatch):
    monkeypatch.setitem(sys.modules, "tui_gateway.server", None)
    assert guard.install_method_guard() is False
    assert guard.guard_status()["installed"] is False


def test_guard_status_names_a_missing_method(registry, monkeypatch):
    del registry._methods["groups.peer.revoke"]
    assert guard.install_method_guard() is True  # the approval guard still installs
    assert guard.guard_status()["missing"] == ["groups.peer.revoke"]


def test_non_hq_device_passes_through_every_guarded_method(registry, as_provider):
    guard.install_method_guard()
    for name in guard.GUARDED_METHODS:
        token = as_provider("local", user_id="kuda")
        try:
            response = registry._methods[name]("rid", {"session_id": "sess-room", "choice": "always",
                                                       "all": True})
        finally:
            from tui_gateway import transport as tp
            tp.reset_transport(token)
        assert "error" not in response, (name, response)
    assert len(registry.calls) == 1  # only approval.respond is the fake inner here
    assert registry.calls[0][1]["choice"] == "always"


def test_stdio_caller_with_no_transport_passes_through(registry):
    guard.install_method_guard()
    response = registry._methods[guard.APPROVAL_METHOD]("rid", {"session_id": "sess-room",
                                                                "choice": "always"})
    assert "error" not in response
    assert registry.calls[-1][0] == "rid"


def test_hq_device_refusals_never_reach_the_handler(registry, hermes_home, as_provider):
    guard.install_method_guard()
    cases = [
        ({"session_id": "sess-room", "choice": "always"}, "source"),
        ({"session_id": "sess-room", "choice": "once"}, "source"),
        ({"session_id": "stale", "request_id": "req-room", "choice": "always", "all": True}, "source"),
        ({"session_id": "sess-plain", "choice": "always"}, "choice"),
        ({"session_id": "sess-plain", "choice": "session"}, "choice"),
        ({"session_id": "sess-plain", "choice": "deny", "all": True}, "all"),
    ]
    before = len(_rows(hermes_home))
    for i, (params, field) in enumerate(cases):
        token = as_provider("hq-device")
        try:
            response = registry._methods[guard.APPROVAL_METHOD](f"rid-{i}", params)
        finally:
            from tui_gateway import transport as tp
            tp.reset_transport(token)
        _refused(response, field)
    assert registry.calls == []  # the handler never ran: the queue cannot have changed
    rows = _rows(hermes_home)[before:]
    assert len(rows) == len(cases)  # exactly one row per refusal, no double audit
    assert [r["field"] for r in rows] == [field for _params, field in cases]
    assert all(r["event"] == "gateway_method_refused" for r in rows)
    assert all(r["device_id"] == "d_unit" and r["method"] == guard.APPROVAL_METHOD for r in rows)
    # the room cases audit the RESOLVED session id, not the stale one the client sent
    assert rows[2]["session_id"] == "sess-room"
    blob = audit_path().read_text(encoding="utf-8")
    assert "force push" not in blob and "shell_git_force" not in blob


def test_legitimate_once_answer_reaches_the_handler(registry, as_provider):
    guard.install_method_guard()
    token = as_provider("hq-device")
    try:
        response = registry._methods[guard.APPROVAL_METHOD]("rid", {"session_id": "sess-plain",
                                                                    "choice": "once"})
    finally:
        from tui_gateway import transport as tp
        tp.reset_transport(token)
    assert response["result"] == {"resolved": 1}
    assert registry.calls[-1][1]["choice"] == "once"


def test_unknown_session_passes_through_to_the_handlers_own_4001(registry, as_provider):
    """``T`` unresolved: nothing can be resolved, so the handler's own error is the right answer."""
    guard.install_method_guard()
    token = as_provider("hq-device")
    try:
        response = registry._methods[guard.APPROVAL_METHOD]("rid", {"session_id": "gone",
                                                                    "choice": "once"})
    finally:
        from tui_gateway import transport as tp
        tp.reset_transport(token)
    assert response["result"] == {"resolved": 1}  # the fake inner; the real one would 4001


def test_fail_closed_when_target_resolution_raises(registry, hermes_home, as_provider):
    guard.install_method_guard()

    def boom(params):
        raise RuntimeError("injected")

    registry._approval_respond_session_fallback = boom
    before = len(_rows(hermes_home))
    token = as_provider("hq-device")
    try:
        response = registry._methods[guard.APPROVAL_METHOD]("rid", {"session_id": "gone",
                                                                    "choice": "once"})
    finally:
        from tui_gateway import transport as tp
        tp.reset_transport(token)
    _refused(response, "guard_error")
    assert registry.calls == []
    assert len(_rows(hermes_home)) == before + 1


def test_fail_closed_when_the_resolver_seam_is_gone(registry, as_provider):
    guard.install_method_guard()
    del registry._approval_respond_session_fallback
    token = as_provider("hq-device")
    try:
        response = registry._methods[guard.APPROVAL_METHOD]("rid", {"session_id": "gone",
                                                                    "choice": "once"})
    finally:
        from tui_gateway import transport as tp
        tp.reset_transport(token)
    _refused(response, "guard_error")


def test_blocked_methods_refuse_and_audit(registry, hermes_home, as_provider):
    guard.install_method_guard()
    before = len(_rows(hermes_home))
    for name in guard.BLOCKED_METHODS:
        token = as_provider("hq-device")
        try:
            response = registry._methods[name]("rid", {"session_id": "sess-room"})
        finally:
            from tui_gateway import transport as tp
            tp.reset_transport(token)
        _refused(response, "method")
        assert response["error"]["data"]["method"] == name
    rows = _rows(hermes_home)[before:]
    assert [r["method"] for r in rows] == list(guard.BLOCKED_METHODS)
    assert all(r["field"] == "method" and r["device_id"] == "d_unit" for r in rows)


def test_ensure_method_guard_installs_when_the_registry_appears_late(monkeypatch, registry):
    """The dashboard imports the plugin API before the lifespan imports ``tui_gateway.server``."""
    late = registry
    monkeypatch.setitem(sys.modules, "tui_gateway.server", None)
    monkeypatch.setattr(guard, "_watcher", None)
    assert guard.ensure_method_guard(timeout_s=5, interval_s=0.02) is False
    monkeypatch.setitem(sys.modules, "tui_gateway.server", late)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if getattr(late._methods[guard.APPROVAL_METHOD], "_hq_guarded", False):
            break
        time.sleep(0.02)
    assert guard.guard_status()["installed"] is True
