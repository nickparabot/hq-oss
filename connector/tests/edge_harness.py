"""Local mock HQ edge for ``doctor --edge`` tests (prior art: dev-backend/local-harness.sh).

One private Caddy (admin off, ``tls internal`` with its own CA, nothing installed into a trust store,
no root, nothing under /etc/caddy) serves several hostnames on one 127.0.0.1 port, all in front of
a mock upstream that answers like the real backend does to fake credentials (401 REST, 403 on a
WebSocket handshake, 400 when the Host header was not rewritten):

- ``hq.test``     the REAL ``dev-backend/00-hq-allowlist.caddy`` (only its log dir is redirected),
                  imported exactly as ``hermes hq setup``'s site block does.
- ``open.test``   a plain reverse proxy (no allowlist): deny rows must fail.
- ``deny.test``   ``respond 404`` for everything: the positive rows must fail.
- ``old.test``    the allowlist with the v1.5 changes removed (no @raw_path_bad, no section 2f):
                  the canaries E-21, E-22, E-33 must fail.
- ``nohost.test`` the allowlist with the Host rewrite pointing at the wrong name: E-26 gets 400.
- ``basic.test``  the allowlist behind ``basic_auth``: E-32 (WWW-Authenticate) must fail.
"""
from __future__ import annotations

import re
import shutil
import socket
import ssl
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ALLOWLIST = Path(__file__).resolve().parent.parent.parent / "dev-backend" / "00-hq-allowlist.caddy"
DASH_HOST = "dash.test"


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class _Upstream(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _any(self):
        n = int(self.headers.get("content-length") or 0)
        got = self.rfile.read(n) if n else b""
        if len(got) < n:
            return
        if (self.headers.get("host") or "") != DASH_HOST:
            return self._send(400, b"")
        if (self.headers.get("upgrade") or "").lower() == "websocket":
            return self._send(403, b"")
        self._send(401, b'{"detail":"unauthorized"}', extra=(("Set-Cookie", "leak=1"), ("Server", "uvicorn")))

    def _send(self, status, body, extra=()):
        self.send_response(status)
        for k, v in extra:
            self.send_header(k, v)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PATCH = do_DELETE = do_PUT = _any

    def log_message(self, format, *args):  # noqa: A002
        pass


def old_allowlist(text: str) -> str:
    """The allowlist as it was before v1.5: no @raw_path_bad, no section 2f; snippets renamed."""
    text = re.sub(r"\t@raw_path_bad .*?\n\thandle @raw_path_bad \{\n\t\trespond 404\n\t\}\n", "", text, flags=re.S)
    text = re.sub(r"\t# ---------- 2f\..*?(?=\t# ---------- 3\.)", "", text, flags=re.S)
    assert "handle @raw_path_bad" not in text and "@hq_projects_get" not in text
    for name in ("hq_allowlist", "hq_proxy", "hq_headers", "hq_log"):
        text = text.replace(f"({name})", f"(old_{name})").replace(f"import {name} ", f"import old_{name} ")
    return text


class Edge:
    def __init__(self, work: Path):
        self.work = work
        self.port = free_port()
        self.http_port = free_port()
        self.up_port = free_port()
        self.proc = None
        self.server = None

    @property
    def ca(self) -> Path:
        return self.work / "data" / "pki" / "authorities" / "local" / "root.crt"

    def ctx(self) -> ssl.SSLContext:
        ctx = ssl.create_default_context(cafile=str(self.ca))
        ctx.set_alpn_protocols(["http/1.1"])
        return ctx

    def start(self) -> "Edge":
        caddy = shutil.which("caddy")
        assert caddy, "caddy not on PATH"
        w = self.work
        w.mkdir(parents=True, exist_ok=True)
        self.server = ThreadingHTTPServer(("127.0.0.1", self.up_port), _Upstream)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        real = ALLOWLIST.read_text().replace("/var/log/caddy/", f"{w}/")
        (w / "00-hq-allowlist.caddy").write_text(real)
        (w / "old-allowlist.caddy").write_text(old_allowlist(real))
        pw = subprocess.run([caddy, "hash-password", "--plaintext", "x"], capture_output=True, text=True,
                            check=True).stdout.strip()
        up = f"127.0.0.1:{self.up_port}"
        (w / "Caddyfile").write_text(f"""{{
	admin off
	storage file_system {w}/data
	skip_install_trust
	local_certs
	https_port {self.port}
	http_port {self.http_port}
	auto_https disable_redirects
}}
import {w}/00-hq-allowlist.caddy
import {w}/old-allowlist.caddy
hq.test {{
	import hq_log hq-access.log
	import hq_headers
	import hq_allowlist {up} {DASH_HOST}
}}
open.test {{
	reverse_proxy {up} {{
		header_up Host {DASH_HOST}
	}}
}}
deny.test {{
	respond 404
}}
old.test {{
	import old_hq_log old-access.log
	import old_hq_headers
	import old_hq_allowlist {up} {DASH_HOST}
}}
nohost.test {{
	import hq_headers
	import hq_allowlist {up} wrong.test
}}
basic.test {{
	basic_auth {{
		x {pw}
	}}
	import hq_headers
	import hq_allowlist {up} {DASH_HOST}
}}
""")
        self.proc = subprocess.Popen([caddy, "run", "--config", str(w / "Caddyfile"), "--adapter", "caddyfile"],
                                     stdout=open(w / "caddy.out", "w"), stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError("caddy exited: " + (w / "caddy.out").read_text()[-2000:])
            if self.ca.is_file():
                try:
                    with socket.create_connection(("127.0.0.1", self.port), timeout=1) as s:
                        with self.ctx().wrap_socket(s, server_hostname="hq.test"):
                            return self
                except (OSError, ssl.SSLError):
                    pass
            time.sleep(0.2)
        raise RuntimeError("caddy did not come up: " + (w / "caddy.out").read_text()[-2000:])

    def origin(self, host: str) -> str:
        return f"https://{host}:{self.port}"

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        if self.server:
            self.server.shutdown()
            self.server.server_close()
