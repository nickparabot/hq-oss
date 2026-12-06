"""A local fake Logto **Management API** for the P0 org-sync tests (no network).

Only the four calls ``orgs.LogtoClient`` makes, shaped like Logto 1.45:

    POST /oidc/token                                        client_credentials (Basic auth)
    GET  /api/organizations?page=&page_size=
    GET  /api/organizations/{id}/users?page=&page_size=
    GET  /api/organizations/{id}/users/{userId}/roles?page=&page_size=

The token endpoint checks the Basic credential, so a test can prove the client sends the secret
from the environment and never from config. ``requests`` records every call for assertions.
"""
from __future__ import annotations

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional
from urllib.parse import parse_qs, urlparse

CLIENT_ID = "m2m_hq_console"
CLIENT_SECRET = "test-only-secret"


class FakeLogtoManagement:
    def __init__(self, *, orgs: list[dict], users: dict[str, list[dict]],
                 roles: dict[tuple[str, str], list[str]], page_size: int = 100):
        self.orgs = orgs
        self.users = users
        self.roles = roles
        self.page_size = page_size
        self.requests: list[str] = []
        self.tokens_issued = 0
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None

    # ---- lifecycle ----
    def start(self) -> str:
        fake = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                pass

            def do_GET(self) -> None:  # noqa: N802
                fake._dispatch(self, "GET", b"")

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                fake._dispatch(self, "POST", self.rfile.read(length))

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self.base_url

    @property
    def base_url(self) -> str:
        assert self._server is not None, "start() first"
        return f"http://127.0.0.1:{self._server.server_address[1]}"

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    # ---- routing ----
    def _dispatch(self, h: BaseHTTPRequestHandler, method: str, body: bytes) -> None:
        url = urlparse(h.path)
        path = url.path
        query = parse_qs(url.query)
        self.requests.append(f"{method} {path}")
        if path == "/oidc/token" and method == "POST":
            return self._token(h, body)
        if not (h.headers.get("Authorization") or "").startswith("Bearer "):
            return self._json(h, 401, {"code": "auth.unauthorized", "message": "no bearer"})
        page = int((query.get("page") or ["1"])[0])
        size = int((query.get("page_size") or [str(self.page_size)])[0])
        parts = [p for p in path.split("/") if p]
        if parts[:2] == ["api", "organizations"] and len(parts) == 2:
            return self._json(h, 200, self._page(self.orgs, page, size))
        if parts[:2] == ["api", "organizations"] and len(parts) == 4 and parts[3] == "users":
            return self._json(h, 200, self._page(self.users.get(parts[2], []), page, size))
        if parts[:2] == ["api", "organizations"] and len(parts) == 6 and parts[5] == "roles":
            names = self.roles.get((parts[2], parts[4]), [])
            return self._json(h, 200, [{"id": f"role_{n}", "name": n} for n in names])
        return self._json(h, 404, {"code": "not_found", "message": path})

    def _page(self, rows: list[dict], page: int, size: int) -> list[dict]:
        start = (page - 1) * size
        return rows[start:start + size]

    def _token(self, h: BaseHTTPRequestHandler, body: bytes) -> None:
        auth = h.headers.get("Authorization") or ""
        if not auth.startswith("Basic "):
            return self._json(h, 401, {"error": "invalid_client"})
        try:
            user, _, secret = base64.b64decode(auth[6:]).decode().partition(":")
        except Exception:
            return self._json(h, 401, {"error": "invalid_client"})
        if user != CLIENT_ID or secret != CLIENT_SECRET:
            return self._json(h, 401, {"error": "invalid_client"})
        form = parse_qs(body.decode())
        if (form.get("grant_type") or [""])[0] != "client_credentials":
            return self._json(h, 400, {"error": "unsupported_grant_type"})
        self.tokens_issued += 1
        return self._json(h, 200, {"access_token": f"at_{self.tokens_issued}", "expires_in": 3600,
                                   "token_type": "Bearer", "scope": "all"})

    def _json(self, h: BaseHTTPRequestHandler, status: int, payload: Any) -> None:
        raw = json.dumps(payload).encode()
        h.send_response(status)
        h.send_header("Content-Type", "application/json")
        h.send_header("Content-Length", str(len(raw)))
        h.end_headers()
        h.wfile.write(raw)
