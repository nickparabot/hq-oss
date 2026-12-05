"""HTTP transport: a small threaded stdlib server behind the Coolify proxy (TLS ends there)."""

from __future__ import annotations

import json
import logging
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from .api import ROUTES, RelayApp, Response, error

log = logging.getLogger("hq_relay")


def client_address(peer: str, forwarded_for: str | None, trust_proxy: bool) -> str:
    """The TCP peer, or behind our proxy the last X-Forwarded-For hop (the proxy appends it)."""
    if trust_proxy and forwarded_for:
        last = forwarded_for.split(",")[-1].strip()
        if last:
            return last
    return peer


class RelayServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address: tuple[str, int], app: RelayApp, trust_proxy: bool = False):
        super().__init__(address, RelayHandler)
        self.app = app
        self.trust_proxy = trust_proxy


class RelayHandler(BaseHTTPRequestHandler):
    server: RelayServer
    server_version = "hq-relay"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = 15

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return  # the stdlib line includes the request line; we log our own (contract §8)

    def _respond(self, resp: Response, started: float, close: bool = False) -> None:
        payload = b"" if resp.body is None else json.dumps(resp.body, separators=(",", ":")).encode()
        self.send_response(resp.status)
        if payload:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        # Edge headers live here, not in a proxy config, so they hold behind any proxy (R-RELAY-1).
        self.send_header("Strict-Transport-Security", "max-age=31536000")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in resp.headers.items():
            self.send_header(k, v)
        if close:
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if payload:
            self.wfile.write(payload)
        route = self.path.split("?", 1)[0]
        m = resp.meta
        log.info(
            "%s %s %d %dms b=%s sent=%s failed=%s pruned=%s",
            self.command,
            route if route in ROUTES else "-",
            resp.status,
            int((time.monotonic() - started) * 1000),
            m.get("b", "-"),
            m.get("sent", "-"),
            m.get("failed", "-"),
            m.get("pruned", "-"),
        )

    def _handle(self) -> None:
        started = time.monotonic()
        app = self.server.app
        if self.headers.get("Transfer-Encoding"):
            return self._respond(error(411, "length_required"), started, close=True)
        length_s = self.headers.get("Content-Length")
        body = b""
        if length_s is not None:
            try:
                length = int(length_s)
                if length < 0:
                    raise ValueError
            except ValueError:
                return self._respond(error(400, "invalid_request"), started, close=True)
            if length > app.limits.max_body:
                return self._respond(error(413, "too_large"), started, close=True)
            body = self.rfile.read(length)
        client = client_address(
            self.client_address[0], self.headers.get("X-Forwarded-For"), self.server.trust_proxy
        )
        try:
            resp = app.handle(self.command, self.path, dict(self.headers.items()), body, client)
        except Exception:  # noqa: BLE001
            log.exception("internal error")
            resp = error(500, "internal")
        self._respond(resp, started)

    do_GET = do_POST = do_PUT = do_DELETE = _handle  # noqa: N815
