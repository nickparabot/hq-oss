"""Production Composio client: stdlib HTTPS against the v3.1 API (spike §2.3, §5, §12).

- The key comes from the file secret (secretfile.Secret) and is revealed only into the `x-api-key`
  header of each request. It never reaches a log, an exception message or a response.
- Error messages carry the method, the route TEMPLATE, the HTTP status and Composio's error code
  only: never a body, a header, an id or an argument (SR-C22).
- Provider text from a failed tool run is handed to the caller as `ToolFailed.provider_message`
  (untrusted; it goes to the agent wrapped, never to a log).
- E2 owns the session calls (create/get/delete/list tools, execute). E3 owns the connected-account
  calls (link, complete_auth, find_account, get_account, revoke, delete).

Endpoints for the E3 calls (live v3.1 OpenAPI, https://backend.composio.dev/api/v3.1/openapi.json,
read 2026-11-03):
  POST   /api/v3.1/connected_accounts/link            {user_id, auth_config_id} -> 201
         {link_token, redirect_url, expires_at, connected_account_id, experimental.account_type}
  POST   /api/v3.1/connected_accounts/complete_auth   {session_uri, user_id} -> 200
         {connected_account_id, toolkit_slug}; 404 if unknown, expired, consumed or not ours
  GET    /api/v3.1/connected_accounts?user_ids=&connected_account_ids=   -> {items: [...]}
  POST   /api/v3.1/connected_accounts/{id}/revoke      best effort; 400 if the toolkit can't
  DELETE /api/v3.1/connected_accounts/{id}

Nothing in a request body names a person (SR-C4, AC-2): `link` sends no alias, no callback URL, no
connection_data, and never `SHARED`.

Tests never use this class (fake Composio, E1 card); `tests/test_composio_live.py` runs a read-only
check against the TEST project when explicitly enabled.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Mapping

from .composio import (
    AccountInfo,
    ApprovalRequested,
    ComposioError,
    ComposioHttpError,
    LinkResult,
    SessionGone,
    SessionInfo,
    SessionSpec,
    SessionTool,
    ToolBlocked,
    ToolFailed,
    canonical_sha256,
)
from .identity import USER_ID_RE
from .secretfile import Secret

DEFAULT_BASE = "https://backend.composio.dev"
SESSION_ID_RE = re.compile(r"trs_[A-Za-z0-9_-]{4,128}")
CA_RE = re.compile(r"ca_[A-Za-z0-9_-]{4,64}")
AC_RE = re.compile(r"ac_[A-Za-z0-9_-]{4,64}")
MAX_RESPONSE = 4 * 1024 * 1024


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # never follow a redirect with the key on it
        return None


class HttpComposio:
    def __init__(self, api_key: Secret, base: str = DEFAULT_BASE, timeout_s: float = 30.0) -> None:
        if not base.startswith("https://"):
            raise ValueError("the Composio base URL must be https")
        self._key = api_key
        self._base = base.rstrip("/")
        self._timeout = timeout_s
        self._opener = urllib.request.build_opener(_NoRedirect)

    def __repr__(self) -> str:
        return f"HttpComposio({self._base!r})"

    # -- plumbing ---------------------------------------------------------------------------

    def _call(self, method: str, template: str, path: str, body: Any = None,
              query: Mapping[str, str] | None = None) -> tuple[int, Any]:
        url = self._base + path + (("?" + urllib.parse.urlencode(query)) if query else "")
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(url, data=data, method=method, headers={
            "x-api-key": self._key.reveal().decode(),
            "accept": "application/json",
            "content-type": "application/json",
            "user-agent": "hq-connect-broker",
        })
        try:
            with self._opener.open(req, timeout=self._timeout) as resp:
                status, raw = resp.status, resp.read(MAX_RESPONSE + 1)
        except urllib.error.HTTPError as exc:
            try:
                status, raw = exc.code, exc.read(MAX_RESPONSE + 1) if exc.fp else b""
            finally:
                exc.close()  # an unclosed HTTPError leaks its socket
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise ComposioError(f"Composio {method} {template}: network error "
                                f"({exc.__class__.__name__})") from None
        if len(raw) > MAX_RESPONSE:
            raise ComposioError(f"Composio {method} {template}: response too large")
        try:
            payload = json.loads(raw) if raw else None
        except ValueError:
            payload = None
        return status, payload

    @staticmethod
    def _code(payload: Any) -> str:
        err = payload.get("error") if isinstance(payload, dict) else None
        code = err.get("slug") or err.get("code") if isinstance(err, dict) else None
        code = str(code) if code is not None else "-"
        return code if re.fullmatch(r"[A-Za-z0-9_.:-]{1,64}", code) else "-"

    def _fail(self, method: str, template: str, status: int, payload: Any) -> ComposioError:
        return ComposioError(f"Composio {method} {template}: HTTP {status} {self._code(payload)}")

    @staticmethod
    def _sid(session_id: str) -> str:
        if not SESSION_ID_RE.fullmatch(session_id):
            raise ComposioError("not a session id")
        return session_id

    @staticmethod
    def _ca(value: Any) -> str:
        if not isinstance(value, str) or not CA_RE.fullmatch(value):
            raise ComposioError("Composio: no connected account id")
        return value

    # -- sessions (E2) ----------------------------------------------------------------------

    def create_session(self, spec: SessionSpec) -> SessionInfo:
        t = "/api/v3.1/tool_router/session"
        status, payload = self._call("POST", t, t, spec.payload())
        if status not in (200, 201) or not isinstance(payload, dict):
            raise self._fail("POST", t, status, payload)
        sid, config = payload.get("session_id"), payload.get("config")
        if not isinstance(sid, str) or not isinstance(config, dict):
            raise ComposioError(f"Composio POST {t}: unexpected response shape")
        return SessionInfo(self._sid(sid), config)

    def get_session(self, session_id: str) -> SessionInfo:
        t = "/api/v3.1/tool_router/session/{id}"
        status, payload = self._call("GET", t, f"/api/v3.1/tool_router/session/{self._sid(session_id)}")
        if status == 404:
            raise SessionGone("session not found")
        if status != 200 or not isinstance(payload, dict):
            raise self._fail("GET", t, status, payload)
        return SessionInfo(session_id, payload.get("config") or {})

    def delete_session(self, session_id: str) -> None:
        t = "/api/v3.1/tool_router/session/{id}"
        status, payload = self._call("DELETE", t,
                                     f"/api/v3.1/tool_router/session/{self._sid(session_id)}")
        if status not in (200, 204, 404):
            raise self._fail("DELETE", t, status, payload)

    def list_session_tools(self, session_id: str) -> list[SessionTool]:
        t = "/api/v3.1/tool_router/session/{id}/tools"
        status, payload = self._call("GET", t,
                                     f"/api/v3.1/tool_router/session/{self._sid(session_id)}/tools",
                                     query={"limit": "1000"})
        if status == 404:
            raise SessionGone("session not found")
        if status != 200 or not isinstance(payload, dict):
            raise self._fail("GET", t, status, payload)
        if (payload.get("total_pages") or 1) != 1:
            raise ComposioError(f"Composio GET {t}: paginated tool list (unexpected)")
        out = []
        for it in payload.get("items") or []:
            out.append(SessionTool(str(it.get("slug")), str(it.get("version")),
                                   canonical_sha256(it.get("input_parameters") or {})))
        return out

    def execute(self, session_id: str, tool_slug: str, arguments: Mapping[str, Any]) -> Any:
        t = "/api/v3.1/tool_router/session/{id}/execute"
        status, payload = self._call(
            "POST", t, f"/api/v3.1/tool_router/session/{self._sid(session_id)}/execute",
            {"tool_slug": tool_slug, "arguments": dict(arguments)})
        if status == 404 and "session" in self._code(payload).lower():
            raise SessionGone("session not found")
        if status != 200 or not isinstance(payload, dict):
            raise self._fail("POST", t, status, payload)
        kind = payload.get("result_type")
        if kind == "completed":
            return payload.get("data")
        if kind == "failed":
            msg = payload.get("error")
            raise ToolFailed(msg if isinstance(msg, str) else "")
        if kind == "input_required":
            raise ApprovalRequested("input_required")
        if kind == "blocked":
            raise ToolBlocked("blocked by a session hook")
        raise ComposioError(f"Composio POST {t}: unknown result_type")

    # -- connected accounts (E3) ------------------------------------------------------------

    def link(self, user_id: str, auth_config_id: str) -> LinkResult:
        if not USER_ID_RE.fullmatch(user_id):
            raise ValueError("user_id must be the opaque HMAC id (SR-C4)")
        if not AC_RE.fullmatch(auth_config_id):
            raise ValueError("not an auth config id")
        t = "/api/v3.1/connected_accounts/link"
        status, payload = self._call("POST", t, t,
                                     {"user_id": user_id, "auth_config_id": auth_config_id})
        if status not in (200, 201) or not isinstance(payload, dict):
            raise self._fail("POST", t, status, payload)
        redirect = payload.get("redirect_url")
        expires = payload.get("expires_at")
        if not isinstance(redirect, str) or not redirect.startswith("https://"):
            raise ComposioError(f"Composio POST {t}: no https redirect_url")
        if not isinstance(expires, str):
            raise ComposioError(f"Composio POST {t}: no expires_at")
        account_type = (payload.get("experimental") or {}).get("account_type", "PRIVATE")
        if account_type != "PRIVATE":
            raise ComposioError(f"Composio POST {t}: created a non-PRIVATE account")
        return LinkResult(self._ca(payload.get("connected_account_id")), redirect, expires)

    def complete_auth(self, user_id: str, session_uri: str) -> tuple[str, str]:
        t = "/api/v3.1/connected_accounts/complete_auth"
        status, payload = self._call("POST", t, t,
                                     {"session_uri": session_uri, "user_id": user_id})
        if status in (400, 404):
            # The caller distinguishes "this session_uri is not ours/expired" by status.
            raise ComposioHttpError(status, self._code(payload))
        if status != 200 or not isinstance(payload, dict):
            raise self._fail("POST", t, status, payload)
        if not isinstance(payload.get("toolkit_slug"), str):
            raise ComposioError(f"Composio POST {t}: unexpected response shape")
        return self._ca(payload.get("connected_account_id")), payload["toolkit_slug"]

    def find_account(self, user_id: str, connected_account_id: str) -> AccountInfo | None:
        """Ownership proof: list with BOTH filters. A miss means "not this tenant's account"."""
        t = "/api/v3.1/connected_accounts"
        status, payload = self._call("GET", t, t, query={
            "user_ids": user_id, "connected_account_ids": self._ca(connected_account_id),
            "limit": "2"})
        if status != 200 or not isinstance(payload, dict):
            raise self._fail("GET", t, status, payload)
        items = payload.get("items")
        if not isinstance(items, list):
            raise ComposioError(f"Composio GET {t}: unexpected response shape")
        hits = [i for i in items if isinstance(i, dict) and i.get("id") == connected_account_id]
        if len(hits) != 1:
            return None
        item = hits[0]
        toolkit = (item.get("toolkit") or {}).get("slug", "")
        account_type = (item.get("experimental") or {}).get("account_type", "PRIVATE")
        return AccountInfo(connected_account_id, user_id, str(toolkit), str(item.get("status", "")),
                           str(account_type))

    def get_account(self, connected_account_id: str) -> AccountInfo:
        t = "/api/v3.1/connected_accounts/{id}"
        status, payload = self._call("GET", t,
                                     f"/api/v3.1/connected_accounts/{self._ca(connected_account_id)}")
        if status in (400, 404):
            raise ComposioHttpError(status, self._code(payload))
        if status != 200 or not isinstance(payload, dict):
            raise self._fail("GET", t, status, payload)
        return AccountInfo(connected_account_id, str(payload.get("user_id") or ""),
                           str((payload.get("toolkit") or {}).get("slug", "")),
                           str(payload.get("status", "")),
                           str((payload.get("experimental") or {}).get("account_type", "PRIVATE")))

    def revoke_account(self, connected_account_id: str) -> bool:
        """Best effort (SR-C17). False when the toolkit has no programmatic revocation (400) or
        the account is not in a revokable state (404/409)."""
        t = "/api/v3.1/connected_accounts/{id}/revoke"
        status, payload = self._call(
            "POST", t, f"/api/v3.1/connected_accounts/{self._ca(connected_account_id)}/revoke")
        if status in (200, 204):
            return True
        if status in (400, 404, 409):
            return False
        raise self._fail("POST", t, status, payload)

    def delete_account(self, connected_account_id: str) -> None:
        t = "/api/v3.1/connected_accounts/{id}"
        status, payload = self._call("DELETE", t,
                                     f"/api/v3.1/connected_accounts/{self._ca(connected_account_id)}")
        if status in (200, 204, 404):  # already gone is fine
            return
        raise self._fail("DELETE", t, status, payload)
