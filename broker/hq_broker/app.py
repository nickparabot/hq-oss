"""HTTP surface (ASGI, Starlette; served by uvicorn behind the Coolify proxy, TLS ends there).

`ROUTES` is the single list of what the broker answers (R-BROKER-1 condition 5: the contract routes
of spike §3.4 plus a health route with no data). Every other path is 404 from the broker itself.
Each route declares how it authenticates and which request fields name a resource; the tenancy
suite (tests/test_tenancy.py, SR-C25 / AC-6) reads this table, so a new route without a tenancy case
fails CI.

Identity comes only from the bearer (SR-C3): handlers get a `Principal` and pass it to the store,
which scopes every lookup. Identity-looking fields in a request (tenant, profile, ...) are never
read; a `user_id` anywhere in the query or body is refused with 400 (spec v1.3 AC-2). A foreign id
and an unknown id give the same 404 body.

Logs are one metadata line per request (method, route template, status, ms, tenant id). Never a
header, query string, body or bearer (SR-C22).
"""

from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

import anyio
from starlette.applications import Starlette
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route as StarletteRoute

from .config import Limits
from .identity import BEARER_RE, ID_RE
from .store import Principal, Store

log = logging.getLogger("hq_broker")

SECURITY_HEADERS = [
    (b"cache-control", b"no-store"),
    (b"strict-transport-security", b"max-age=31536000"),
    (b"x-content-type-options", b"nosniff"),
    (b"referrer-policy", b"no-referrer"),
]


@dataclass(frozen=True)
class IdParam:
    where: str  # "query" | "body" | "path"
    name: str
    kind: str  # resource kind, e.g. "event"


@dataclass(frozen=True)
class RouteSpec:
    path: str
    methods: tuple[str, ...]
    auth: str  # "none" | "bearer" | later: "device", "ticket", "webhook"
    id_params: tuple[IdParam, ...] = ()


ROUTES: tuple[RouteSpec, ...] = (
    RouteSpec("/healthz", ("GET",), "none"),
    RouteSpec("/v1/events", ("GET",), "bearer", (IdParam("query", "cursor", "event"),)),
    RouteSpec("/v1/events/ack", ("POST",), "bearer", (IdParam("body", "event_id", "event"),)),
)


def error(status: int, code: str, headers: dict[str, str] | None = None) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status, headers=headers)


NOT_FOUND = lambda: error(404, "not_found")  # noqa: E731  one body for unknown and foreign
# Spec v1.3 AC-2: no API accepts a user_id from a caller. The broker derives it from the bearer.
USER_ID_REFUSED = lambda: error(400, "user_id_not_accepted")  # noqa: E731


class BodyTooLarge(Exception):
    pass


async def read_json(request: Request, limit: int) -> Any:
    length = request.headers.get("content-length")
    if length is not None and (not length.isdigit() or int(length) > limit):
        raise BodyTooLarge()
    chunks, size = [], 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise BodyTooLarge()
        chunks.append(chunk)
    raw = b"".join(chunks)
    if not raw:
        return None
    return json.loads(raw)


class BrokerApp:
    def __init__(self, store: Store, limits: Limits | None = None,
                 sleep: Callable[[float], Awaitable[None]] = anyio.sleep) -> None:
        self.store = store
        self.limits = limits or Limits()
        self._sleep = sleep
        handlers = {
            "/healthz": self.healthz,
            "/v1/events": self.events,
            "/v1/events/ack": self.events_ack,
        }
        assert set(handlers) == {r.path for r in ROUTES}, "ROUTES and handlers disagree"
        routes = [
            StarletteRoute(r.path, self._wrap(r, handlers[r.path]), methods=list(r.methods))
            for r in ROUTES
        ]
        self.starlette = Starlette(
            routes=routes,
            exception_handlers={HTTPException: self._http_exception},
        )
        self.asgi = _EdgeMiddleware(self.starlette)

    # -- plumbing ---------------------------------------------------------------------------

    @staticmethod
    async def _http_exception(request: Request, exc: HTTPException) -> Response:
        if exc.status_code == 405:
            return error(405, "method_not_allowed")
        return error(404, "not_found") if exc.status_code == 404 else error(exc.status_code, "error")

    def _wrap(self, spec: RouteSpec, fn):
        async def endpoint(request: Request) -> Response:
            request.scope["hqc.route"] = spec.path
            principal = None
            if spec.auth == "bearer":
                principal = self._authenticate(request)
                if isinstance(principal, Response):
                    return principal
                request.scope["hqc.tenant"] = principal.tenant_id
                if principal.tenant_status == "paused":
                    return error(403, "tenant_paused")  # BR-38: no calls at all
            elif spec.auth != "none":  # pragma: no cover - later slices add their auth kinds
                raise RuntimeError(f"unhandled auth kind {spec.auth}")
            if "user_id" in request.query_params:
                return USER_ID_REFUSED()
            try:
                return await fn(request, principal)
            except BodyTooLarge:
                return error(413, "too_large")
            except (ValueError, UnicodeDecodeError):
                return error(400, "invalid_request")

        return endpoint

    def _authenticate(self, request: Request) -> Principal | Response:
        unauthorised = error(401, "unauthorized", {"WWW-Authenticate": "Bearer"})
        header = request.headers.get("authorization", "")
        scheme, _, token = header.partition(" ")
        if scheme.lower() != "bearer" or not BEARER_RE.fullmatch(token.strip()):
            return unauthorised
        principal = self.store.authenticate(token.strip())
        return principal if principal is not None else unauthorised

    # -- routes -----------------------------------------------------------------------------

    async def healthz(self, request: Request, _p: None) -> Response:
        return JSONResponse({"ok": True})

    async def events(self, request: Request, p: Principal) -> Response:
        """Long-poll for this profile's unacked events (spike §4.3; E7 fills the store)."""
        cursor = request.query_params.get("cursor") or None
        if cursor is not None and not (ID_RE.fullmatch(cursor) and cursor.startswith("ev_")):
            return NOT_FOUND()
        wait_s = request.query_params.get("wait", "0")
        if not re.fullmatch(r"\d{1,3}", wait_s):
            return error(400, "invalid_request")
        deadline = time.monotonic() + min(int(wait_s), self.limits.max_wait_s)
        while True:
            events = self.store.pending_events(p, cursor, self.limits.max_events_per_poll)
            if events is None:
                return NOT_FOUND()
            if events or time.monotonic() >= deadline:
                break
            await self._sleep(0.5)
        next_cursor = events[-1].event_id if events else cursor
        return JSONResponse({"events": [e.wire() for e in events], "cursor": next_cursor})

    async def events_ack(self, request: Request, p: Principal) -> Response:
        body = await read_json(request, self.limits.max_body)
        if not isinstance(body, dict):
            return error(400, "invalid_request")
        if "user_id" in body:
            return USER_ID_REFUSED()
        event_id = body.get("event_id")  # every other field, including identity ones, is ignored
        if not isinstance(event_id, str) or not ID_RE.fullmatch(event_id):
            return NOT_FOUND()
        if not self.store.ack_event(p, event_id):
            return NOT_FOUND()
        return JSONResponse({"ok": True})


class _EdgeMiddleware:
    """Security headers on every response (they hold behind any proxy) and the metadata log line."""

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        started = time.monotonic()
        status = {"code": 500}

        async def send_wrapper(message) -> None:
            if message["type"] == "http.response.start":
                status["code"] = message["status"]
                headers = [(k, v) for k, v in message.get("headers", []) if k.lower() != b"server"]
                headers.extend(SECURITY_HEADERS)
                message = {**message, "headers": headers}
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        except Exception:  # noqa: BLE001
            log.error("internal error on %s", scope.get("hqc.route", "-"))
            await JSONResponse({"error": "internal"}, status_code=500)(scope, receive, send_wrapper)
        finally:
            log.info(
                "%s %s %d %dms t=%s",
                scope.get("method", "-"),
                scope.get("hqc.route", "-"),
                status["code"],
                int((time.monotonic() - started) * 1000),
                scope.get("hqc.tenant", "-"),
            )
