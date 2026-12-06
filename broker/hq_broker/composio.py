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
- Every toolkit carries a pinned version (`YYYYMMDD_NN`, never "latest"). The v3.1 session-create
  schema has no version field (live OpenAPI, 2026-11-03), so the pin is enforced on read-back
  instead: after create, the session's own tool list must be exactly the allow-list, each tool at
  the pinned version, each upstream schema hash equal to the reviewed one (verify_session_tools).
  Any drift destroys the session and the call is refused (E2).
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

    status: int | None = None


class ComposioHttpError(ComposioError):
    """A non-2xx answer. `status` is the HTTP status; the message is status + Composio's error
    code at most (never a body, a header or an id we were sent)."""

    def __init__(self, status: int, code: str = "") -> None:
        super().__init__(f"composio http {status}" + (f" {code}" if code else ""))
        self.status = status
        self.code = code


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


class SessionGone(ComposioError):
    """Composio no longer knows the session (expired or deleted). The broker makes a new one."""


class ToolFailed(ComposioError):
    """The tool ran and failed (`result_type: failed`). `provider_message` is untrusted provider
    text: it may go to the agent, wrapped (SR-C18), and never into a log."""

    def __init__(self, provider_message: str = "") -> None:
        super().__init__("tool failed")
        self.provider_message = provider_message


class ToolBlocked(ComposioError):
    """A Composio session hook blocked the call. We set no hooks, so this is drift."""


@dataclass(frozen=True)
class SessionInfo:
    session_id: str  # trs_... broker-side only
    config: Mapping[str, Any]


@dataclass(frozen=True)
class SessionTool:
    """One tool as a session actually exposes it (GET /tool_router/session/{id}/tools)."""

    slug: str
    version: str
    input_sha256: str  # canonical_sha256(input_parameters), same as bin/catalog-regen


def canonical_sha256(obj: Any) -> str:
    raw = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    return hashlib.sha256(raw).hexdigest()


def verify_session_tools(spec: SessionSpec, tools: list[SessionTool],
                         expected_sha256: Mapping[str, str]) -> None:
    """The session's real tool set equals the allow-list, every tool is at the pinned version, and
    its upstream schema is the one we reviewed (SR-C9, SR-C19, BR-8b). The v3.1 session API takes
    no version, so this read-back is where the pin is enforced: drift fails closed."""
    problems = []
    got = {t.slug: t for t in tools}
    want = set(spec.allowed_tools())
    if set(got) != want:
        problems.append("tool set")
    versions = {slug: p.version for p in spec.toolkits.values() for slug in p.tools}
    for slug, t in got.items():
        if slug in versions and t.version != versions[slug]:
            problems.append(f"{slug} version")
        if slug in expected_sha256 and t.input_sha256 != expected_sha256[slug]:
            problems.append(f"{slug} schema")
    if problems:
        raise SessionConfigMismatch("session tools mismatch: " + ", ".join(sorted(problems)))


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
    """The calls the broker makes. Implementations: tests/fakes.py (all tests),
    composio_http.HttpComposio (production)."""

    def create_session(self, spec: SessionSpec) -> SessionInfo: ...

    def get_session(self, session_id: str) -> SessionInfo: ...

    def delete_session(self, session_id: str) -> None: ...

    def list_session_tools(self, session_id: str) -> list[SessionTool]: ...

    def execute(self, session_id: str, tool_slug: str, arguments: Mapping[str, Any]) -> Any:
        """The `data` of a completed call. Raises ToolFailed, ApprovalRequested (never relayed),
        ToolBlocked, SessionGone or ComposioError."""
        ...

    def link(self, user_id: str, auth_config_id: str) -> LinkResult: ...

    def complete_auth(self, user_id: str, session_uri: str) -> tuple[str, str]: ...

    def get_account(self, connected_account_id: str) -> AccountInfo: ...

    def delete_account(self, connected_account_id: str) -> None: ...

    # E3 (connect flow). `find_account` is how the broker proves ownership: Composio's single-
    # account GET no longer returns `user_id` (deprecated in the v3.1 OpenAPI, 2026-11-03: "you
    # will only be able to read via userId"), so the broker lists with BOTH filters,
    # `user_ids=<uid>&connected_account_ids=<ca>`, and a miss means "not this tenant's account".

    def find_account(self, user_id: str, connected_account_id: str) -> AccountInfo | None: ...

    def revoke_account(self, connected_account_id: str) -> bool: ...


def open_session(client: ComposioClient, spec: SessionSpec,
                 expected_sha256: Mapping[str, str] | None = None) -> SessionInfo:
    """Create a session and refuse it unless the stored config is exactly what we asked for and,
    when `expected_sha256` is given, its real tools are the pinned, reviewed ones. A refused session
    is deleted at Composio (best effort) and never stored (spec AC-68: destroyed, call refused)."""
    info = client.create_session(spec)
    try:
        verify_session_config(spec, info.config)
        if expected_sha256 is not None:
            verify_session_tools(spec, client.list_session_tools(info.session_id), expected_sha256)
    except SessionConfigMismatch:
        try:
            client.delete_session(info.session_id)
        except ComposioError:
            pass
        raise
    return info
