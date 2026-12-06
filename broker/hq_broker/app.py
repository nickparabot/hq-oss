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
from starlette.responses import HTMLResponse, JSONResponse, Response
from starlette.routing import Route as StarletteRoute

from .calls import ToolGateway
from .config import Limits
from .connect import COOKIE, ConnectService, DevicePrincipal, Refused, TabResult
from .identity import BEARER_RE, ID_RE
from .mcp import McpEndpoint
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
    # "none" | "bearer" (tenant container) | "enrol" (phone: Visa owner token + new key) |
    # "device" (phone: enrolled device key over a broker challenge) | "tab" (browser tab: one-time
    # ticket, then the __Host- attempt cookie) | later: "webhook"
    auth: str
    id_params: tuple[IdParam, ...] = ()


ROUTES: tuple[RouteSpec, ...] = (
    RouteSpec("/healthz", ("GET",), "none"),
    # E2: Streamable-HTTP MCP for tenant Hermes (spike §3.4). Takes no tenant ids: tools come from
    # the bearer's own allow-list, and tool names are catalogue slugs, not tenant resources.
    RouteSpec("/mcp", ("POST", "GET", "DELETE"), "bearer"),
    RouteSpec("/v1/events", ("GET",), "bearer", (IdParam("query", "cursor", "event"),)),
    RouteSpec("/v1/events/ack", ("POST",), "bearer", (IdParam("body", "event_id", "event"),)),
    # E3 connect flow (spike §3.4, §5). Phone routes never accept a tenant bearer.
    RouteSpec("/v1/challenge", ("POST",), "none"),
    RouteSpec("/v1/devices/enrol", ("POST",), "enrol"),
    RouteSpec("/v1/apps", ("GET",), "device"),
    RouteSpec("/v1/connect/start", ("POST",), "device"),
    RouteSpec("/v1/connections/{connection_id}/disconnect", ("POST",), "device",
              (IdParam("path", "connection_id", "connection"),)),
    RouteSpec("/c/{ticket}", ("GET",), "tab", (IdParam("path", "ticket", "ticket"),)),
    RouteSpec("/v/visa", ("GET",), "tab"),
    RouteSpec("/v/oauth", ("GET",), "tab"),
)

PAGE_HEADERS = {
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; "
                               "frame-ancestors 'none'; form-action 'none'",
    "x-frame-options": "DENY",
}
NEUTRAL_PAGE = (
    "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>"
    "<title>HQ Connect</title><body style='font:18px system-ui;margin:2rem'>"
    "<h1 style='font-size:1.3rem'>This link can't be used</h1>"
    "<p>Nothing was connected. Go back to HQ and start again.</p>"
)
DONE_PAGE = (
    "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>"
    "<title>HQ Connect</title><body style='font:18px system-ui;margin:2rem'>"
    "<h1 style='font-size:1.3rem'>Connected</h1>"
    "<p>You can close this tab and go back to HQ.</p>"
)
COOKIE_RE = re.compile(r"[A-Za-z0-9_-]{43}")
TICKET_RE = re.compile(r"[A-Za-z0-9_-]{43}")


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
                 sleep: Callable[[float], Awaitable[None]] = anyio.sleep,
                 gateway: ToolGateway | None = None,
                 connect: ConnectService | None = None) -> None:
        self.store = store
        self.limits = limits or Limits()
        self._sleep = sleep
        self.mcp = McpEndpoint(gateway) if gateway is not None else None
        self.connect = connect  # None until G3/G5 config exists: connect routes answer 404
        handlers = {
            "/healthz": self.healthz,
            "/mcp": self.mcp_endpoint,
            "/v1/events": self.events,
            "/v1/events/ack": self.events_ack,
            "/v1/challenge": self.challenge,
            "/v1/devices/enrol": self.devices_enrol,
            "/v1/apps": self.apps,
            "/v1/connect/start": self.connect_start,
            "/v1/connections/{connection_id}/disconnect": self.connection_disconnect,
            "/c/{ticket}": self.tab_ticket,
            "/v/visa": self.tab_visa,
            "/v/oauth": self.tab_verifier,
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
            principal: Any = None
            if spec.auth in ("enrol", "device", "tab") or spec.path == "/v1/challenge":
                if self.connect is None:
                    return NOT_FOUND()  # off until G3/G5: indistinguishable from no route
            try:
                if spec.auth == "bearer":
                    principal = self._authenticate(request)
                    if isinstance(principal, Response):
                        return principal
                    request.scope["hqc.tenant"] = principal.tenant_id
                    if principal.tenant_status == "paused":
                        return error(403, "tenant_paused")  # BR-38: no calls at all
                elif spec.auth == "device":
                    raw = await read_raw(request, self.limits.max_body)
                    path = request.url.path + (f"?{request.url.query}" if request.url.query else "")
                    assert self.connect is not None
                    try:
                        principal = await anyio.to_thread.run_sync(
                            self.connect.authenticate_device,
                            request.headers.get("authorization", ""), request.method, path, raw)
                    except Refused as exc:
                        return error(exc.status, exc.code)
                    request.scope["hqc.tenant"] = principal.tenant_id
                    request.scope["hqc.raw"] = raw
                elif spec.auth not in ("none", "enrol", "tab"):  # pragma: no cover
                    raise RuntimeError(f"unhandled auth kind {spec.auth}")
                if "user_id" in request.query_params:
                    return USER_ID_REFUSED()
                return await fn(request, principal)
            except BodyTooLarge:
                return error(413, "too_large")
            except Refused as exc:
                return JSONResponse(exc.body(), status_code=exc.status)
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

    async def mcp_endpoint(self, request: Request, p: Principal) -> Response:
        if self.mcp is None:
            return error(503, "mcp_unavailable")
        return await self.mcp(request, p)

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


    # -- E3: phone routes (spike §3.4) --------------------------------------------------------

    async def challenge(self, request: Request, _p: None) -> Response:
        assert self.connect is not None
        chal = await anyio.to_thread.run_sync(self.connect.cs.mint_challenge)
        if chal is None:
            return error(429, "rate_limited")
        return JSONResponse({"challenge": chal, "expires_in": 120}, status_code=201)

    async def devices_enrol(self, request: Request, _p: None) -> Response:
        assert self.connect is not None
        raw = await read_raw(request, self.limits.max_body)
        body = _json(raw)
        if isinstance(body, dict) and "user_id" in body:
            return USER_ID_REFUSED()
        result = await anyio.to_thread.run_sync(
            self.connect.enrol, request.headers.get("authorization", ""), body)
        return JSONResponse(result, status_code=201)

    async def apps(self, request: Request, p: DevicePrincipal) -> Response:
        assert self.connect is not None
        return JSONResponse({"apps": await anyio.to_thread.run_sync(self.connect.apps, p)})

    async def connect_start(self, request: Request, p: DevicePrincipal) -> Response:
        assert self.connect is not None
        body = _json(request.scope["hqc.raw"])
        if not isinstance(body, dict):
            return error(400, "invalid_request")
        if "user_id" in body:
            return USER_ID_REFUSED()
        toolkit = body.get("app", body.get("toolkit"))  # identity fields are ignored
        if not isinstance(toolkit, str):
            return error(400, "invalid_request")
        tenant = self.connect.tenant_of(p)
        result = await anyio.to_thread.run_sync(
            lambda: self.connect.start(tenant, toolkit, origin="device",  # type: ignore[union-attr]
                                       device_key_id=p.device_key_id))
        return JSONResponse(result, status_code=201)

    async def connection_disconnect(self, request: Request, p: DevicePrincipal) -> Response:
        assert self.connect is not None
        body = _json(request.scope["hqc.raw"])
        if isinstance(body, dict) and "user_id" in body:
            return USER_ID_REFUSED()
        cn = request.path_params["connection_id"]
        if not (ID_RE.fullmatch(cn) and cn.startswith("cn_")):
            return NOT_FOUND()
        result = await anyio.to_thread.run_sync(self.connect.disconnect, p.tenant_id, cn)
        return NOT_FOUND() if result is None else JSONResponse(result)

    # -- E3: browser tab (spike §5 steps 4 and 6) ---------------------------------------------

    def _tab_response(self, r: TabResult) -> Response:
        if r.page is not None:
            resp: Response = HTMLResponse(DONE_PAGE if r.page == "done" else NEUTRAL_PAGE,
                                          status_code=r.status, headers=PAGE_HEADERS)
        else:
            resp = Response(status_code=r.status, headers={"location": r.location or "/"})
        if r.set_cookie is not None:
            value, max_age = r.set_cookie
            resp.headers.append("set-cookie", f"{COOKIE}={value}; Max-Age={max_age}; Path=/; "
                                              f"Secure; HttpOnly; SameSite=Lax")
        elif r.clear_cookie:
            resp.headers.append("set-cookie", f"{COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; "
                                              f"SameSite=Lax")
        return resp

    @staticmethod
    def _cookie(request: Request) -> str | None:
        value = request.cookies.get(COOKIE)
        return value if value and COOKIE_RE.fullmatch(value) else None

    async def tab_ticket(self, request: Request, _p: None) -> Response:
        assert self.connect is not None
        ticket = request.path_params["ticket"]
        if not TICKET_RE.fullmatch(ticket):
            return self._tab_response(TabResult.neutral())
        return self._tab_response(await anyio.to_thread.run_sync(self.connect.open_ticket, ticket))

    async def tab_visa(self, request: Request, _p: None) -> Response:
        assert self.connect is not None
        q = request.query_params
        params = {k: q[k] for k in ("code", "state", "error") if k in q and len(q[k]) <= 1024}
        r = await anyio.to_thread.run_sync(self.connect.visa_callback, self._cookie(request), params)
        return self._tab_response(r)

    async def tab_verifier(self, request: Request, _p: None) -> Response:
        assert self.connect is not None
        r = await anyio.to_thread.run_sync(self.connect.verifier_callback, self._cookie(request),
                                           request.query_params.get("session_uri"))
        return self._tab_response(r)


async def read_raw(request: Request, limit: int) -> bytes:
    length = request.headers.get("content-length")
    if length is not None and (not length.isdigit() or int(length) > limit):
        raise BodyTooLarge()
    chunks, size = [], 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > limit:
            raise BodyTooLarge()
        chunks.append(chunk)
    return b"".join(chunks)


def _json(raw: bytes) -> Any:
    return json.loads(raw) if raw else None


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
