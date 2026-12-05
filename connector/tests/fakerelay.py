"""A fake HQ push relay on loopback that enforces the hq-relay v1 request contract
(``docs/protocol/push-relay.md``) strictly and lets a test script its answers.

Strict on purpose: unknown members, a missing ``User-Agent`` prefix, a body over 4096 bytes or a
wrong ``Content-Type`` fail the request with the contract's error, so the connector's client is
tested against the contract and not against a lenient stub. ``test_push_real_relay.py`` runs the
same client against the real ``relay/hq_relay`` as well.
"""
from __future__ import annotations

import json
import re
import secrets
import threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional

ENROL_RE = re.compile(r"^hqre_[A-Za-z0-9_-]{43}$")
EVENT_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


def new_backend_id() -> str:
    while True:
        b = secrets.token_urlsafe(16)
        if b[0] not in "-_":
            return b


@dataclass
class FakeRelay:
    url: str = ""
    enrol_tokens: set = field(default_factory=set)
    backends: dict = field(default_factory=dict)  # key -> backend_id
    devices: dict = field(default_factory=dict)  # backend_id -> {token: platform}
    sends: list = field(default_factory=list)  # {"b", "e", "p", "tokens", "delivered": [...]} per POST /v1/events
    calls: list = field(default_factory=list)  # (method, path, status)
    headers_seen: list = field(default_factory=list)
    script: list = field(default_factory=list)  # queued (status, body, headers) for the next calls (any path)
    script_path: dict = field(default_factory=dict)  # "POST /v1/events" -> list of (status, body, headers)
    prune_tokens: set = field(default_factory=set)
    fail_tokens: set = field(default_factory=set)  # count as failed + retryable
    alert_cap: int = 10
    alerts: list = field(default_factory=list)
    lock: threading.Lock = field(default_factory=threading.Lock)

    def new_enrol_token(self) -> str:
        t = "hqre_" + secrets.token_urlsafe(32)
        self.enrol_tokens.add(t)
        return t

    def payloads(self) -> list[dict]:
        """What the relay would have handed FCM for each delivered device: {v, b, e, p}."""
        out = []
        for s in self.sends:
            for _t in s["delivered"]:
                out.append({"v": "1", "b": s["b"], "e": s["e"], "p": str(s["p"])})
        return out


def _handler(fake: FakeRelay):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _reply(self, status: int, body: Any = None, headers: Optional[dict] = None):
            data = json.dumps(body).encode() if body is not None else b""
            self.send_response(status)
            if data:
                self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            for k, v in (headers or {}).items():
                self.send_header(k, str(v))
            self.end_headers()
            if data:
                self.wfile.write(data)
            with fake.lock:
                fake.calls.append((self.command, self.path, status))

        def _body(self) -> tuple[Optional[dict], Optional[tuple]]:
            n = int(self.headers.get("Content-Length") or 0)
            if n > 4096:
                return None, (413, {"error": "too_large"})
            raw = self.rfile.read(n) if n else b""
            if not raw:
                return {}, None
            if self.headers.get("Content-Type") != "application/json":
                return None, (415, {"error": "unsupported_media_type"})
            try:
                body = json.loads(raw)
            except ValueError:
                return None, (400, {"error": "invalid_request"})
            if not isinstance(body, dict):
                return None, (400, {"error": "invalid_request"})
            return body, None

        def _key(self) -> str:
            v = self.headers.get("Authorization", "")
            return v[7:] if v.startswith("Bearer ") else ""

        def _handle(self):
            with fake.lock:
                fake.headers_seen.append(dict(self.headers))
            if not (self.headers.get("User-Agent") or "").startswith("hq-connector/"):
                return self._reply(400, {"error": "invalid_request"})
            route = f"{self.command} {self.path}"
            body, err = self._body()
            if err:
                return self._reply(*err)
            with fake.lock:
                queued = fake.script_path.get(route) or None
                scripted = queued.pop(0) if queued else (fake.script.pop(0) if fake.script else None)
            if scripted is not None:
                return self._reply(*scripted)
            if route == "GET /v1/health":
                return self._reply(200, {"ok": True})
            if route == "POST /v1/backends":
                tok = self._key()
                if body != {} or tok not in fake.enrol_tokens:
                    return self._reply(401 if body == {} else 400,
                                       {"error": "unauthorized" if body == {} else "invalid_request"})
                fake.enrol_tokens.discard(tok)
                b, k = new_backend_id(), "hqrk_" + secrets.token_urlsafe(32)
                fake.backends[k] = b
                fake.devices[b] = {}
                return self._reply(201, {"backend_id": b, "backend_key": k})
            b = fake.backends.get(self._key())
            if b is None:
                return self._reply(401, {"error": "unauthorized"})
            if route == "POST /v1/backend/rotate":
                k = "hqrk_" + secrets.token_urlsafe(32)
                del fake.backends[self._key()]
                fake.backends[k] = b
                return self._reply(200, {"backend_id": b, "backend_key": k})
            if route == "DELETE /v1/backend":
                del fake.backends[self._key()]
                fake.devices.pop(b, None)
                return self._reply(204)
            if route == "PUT /v1/devices":
                if set(body) != {"token", "platform"}:
                    return self._reply(400, {"error": "invalid_request"})
                if body["platform"] == "apns":
                    return self._reply(422, {"error": "platform_unavailable"})
                new = body["token"] not in fake.devices[b]
                fake.devices[b][body["token"]] = body["platform"]
                return self._reply(201 if new else 200, {"registered": True})
            if route == "DELETE /v1/devices":
                if set(body) != {"token"}:
                    return self._reply(400, {"error": "invalid_request"})
                fake.devices[b].pop(body["token"], None)
                return self._reply(204)
            if route == "POST /v1/events":
                if set(body) - {"e", "p", "tokens"} or not EVENT_RE.match(str(body.get("e", ""))) \
                        or body.get("p") not in (0, 1):
                    return self._reply(400, {"error": "invalid_request"})
                regs = fake.devices[b]
                wanted = body.get("tokens")
                if wanted is not None and not (isinstance(wanted, list) and 1 <= len(wanted) <= 50):
                    return self._reply(400, {"error": "invalid_request"})
                targets = [t for t in (wanted if wanted is not None else list(regs)) if t in regs]
                skipped = len(wanted) - len(targets) if wanted is not None else 0
                p = body["p"]
                if p == 1:
                    if len(fake.alerts) >= fake.alert_cap:
                        p = 0
                    else:
                        fake.alerts.append(body["e"])
                delivered, pruned, failed = [], [], 0
                for t in targets:
                    if t in fake.prune_tokens:
                        pruned.append(t)
                        regs.pop(t, None)
                    elif t in fake.fail_tokens:
                        failed += 1
                    else:
                        delivered.append(t)
                fake.sends.append({"b": b, "e": body["e"], "p": p, "tokens": wanted, "delivered": delivered})
                return self._reply(200, {"sent": len(delivered), "failed": failed, "skipped": skipped,
                                         "pruned": pruned, "p": p, "retryable": failed > 0})
            return self._reply(404, {"error": "not_found"})

        do_GET = do_POST = do_PUT = do_DELETE = _handle

    return H


def start() -> tuple[ThreadingHTTPServer, FakeRelay]:
    fake = FakeRelay()
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _handler(fake))
    srv.daemon_threads = True
    fake.url = f"http://127.0.0.1:{srv.server_address[1]}"
    threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    return srv, fake
