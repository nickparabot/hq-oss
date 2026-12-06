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
import time
from datetime import datetime, timezone
import re
from dataclasses import dataclass, field
from typing import Any, Mapping

from hq_broker.catalog import load_catalog
from hq_broker.composio import (
    AccountInfo,
    ApprovalRequested,
    ComposioError,
    ComposioHttpError,
    LinkResult,
    SessionGone,
    SessionInfo,
    SessionSpec,
    SessionTool,
    ToolFailed,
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
    failures: dict[str, str] = field(default_factory=dict)  # tool slug -> provider error text
    # what a session's own tool list reports (E2 read-back): version and schema hash per slug
    versions: dict[str, str] = field(default_factory=dict)  # slug -> version override
    hashes: dict[str, str] = field(default_factory=lambda: {
        t.slug: t.upstream_sha256 for t in load_catalog().tools.values()})
    extra_session_tools: list[str] = field(default_factory=list)  # Composio adds a tool (drift)
    deleted_sessions: list[str] = field(default_factory=list)
    session_versions: dict[str, dict[str, str]] = field(default_factory=dict)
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
        # the real API has no version field; the fake's sessions run tools at the current pin
        self.session_versions[session_id] = {k: "20261101_00" for k in payload["tools"]}
        return SessionInfo(session_id, config)

    def get_session(self, session_id: str) -> SessionInfo:
        self.calls.append(("get_session", session_id))
        if session_id not in self.sessions:
            raise ComposioError("404 session")
        return SessionInfo(session_id, self.sessions[session_id])

    def delete_session(self, session_id: str) -> None:
        self.calls.append(("delete_session", session_id))
        self.deleted_sessions.append(session_id)
        self.sessions.pop(session_id, None)

    def list_session_tools(self, session_id: str) -> list[SessionTool]:
        self.calls.append(("list_session_tools", session_id))
        config = self.sessions.get(session_id)
        if config is None:
            raise SessionGone("404 session")
        versions = {}
        for kit, section in config["tools"].items():
            for slug in section["enabled"]:
                versions[slug] = self.versions.get(slug, self.session_versions[session_id].get(kit, "?"))
        slugs = list(config["preload"]["tools"]) + list(self.extra_session_tools)
        return [SessionTool(s, versions.get(s, "20261101_00"), self.hashes.get(s, "0" * 64))
                for s in slugs]

    def expire(self, session_id: str) -> None:
        """Composio forgets a session (expiry)."""
        self.sessions.pop(session_id, None)

    def execute(self, session_id: str, tool_slug: str, arguments: Mapping[str, Any]) -> Any:
        self.calls.append(("execute", (session_id, tool_slug, dict(arguments))))
        config = self.sessions.get(session_id)
        if config is None:
            raise SessionGone("404 session")
        if tool_slug not in config["preload"]["tools"]:
            raise ComposioError("404 ToolRouterV2_ToolNotFound")
        if tool_slug in self.approval_tools:
            raise ApprovalRequested("input_required")
        if tool_slug in self.failures:
            raise ToolFailed(self.failures[tool_slug])
        return self.results.get(tool_slug, {"ok": True})

    # -- connected accounts (E3) ------------------------------------------------------------
    # Mirrors the v3.1 behaviour checked live (spike §12.3) and in the OpenAPI (2026-11-03):
    # link() makes a PRIVATE pending account and a reusable 10-minute link; the browser finishing
    # the provider consent produces a single-use `session_uri` on the project's verifier;
    # complete_auth(user_id, session_uri) activates it only if user_id owns that pending account,
    # else 404 (it masks cross-tenant); a second redemption is 404.

    auth_configs: dict[str, str] = field(default_factory=dict)  # ac_... -> toolkit slug
    owners: dict[str, str] = field(default_factory=dict)  # ca -> user_id
    session_uris: dict[str, str] = field(default_factory=dict)  # session_uri -> ca (unused ones)
    revocable: bool = True
    fail_delete: bool = False
    complete_returns: dict[str, tuple[str, str]] = field(default_factory=dict)  # override result

    def link(self, user_id: str, auth_config_id: str) -> LinkResult:
        check_payload({"user_id": user_id, "auth_config_id": auth_config_id})
        self.calls.append(("link", (user_id, auth_config_id)))
        ca = f"ca_fake{next(self._n):08d}"
        toolkit = self.auth_configs.get(auth_config_id, auth_config_id)
        self.accounts[ca] = AccountInfo(ca, user_id, toolkit, "INITIATED", "PRIVATE")
        self.owners[ca] = user_id
        expires = datetime.fromtimestamp(time.time() + 600, timezone.utc).isoformat().replace("+00:00", "Z")
        return LinkResult(ca, f"https://connect.composio.dev/link/lk_{ca}", expires)

    def consent(self, ca: str) -> str:
        """The person in the tab finished Google's consent for the pending account `ca`: Composio
        redirects the browser to the verifier with a fresh single-use session_uri."""
        uri = f"https://backend.composio.dev/api/v3.1/auth/session/as_{next(self._n):08d}{ca[-4:]}"
        self.session_uris[uri] = ca
        return uri

    def complete_auth(self, user_id: str, session_uri: str) -> tuple[str, str]:
        self.calls.append(("complete_auth", user_id))
        ca = self.session_uris.pop(session_uri, None)
        if ca is None or ca not in self.accounts or self.owners.get(ca) != user_id:
            raise ComposioHttpError(404, "auth_session_not_found")
        acc = self.accounts[ca]
        self.accounts[ca] = AccountInfo(ca, acc.user_id, acc.toolkit_slug, "ACTIVE", acc.account_type)
        return self.complete_returns.get(ca, (ca, acc.toolkit_slug))

    def get_account(self, connected_account_id: str) -> AccountInfo:
        self.calls.append(("get_account", connected_account_id))
        if connected_account_id not in self.accounts:
            raise ComposioError("404 account")
        return self.accounts[connected_account_id]

    def find_account(self, user_id: str, connected_account_id: str) -> AccountInfo | None:
        self.calls.append(("find_account", (user_id, connected_account_id)))
        acc = self.accounts.get(connected_account_id)
        if acc is None or self.owners.get(connected_account_id) != user_id:
            return None
        return acc

    def revoke_account(self, connected_account_id: str) -> bool:
        self.calls.append(("revoke_account", connected_account_id))
        acc = self.accounts.get(connected_account_id)
        if acc is None or not self.revocable:
            return False
        self.accounts[connected_account_id] = AccountInfo(acc.connected_account_id, acc.user_id,
                                                          acc.toolkit_slug, "REVOKED",
                                                          acc.account_type)
        return True

    def delete_account(self, connected_account_id: str) -> None:
        self.calls.append(("delete_account", connected_account_id))
        if self.fail_delete:
            raise ComposioError("composio unreachable")
        self.accounts.pop(connected_account_id, None)
        self.owners.pop(connected_account_id, None)

    def called(self, name: str) -> list:
        return [args for n, args in self.calls if n == name]
