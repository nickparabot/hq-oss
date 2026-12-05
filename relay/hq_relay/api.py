"""Request handling, independent of the HTTP transport (server.py adapts it).

Contract: docs/protocol/push-relay.md. The authenticated backend is the only identity: no request
carries a backend_id, so a backend can't address another backend's devices (B.4).
"""

from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Mapping

from .config import Limits
from .providers import Outcome, ProviderUnavailable, PushProvider, push_data
from .ratelimit import MultiWindow, SlidingWindow
from .store import DeviceLimit, Store

KEY_RE = re.compile(r"^hqrk_[A-Za-z0-9_-]{43}$")
ENROL_RE = re.compile(r"^hqre_[A-Za-z0-9_-]{43}$")
EVENT_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
TOKEN_RE = {
    "fcm": re.compile(r"^[A-Za-z0-9_:.\-]{20,4096}$"),
    "apns": re.compile(r"^[0-9a-fA-F]{64,200}$"),
}
ANY_TOKEN_RE = re.compile(r"^[A-Za-z0-9_:.\-]{20,4096}$")

ROUTES: dict[str, tuple[str, ...]] = {
    "/v1/health": ("GET",),
    "/v1/backends": ("POST",),
    "/v1/backend/rotate": ("POST",),
    "/v1/backend": ("DELETE",),
    "/v1/devices": ("PUT", "DELETE"),
    "/v1/events": ("POST",),
}


@dataclass
class Response:
    status: int
    body: dict[str, Any] | None = None
    headers: dict[str, str] = field(default_factory=dict)
    # For the one log line (contract §8): ids and counts only.
    meta: dict[str, Any] = field(default_factory=dict)


class BadRequest(Exception):
    pass


class UnsupportedMediaType(Exception):
    pass


def error(status: int, code: str, retry_after: int | None = None) -> Response:
    body: dict[str, Any] = {"error": code}
    headers: dict[str, str] = {}
    if retry_after is not None:
        body["retry_after"] = retry_after
        headers["Retry-After"] = str(retry_after)
    return Response(status, body, headers)


def _parse_body(raw: bytes, content_type: str | None, allowed: set[str], required: set[str]) -> dict:
    if not raw:
        if required:
            raise BadRequest()
        return {}
    ctype = (content_type or "").split(";")[0].strip().lower()
    if ctype != "application/json":
        raise UnsupportedMediaType()
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise BadRequest() from None
    if not isinstance(doc, dict):
        raise BadRequest()
    keys = set(doc)
    if not keys <= allowed or not required <= keys:
        raise BadRequest()
    return doc


def _is_int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


class RelayApp:
    def __init__(
        self,
        store: Store,
        providers: Mapping[str, PushProvider],
        limits: Limits | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.store = store
        self.providers = dict(providers)
        self.limits = limits or Limits()
        lim = self.limits
        self._events = MultiWindow(lim.events, clock)
        self._registrations = MultiWindow(lim.registrations, clock)
        self._enrolments = MultiWindow(lim.enrolments_per_addr, clock)
        self._rotations = MultiWindow(lim.rotations, clock)
        self._auth_failures = SlidingWindow(*lim.auth_failures_per_addr, clock=clock)
        self._alerts = SlidingWindow(*lim.alerts, clock=clock)

    # -- entry -----------------------------------------------------------------------------

    def handle(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        body: bytes,
        client: str,
    ) -> Response:
        path = path.split("?", 1)[0]
        methods = ROUTES.get(path)
        if methods is None:
            return error(404, "not_found")
        if method not in methods:
            resp = error(405, "method_not_allowed")
            resp.headers["Allow"] = ", ".join(methods)
            return resp
        if path == "/v1/health":
            return Response(200, {"ok": True})

        wait = self._auth_failures.retry_after(client)
        if wait:
            return error(429, "rate_limited", wait)

        token = self._bearer(headers)
        if path == "/v1/backends":
            if token is None or not ENROL_RE.match(token):
                return self._unauthorized(client)
            return self._guard(lambda: self._enrol(token, headers, body, client))

        backend = self.store.backend_for_key(token) if token and KEY_RE.match(token) else None
        if backend is None:
            return self._unauthorized(client)
        handler = {
            ("POST", "/v1/backend/rotate"): self._rotate,
            ("DELETE", "/v1/backend"): self._leave,
            ("PUT", "/v1/devices"): self._register,
            ("DELETE", "/v1/devices"): self._unregister,
            ("POST", "/v1/events"): self._send,
        }[(method, path)]
        resp = self._guard(lambda: handler(backend, headers, body))
        resp.meta.setdefault("b", backend)
        return resp

    def _guard(self, fn: Callable[[], Response]) -> Response:
        try:
            return fn()
        except BadRequest:
            return error(400, "invalid_request")
        except UnsupportedMediaType:
            return error(415, "unsupported_media_type")

    @staticmethod
    def _bearer(headers: Mapping[str, str]) -> str | None:
        value = None
        for k, v in headers.items():
            if k.lower() == "authorization":
                value = v
                break
        if not value:
            return None
        scheme, _, cred = value.strip().partition(" ")
        if scheme.lower() != "bearer" or not cred.strip():
            return None
        return cred.strip()

    def _unauthorized(self, client: str) -> Response:
        self._auth_failures.hit(client)
        return error(401, "unauthorized")

    @staticmethod
    def _ctype(headers: Mapping[str, str]) -> str | None:
        for k, v in headers.items():
            if k.lower() == "content-type":
                return v
        return None

    def _empty_body(self, headers: Mapping[str, str], body: bytes) -> None:
        _parse_body(body, self._ctype(headers), set(), set())

    # -- endpoints -------------------------------------------------------------------------

    def _enrol(self, token: str, headers: Mapping[str, str], body: bytes, client: str) -> Response:
        self._empty_body(headers, body)
        wait = self._enrolments.take(client)
        if wait:
            return error(429, "rate_limited", wait)
        result = self.store.enrol(token)
        if result is None:
            return self._unauthorized(client)
        backend_id, key = result
        return Response(201, {"backend_id": backend_id, "backend_key": key}, meta={"b": backend_id})

    def _rotate(self, backend: str, headers: Mapping[str, str], body: bytes) -> Response:
        self._empty_body(headers, body)
        wait = self._rotations.take(backend)
        if wait:
            return error(429, "rate_limited", wait)
        key = self.store.rotate_key(backend)
        return Response(200, {"backend_id": backend, "backend_key": key})

    def _leave(self, backend: str, headers: Mapping[str, str], body: bytes) -> Response:
        self._empty_body(headers, body)
        self.store.delete_backend(backend)
        return Response(204)

    def _register(self, backend: str, headers: Mapping[str, str], body: bytes) -> Response:
        doc = _parse_body(body, self._ctype(headers), {"token", "platform"}, {"token", "platform"})
        token, platform = doc["token"], doc["platform"]
        if not isinstance(platform, str) or platform not in TOKEN_RE:
            raise BadRequest()
        if not isinstance(token, str) or not TOKEN_RE[platform].match(token):
            raise BadRequest()
        provider = self.providers.get(platform)
        if provider is None or not provider.available:
            return error(422, "platform_unavailable")
        wait = self._registrations.take(backend)
        if wait:
            return error(429, "rate_limited", wait)
        try:
            created = self.store.register(backend, token, platform, self.limits.max_devices)
        except DeviceLimit:
            return error(409, "device_limit")
        return Response(201 if created else 200, {"registered": True})

    def _unregister(self, backend: str, headers: Mapping[str, str], body: bytes) -> Response:
        doc = _parse_body(body, self._ctype(headers), {"token"}, {"token"})
        token = doc["token"]
        if not isinstance(token, str) or not ANY_TOKEN_RE.match(token):
            raise BadRequest()
        self.store.unregister(backend, [token])
        return Response(204)

    def _send(self, backend: str, headers: Mapping[str, str], body: bytes) -> Response:
        doc = _parse_body(body, self._ctype(headers), {"e", "p", "tokens"}, {"e", "p"})
        e, p = doc["e"], doc["p"]
        if not isinstance(e, str) or not EVENT_RE.match(e) or not _is_int(p) or p not in (0, 1):
            raise BadRequest()
        wanted: set[str] | None = None
        if "tokens" in doc:
            tokens = doc["tokens"]
            if (
                not isinstance(tokens, list)
                or not 1 <= len(tokens) <= self.limits.max_targets
                or not all(isinstance(t, str) and ANY_TOKEN_RE.match(t) for t in tokens)
                or len(set(tokens)) != len(tokens)
            ):
                raise BadRequest()
            wanted = set(tokens)

        wait = self._events.take(backend)
        if wait:
            return error(429, "rate_limited", wait)

        devices = self.store.devices(backend)
        if wanted is not None:
            devices = [d for d in devices if d[0] in wanted]
        skipped = 0 if wanted is None else len(wanted) - len(devices)

        delivered_p = p
        if p == 1 and self._alerts.take(backend):
            delivered_p = 0  # AC-44 backstop (contract §6)
        data = push_data(backend, e, delivered_p)

        sent = failed = 0
        pruned: list[str] = []
        retryable = unavailable = False
        for i, (token, platform) in enumerate(devices):
            provider = self.providers.get(platform)
            if provider is None or not provider.available:
                failed += 1
                continue
            try:
                outcome = provider.send(token, data, delivered_p == 1)
            except ProviderUnavailable:
                unavailable = True
                failed += len(devices) - i
                retryable = True
                break
            if outcome is Outcome.OK:
                sent += 1
            elif outcome is Outcome.DEAD_TOKEN:
                pruned.append(token)
            elif outcome is Outcome.TRANSIENT:
                failed += 1
                retryable = True
            else:
                failed += 1
        if pruned:
            self.store.unregister(backend, pruned)
        meta = {"sent": sent, "failed": failed, "pruned": len(pruned)}
        if unavailable and sent == 0 and not pruned:
            resp = error(503, "provider_unavailable")
            resp.meta.update(meta)
            return resp
        return Response(
            200,
            {
                "sent": sent,
                "failed": failed,
                "skipped": skipped,
                "pruned": pruned,
                "p": delivered_p,
                "retryable": retryable,
            },
            meta=meta,
        )
