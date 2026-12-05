"""Fakes for every test. No test talks to Composio or any network (E1 card: "Tests use a fake
Composio client"). E2/E3/E6/E7 extend FakeComposio rather than mocking per test.

FakeComposio mirrors the real v3.1 API where it matters for our rules (checked live on the test
project, spike §12): sessions echo their config back (with `enable` echoed as `enabled`, as the real
API does), unknown root keys are a 400, a tool outside the session's list is a 404, and the account
store is per project (any user_id is reachable by the key holder, which is why the broker scopes).
On top it enforces the locked rules so a regression fails loudly:
- `require_approval` anywhere in a session payload -> FakeComposioViolation;
- `instant` missing or not False -> violation;
- a `user_id` that is not the opaque `t_<40 hex>` form -> violation (SR-C4, AC-2);
- PII-looking values (an @, a phone-like digit run, a space) in any create payload -> violation.
"""

from __future__ import annotations

import itertools
import re
from dataclasses import dataclass, field
from typing import Any, Mapping

from hq_broker.composio import (
    AccountInfo,
    ApprovalRequested,
    ComposioError,
    LinkResult,
    SessionInfo,
    SessionSpec,
)
from hq_broker.identity import USER_ID_RE

SESSION_ROOT_KEYS = {
    "user_id", "toolkits", "auth_configs", "connected_accounts", "instant", "manage_connections",
    "tools", "tags", "workbench", "proxy_execute", "multi_account", "experimental", "preload",
    "hooks", "search", "execute",
}
PII_RE = re.compile(r"@|\+?\d[\d \-]{7,}\d|\s")


class FakeComposioViolation(AssertionError):
    """The broker sent something the locked rules forbid."""


def _walk(obj: Any, path: str = "$"):
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            yield f"{path}.{k}", k, v
            yield from _walk(v, f"{path}.{k}")
    elif isinstance(obj, (list, tuple)):
        for i, v in enumerate(obj):
            yield f"{path}[{i}]", None, v
            yield from _walk(v, f"{path}[{i}]")


def check_payload(payload: Mapping[str, Any]) -> None:
    for path, key, value in _walk(payload):
        if key == "require_approval":
            raise FakeComposioViolation(f"require_approval sent at {path} (SR-C31)")
        if key != "user_id" and isinstance(value, str) and PII_RE.search(value):
            raise FakeComposioViolation(f"PII-looking value at {path} (SR-C4, AC-2)")
    uid = payload.get("user_id")
    if uid is not None and not (isinstance(uid, str) and USER_ID_RE.fullmatch(uid)):
        raise FakeComposioViolation("user_id is not the opaque HMAC id (SR-C4)")


def _echo(section: Any) -> Any:
    """The real API echoes `enable` as `enabled` in toolkits/tools/manage_connections."""
    if isinstance(section, Mapping):
        return {("enabled" if k == "enable" else k): _echo(v) for k, v in section.items()}
    return section


@dataclass
class FakeComposio:
    calls: list[tuple[str, Any]] = field(default_factory=list)
    sessions: dict[str, dict] = field(default_factory=dict)
    accounts: dict[str, AccountInfo] = field(default_factory=dict)
    results: dict[str, Any] = field(default_factory=dict)  # tool slug -> canned result
    approval_tools: set[str] = field(default_factory=set)  # simulate input_required
    tamper: dict[str, Any] = field(default_factory=dict)  # merged into stored session config
    _n: Any = field(default_factory=lambda: itertools.count(1))

    # -- sessions ---------------------------------------------------------------------------

    def create_session(self, spec: SessionSpec) -> SessionInfo:
        payload = spec.payload()
        self.calls.append(("create_session", payload))
        unknown = set(payload) - SESSION_ROOT_KEYS
        if unknown:
            raise ComposioError(f"400 unknown keys {sorted(unknown)}")
        check_payload(payload)
        if payload.get("instant") is not False:
            raise FakeComposioViolation("instant must be sent as false on every session")
        session_id = f"trs_fake{next(self._n):08d}"
        config = {
            "user_id": payload["user_id"],
            "toolkits": _echo(payload["toolkits"]),
            "tools": {k: _echo(v) for k, v in payload["tools"].items()},
            "instant": payload["instant"],
            "manage_connections": _echo(payload["manage_connections"]),
            "workbench": payload["workbench"],
            "proxy_execute": payload["proxy_execute"],
            "multi_account": payload["multi_account"],
            "preload": payload["preload"],
            "search": payload["search"],
            "execute": payload["execute"],
        }
        config.update(self.tamper)
        self.sessions[session_id] = config
        return SessionInfo(session_id, config)

    def get_session(self, session_id: str) -> SessionInfo:
        self.calls.append(("get_session", session_id))
        if session_id not in self.sessions:
            raise ComposioError("404 session")
        return SessionInfo(session_id, self.sessions[session_id])

    def execute(self, session_id: str, tool_slug: str, arguments: Mapping[str, Any]) -> Any:
        self.calls.append(("execute", (session_id, tool_slug, dict(arguments))))
        config = self.sessions.get(session_id)
        if config is None:
            raise ComposioError("404 session")
        if tool_slug not in config["preload"]["tools"]:
            raise ComposioError("404 ToolRouterV2_ToolNotFound")
        if tool_slug in self.approval_tools:
            raise ApprovalRequested("input_required")
        return self.results.get(tool_slug, {"ok": True})

    # -- connected accounts -----------------------------------------------------------------

    def link(self, user_id: str, auth_config_id: str) -> LinkResult:
        check_payload({"user_id": user_id, "auth_config_id": auth_config_id})
        self.calls.append(("link", (user_id, auth_config_id)))
        ca = f"ca_fake{next(self._n):08d}"
        self.accounts[ca] = AccountInfo(ca, user_id, auth_config_id, "INITIATED", "PRIVATE")
        return LinkResult(ca, f"https://connect.composio.dev/link/lk_{ca}", "2026-11-03T00:10:00Z")

    def complete_auth(self, user_id: str, session_uri: str) -> tuple[str, str]:
        self.calls.append(("complete_auth", user_id))
        raise ComposioError("404 auth session not found or expired")

    def get_account(self, connected_account_id: str) -> AccountInfo:
        self.calls.append(("get_account", connected_account_id))
        if connected_account_id not in self.accounts:
            raise ComposioError("404 account")
        return self.accounts[connected_account_id]

    def delete_account(self, connected_account_id: str) -> None:
        self.calls.append(("delete_account", connected_account_id))
        self.accounts.pop(connected_account_id, None)
