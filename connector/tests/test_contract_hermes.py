"""Contract test: the Hermes v0.23.2 seams the connector relies on still exist with the shapes it
uses. ``requires_hermes`` pins the range; this catches a patch release (or a local checkout) that
moved one of them. Private seams are checked by source (AST), never by importing
``tui_gateway.server``, which takes over stdio at import time.

Seams (see ``hq_connector/sockets.py``, ``provider.py``, ``config.py``, ``__init__.py``):

* plugin context: ``register_cli_command``, ``register_dashboard_auth_provider``
* ``hermes_cli.dashboard_auth``: ``DashboardAuthProvider`` (+ ``supports_*`` flags, ``verify_token``),
  ``Session``, ``TokenPrincipal``, ``list_providers``; ``token_auth.register_token_route``
* ``hermes_cli.dashboard_auth.ws_tickets``: ``_lock``, ``_tickets`` (ticket -> (exp, info)),
  ``mint_ticket(*, user_id, provider, issuer, extra)``; ``/api/auth/ws-ticket`` resolves ``mint_ticket``
  at call time (so the per-device cap wrapper applies)
* ``tui_gateway.server``: ``_live_transports`` + ``_live_transports_lock``, filled on connect
* ``tui_gateway.ws.WSTransport``: ``_ws``, ``_loop``, ``auth_identity``
* ``hermes_cli.web_server.app.state``: ``auth_required``, ``bound_host``
* ``hermes_cli.plugins_manifest``: ``running_hermes_version``, ``version_satisfies``
* ``utils.fast_safe_load`` (Hermes' YAML reader; PyYAML is not in the managed environment)
* ``hermes_cli.config``: ``read_user_config_raw(path)``, ``atomic_config_write(path, data)`` (BYO
  ``hermes hq setup``: comment-preserving, refuses to drop keys or clobber an unreadable file)
"""
from __future__ import annotations

import ast
import dataclasses
import inspect
import os
from pathlib import Path

import pytest

AGENT_DIR = Path(os.environ.get("HQ_HERMES_AGENT_DIR", os.path.expanduser("~/.hermes/hermes-agent")))


def _tree(rel: str) -> ast.Module:
    return ast.parse((AGENT_DIR / rel).read_text(encoding="utf-8"))


def _module_assigns(tree: ast.Module) -> set[str]:
    names = set()
    for node in tree.body:
        targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []
        names |= {t.id for t in targets if isinstance(t, ast.Name)}
    return names


def _kwonly(fn) -> list[str]:
    return [p.name for p in inspect.signature(fn).parameters.values() if p.kind is p.KEYWORD_ONLY]


def test_hermes_version_is_in_the_supported_range():
    from hermes_cli.plugins_manifest import running_hermes_version, version_satisfies
    from hermes_hq_connector.constants import HERMES_RANGE
    assert version_satisfies(running_hermes_version(), HERMES_RANGE), running_hermes_version()


def test_plugin_context_registration_seams():
    from hermes_cli.plugins import PluginContext
    for name in ("register_cli_command", "register_dashboard_auth_provider"):
        assert callable(getattr(PluginContext, name, None)), name
    params = inspect.signature(PluginContext.register_cli_command).parameters
    assert {"name", "help", "setup_fn", "handler_fn"} <= set(params)


def test_dashboard_auth_provider_seams():
    from hermes_cli.dashboard_auth import list_providers  # noqa: F401
    from hermes_cli.dashboard_auth.base import (
        DashboardAuthProvider, LoginStart, ProviderError, RefreshExpiredError, Session, TokenPrincipal)  # noqa: F401
    from hermes_cli.dashboard_auth.token_auth import register_token_route
    for flag in ("supports_password", "supports_token", "supports_session"):
        assert hasattr(DashboardAuthProvider, flag), flag
    for method in ("verify_session", "start_login", "complete_login", "refresh_session", "revoke_session"):
        assert hasattr(DashboardAuthProvider, method), method
    assert _kwonly(DashboardAuthProvider.verify_session) == ["access_token"]
    assert list(inspect.signature(register_token_route).parameters) == ["path"]
    fields = [f.name for f in dataclasses.fields(Session)] if dataclasses.is_dataclass(Session) else []
    assert {"user_id", "provider", "access_token"} <= set(fields), fields
    tp = [f.name for f in dataclasses.fields(TokenPrincipal)] if dataclasses.is_dataclass(TokenPrincipal) else []
    assert {"provider", "scopes"} <= set(tp), tp


def test_ws_ticket_seams():
    from hermes_cli.dashboard_auth import ws_tickets
    assert hasattr(ws_tickets, "_lock") and isinstance(ws_tickets._tickets, dict)
    # ``install_ticket_limiter`` (run at plugin load) REPLACES ``ws_tickets.mint_ticket``, so
    # ``_kwonly(ws_tickets.mint_ticket)`` is the connector's wrapper, not core's function —
    # reading it here cannot see core move the seam. Read core through ``_hq_wrapped``.
    core = getattr(ws_tickets.mint_ticket, "_hq_wrapped", ws_tickets.mint_ticket)
    assert {"user_id", "provider", "extra"} <= set(_kwonly(core))
    # v0.23.1 added ``issuer`` and ``POST /api/auth/ws-ticket`` passes it; the wrapper forwards
    # whatever core declares (test_sockets proves the forwarding). 0.22.2 core has no ``issuer``
    # yet, so the assertion is gated on the installed version: this test must be green on the box
    # before the runtime is moved, not only after.
    from hermes_cli.plugins_manifest import running_hermes_version, version_satisfies
    if version_satisfies(running_hermes_version(), ">=0.23.1"):
        assert "issuer" in _kwonly(core), "core dropped the kwarg /api/auth/ws-ticket passes"
    ws_tickets._reset_for_tests()
    t = ws_tickets.mint_ticket(user_id="hq:contract", provider="hq-device")
    try:
        exp, info = ws_tickets._tickets[t]
        assert isinstance(exp, (int, float)) and info["user_id"] == "hq:contract"
    finally:
        ws_tickets._reset_for_tests()


def test_ws_ticket_route_resolves_mint_ticket_at_call_time():
    from hermes_cli.dashboard_auth import routes
    src = inspect.getsource(routes.api_auth_ws_ticket)
    assert "from hermes_cli.dashboard_auth.ws_tickets import" in src and "mint_ticket(" in src


def test_live_transport_registry_seams():
    tree = _tree("tui_gateway/server.py")
    assert {"_live_transports", "_live_transports_lock"} <= _module_assigns(tree)
    src = (AGENT_DIR / "tui_gateway/server.py").read_text(encoding="utf-8")
    assert "_live_transports.add(transport)" in src and "_live_transports.discard(transport)" in src


def test_ws_transport_attributes():
    tree = _tree("tui_gateway/ws.py")
    cls = next(n for n in ast.walk(tree) if isinstance(n, ast.ClassDef) and n.name == "WSTransport")
    init = next(n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name == "__init__")
    attrs = {t.attr for n in ast.walk(init) if isinstance(n, ast.Assign) for t in n.targets
             if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self"}
    assert {"_ws", "_loop", "auth_identity"} <= attrs, attrs


def test_web_server_state_seams():
    src = (AGENT_DIR / "hermes_cli/web_server.py").read_text(encoding="utf-8")
    assert "app.state.auth_required =" in src and "app.state.bound_host" in src


def test_yaml_reader_seam(tmp_path):
    from utils import fast_safe_load
    assert fast_safe_load("hq:\n  public_origin: https://hq.test\n") == {"hq": {"public_origin": "https://hq.test"}}


def test_config_write_seams(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    from hermes_cli.config import atomic_config_write, read_user_config_raw
    path = tmp_path / "config.yaml"
    path.write_text("# keep me\nmodel:\n  api_key: x  # and me\n", encoding="utf-8")
    data = read_user_config_raw(path)
    data["voice"] = {"client_direct": False}
    atomic_config_write(path, data)
    text = path.read_text(encoding="utf-8")
    assert "# keep me" in text and "# and me" in text and read_user_config_raw(path)["voice"] == {"client_direct": False}
    with pytest.raises(Exception):
        atomic_config_write(path, {"voice": {"client_direct": False}})  # would drop `model`


@pytest.mark.parametrize("mod", ["yaml"])
def test_connector_does_not_import_packages_hermes_does_not_ship(mod):
    """The plugin runs on Hermes' environment; it may only import stdlib, Hermes and its deps."""
    from conftest import PLUGIN_DIR
    for path in PLUGIN_DIR.rglob("*.py"):
        if "_vendor" in path.parts:
            continue
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            names = [a.name for a in node.names] if isinstance(node, ast.Import) else \
                [node.module or ""] if isinstance(node, ast.ImportFrom) else []
            assert not any(n == mod or n.startswith(mod + ".") for n in names), f"{path} imports {mod}"


# ---- C2 seams: observer hooks and the Kanban rows the connector reads -------------------------------

C2_HOOKS = ("on_human_input_request", "on_human_input_resolved", "kanban_task_blocked", "kanban_task_completed")


def test_c2_hook_names_are_valid_and_registrable():
    from hermes_cli.plugins import VALID_HOOKS, PluginContext
    assert set(C2_HOOKS) <= VALID_HOOKS
    assert callable(getattr(PluginContext, "register_hook", None))


def test_human_input_hook_payload_shape():
    """The connector keys on kind / request_id / session_id, and the resolved hook reuses the
    request_id. The prompt (redacted by core) is the only content and the connector drops it."""
    from tools import human_input_hooks
    seen = []
    orig = human_input_hooks._fire
    human_input_hooks._fire = lambda name, payload: seen.append((name, dict(payload)))
    try:
        with human_input_hooks.human_input_request("approval", prompt="echo hi") as req:
            req.outcome = "approved"
    finally:
        human_input_hooks._fire = orig
    (n1, p1), (n2, p2) = seen
    assert (n1, n2) == ("on_human_input_request", "on_human_input_resolved")
    assert {"kind", "request_id", "session_id", "prompt"} <= set(p1)
    assert p2["request_id"] == p1["request_id"] and p2["outcome"] == "approved"
    # Every core call site uses one of the kinds the connector maps.
    from hermes_hq_connector.outbox import HUMAN_INPUT_KINDS
    import re
    kinds = set()
    for rel in ("tools/approval_prompt.py", "tools/approval_gateway_wait.py", "tools/clarify_tool.py",
                "tools/terminal_tool_sudo.py"):
        kinds |= set(re.findall(r'human_input_request\("([a-z_]+)"', (AGENT_DIR / rel).read_text()))
    assert kinds == set(HUMAN_INPUT_KINDS), kinds


def test_kanban_blocked_hook_and_task_columns(tmp_path, monkeypatch):
    """``kanban_task_blocked`` fires with task_id/board/run_id after commit; the row carries
    ``block_kind`` (the hook does not) and ``task_events`` keeps the blocked reason."""
    for var in [v for v in os.environ if v.startswith("HERMES_KANBAN")]:
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("HERMES_KANBAN_HOME", str(tmp_path))
    from hermes_cli import kanban_db as kb
    from hermes_cli.kanban_db_connect import connect
    fired = []
    monkeypatch.setattr(kb, "_fire_kanban_lifecycle_hook", lambda event, task_id, **f: fired.append((event, task_id, f)))
    conn = connect(board="default")
    try:
        tid = kb.create_task(conn, title="q", assignee="meredith")
        kb.block_task(conn, tid, reason="why", kind="needs_input")
        row = conn.execute("SELECT status, block_kind FROM tasks WHERE id = ?", (tid,)).fetchone()
        assert (row["status"], row["block_kind"]) == ("blocked", "needs_input")
        ev = conn.execute("SELECT payload FROM task_events WHERE task_id = ? AND kind = 'blocked'", (tid,)).fetchone()
        assert '"why"' in ev["payload"]
    finally:
        conn.close()
    blocked = [f for e, t, f in fired if e == "kanban_task_blocked" and t == tid]
    assert blocked and {"board", "run_id", "assignee", "reason"} <= set(blocked[0])
    assert "kind" not in blocked[0]  # still true in 0.23.x: the connector must read the row
