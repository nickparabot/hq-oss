"""Composio boundary: the client interface the broker codes against, and the session builder.

Everything that talks to Composio goes through `ComposioClient`. Production gets a real HTTP
implementation in E2; every test uses `tests/fakes.py:FakeComposio`, which enforces the same locked
rules as the real API plus ours, so a regression fails in CI rather than against a live project.

Locked rules enforced here (HQ Connect E1 card, spike §2.3 and §12.4, SR-C4, SR-C9, SR-C31):
- `instant: false` is sent explicitly on every session (omission turns Instant Tools ON).
- The direct-tools preset: manage_connections, workbench, proxy execute, search, multi-execute and
  multi-account all off; tools preloaded from the allow-list, so the tool list equals it exactly.
- `require_approval` is never sent, at any depth. Holds live only in the broker (R4); a Composio
  approval is answerable by its caller, replayable and not bound to a user (spike §12.4).
- `input_required` from Composio is never relayed to a tenant: `execute` raises instead.
- `user_id` is the opaque HMAC id (identity.derive_user_id). Nothing else identifies a tenant.
- Every toolkit carries a pinned version (`YYYYMMDD_NN`, never "latest"). NOTE for E2: the v3.1
  session-create schema has no version field (checked against the live OpenAPI on 2026-11-03), so
  the pin is part of the broker's SessionSpec and config hash, gates the allow-list regeneration,
  and must be applied where Composio accepts it (direct execute `version`, SDK `toolkit_versions`).
- Session config is read back after create and compared (SR-C9 v1.1); a mismatch is fatal.
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from typing import Any, Mapping, Protocol

from .identity import USER_ID_RE

VERSION_RE = re.compile(r"\d{8}_\d{2}")
TOOLKIT_RE = re.compile(r"[a-z][a-z0-9_]{1,63}")
TOOL_RE = re.compile(r"[A-Z][A-Z0-9_]{1,127}")


class ComposioError(Exception):
    """A Composio call failed. Messages never carry keys, headers or response bodies."""


class ApprovalRequested(ComposioError):
    """Composio answered `input_required`. Never relayed to a tenant (SR-C31)."""


class SessionConfigMismatch(ComposioError):
    """The session Composio stored is not the one we asked for (SR-C9 v1.1)."""


@dataclass(frozen=True)
class ToolkitPolicy:
    version: str  # pinned toolkit version, e.g. 20261101_00
    tools: tuple[str, ...]  # allow-listed tool slugs for this toolkit

    def __post_init__(self) -> None:
        if not VERSION_RE.fullmatch(self.version):
            raise ValueError(f"toolkit version must be pinned (YYYYMMDD_NN), got {self.version!r}")
        for t in self.tools:
            if not TOOL_RE.fullmatch(t):
                raise ValueError(f"bad tool slug {t!r}")
            if t.startswith("COMPOSIO_"):
                raise ValueError(f"Composio meta tools are never allow-listed ({t})")


@dataclass(frozen=True)
class SessionSpec:
    """What one (tenant, profile) session may do. Built only by the broker."""

    user_id: str
    toolkits: Mapping[str, ToolkitPolicy] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if not USER_ID_RE.fullmatch(self.user_id):
            raise ValueError("user_id must be the opaque HMAC id (SR-C4)")
        for slug in self.toolkits:
            if not TOOLKIT_RE.fullmatch(slug):
                raise ValueError(f"bad toolkit slug {slug!r}")

    def allowed_tools(self) -> list[str]:
        return sorted(t for p in self.toolkits.values() for t in p.tools)

    def payload(self) -> dict:
        """The v3.1 `POST /tool_router/session` body. Unknown root keys are a 400 at Composio, so
        nothing here can silently widen a session."""
        slugs = sorted(self.toolkits)
        body = {
            "user_id": self.user_id,
            "toolkits": {"enable": slugs},  # explicit list; [] means none (spike §2.3)
            "tools": {s: {"enable": sorted(self.toolkits[s].tools)} for s in slugs},
            "preload": {"tools": self.allowed_tools()},
            "instant": False,
            "manage_connections": {"enable": False},
            "workbench": {"enable": False},
            "proxy_execute": {"enable": False},
            "search": {"enable": False},
            "execute": {"enable_multi_execute": False},
            "multi_account": {"enable": False},
        }
        assert_no_require_approval(body)
        return body

    def config_hash(self) -> str:
        """Hash over the payload AND the version pins (which the payload can't carry)."""
        doc = {
            "payload": self.payload(),
            "versions": {s: p.version for s, p in sorted(self.toolkits.items())},
        }
        raw = json.dumps(doc, sort_keys=True, separators=(",", ":")).encode()
        return "sha256:" + hashlib.sha256(raw).hexdigest()


def assert_no_require_approval(obj: Any, path: str = "$") -> None:
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            if k == "require_approval":
                raise ValueError(f"require_approval is never sent to Composio (at {path}.{k})")
            assert_no_require_approval(v, f"{path}.{k}")
    elif isinstance(obj, (list, tuple)):
        for i, v in enumerate(obj):
            assert_no_require_approval(v, f"{path}[{i}]")


def _flag(section: Any, name: str = "enable") -> Any:
    """Composio echoes `enable` back as `enabled` in some sections; accept either."""
    if not isinstance(section, Mapping):
        return None
    if name in section:
        return section[name]
    return section.get(name + "d")


def verify_session_config(spec: SessionSpec, config: Mapping[str, Any]) -> None:
    """Read-back check (SR-C9 v1.1) on the `config` Composio returns for a session."""
    problems = []
    if config.get("user_id") != spec.user_id:
        problems.append("user_id")
    if config.get("instant") is not False:
        problems.append("instant")
    for section in ("manage_connections", "workbench", "search", "multi_account"):
        if _flag(config.get(section)) is not False:
            problems.append(section)
    proxy = config.get("proxy_execute")
    if proxy is not None and _flag(proxy) is not False:
        problems.append("proxy_execute")
    if _flag(config.get("execute"), "enable_multi_execute") is not False:
        problems.append("execute.enable_multi_execute")
    if sorted(_flag(config.get("toolkits")) or []) != sorted(spec.toolkits):
        problems.append("toolkits")
    tools = config.get("tools") or {}
    for slug, policy in spec.toolkits.items():
        if sorted(_flag(tools.get(slug)) or []) != sorted(policy.tools):
            problems.append(f"tools.{slug}")
    extra = set(tools) - set(spec.toolkits)
    if extra:
        problems.append("tools(extra toolkits)")
    try:
        assert_no_require_approval(config)
    except ValueError:
        problems.append("require_approval")
    if problems:
        raise SessionConfigMismatch("session config mismatch: " + ", ".join(sorted(problems)))


@dataclass(frozen=True)
class SessionInfo:
    session_id: str  # trs_... broker-side only
    config: Mapping[str, Any]


@dataclass(frozen=True)
class LinkResult:
    connected_account_id: str
    redirect_url: str
    expires_at: str


@dataclass(frozen=True)
class AccountInfo:
    connected_account_id: str
    user_id: str
    toolkit_slug: str
    status: str
    account_type: str


class ComposioClient(Protocol):
    """The calls the broker makes. Implementations: tests/fakes.py (all tests), E2 real HTTP."""

    def create_session(self, spec: SessionSpec) -> SessionInfo: ...

    def get_session(self, session_id: str) -> SessionInfo: ...

    def execute(self, session_id: str, tool_slug: str, arguments: Mapping[str, Any]) -> Any: ...

    def link(self, user_id: str, auth_config_id: str) -> LinkResult: ...

    def complete_auth(self, user_id: str, session_uri: str) -> tuple[str, str]: ...

    def get_account(self, connected_account_id: str) -> AccountInfo: ...

    def delete_account(self, connected_account_id: str) -> None: ...


def open_session(client: ComposioClient, spec: SessionSpec) -> SessionInfo:
    """Create a session and refuse it unless the stored config is exactly what we asked for."""
    info = client.create_session(spec)
    verify_session_config(spec, info.config)
    return info
