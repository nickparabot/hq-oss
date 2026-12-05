"""``hermes hq doctor --edge https://<host>``: an outside-style probe of the HQ edge (BYO-15).

Implements the 36-row subset in the BYO security baseline (security/deliverables/
2026-11-03-hq-byo-baseline.md section 2, rows E-1..E-36). It proves five things: default-deny is
in place, the credential-shape filter is in place, the backend is behind it (positive rows: a
proxy that 404s everything fails them), the allowlist is the current version (v1.5 canaries
E-21, E-22, E-33) and nobody added an auth layer (no WWW-Authenticate, bare denies, headers).

Probe rules (baseline 2.2), each enforced below:

- Fake credentials only, generated per run like ``dev-backend/test-matrix.sh``: nothing here can
  authenticate. Read-only: no row can create, change or delete anything.
- TLS verified with Python's default context (system CAs, hostname check). No ``-k``. A bad
  certificate is a FAIL ("the phone will refuse it too").
- HTTP/1.1 on every row. ``http.client`` speaks only HTTP/1.1 and we pin ALPN to ``http/1.1``, so
  WebSocket upgrade rows can't be silently carried over h2 (where routed WS rows would read 404
  and blocked WS rows would pass trivially). E-28/E-29 prove the pin works.
- Raw paths sent as-is (``http.client`` does no normalisation). No redirects followed.
- 15 s per row. A timeout on a row that expects a status is a FAIL.
- "Bare 404" = status 404 and an empty body.
- Output names the row id, the request and the status only: never response bodies or header
  values (the operator pastes this output into issues and chats).
- Every resolved address, IPv4 and IPv6 (BYO-S8): a row passes only if it passes on all of them.

Pure stdlib, no Hermes import: operators can run it from a laptop without Hermes::

    python3 edge_probe.py https://hq.example.com [--connect-to IP] [--json]

Keep in sync with the allowlist (SA-9): an allowlist version bump updates the canary rows
(E-21, E-22, E-33) in the same PR, reviewed by Security.
"""
from __future__ import annotations

import base64
import http.client
import ipaddress
import json
import os
import secrets
import socket
import ssl
import sys
from dataclasses import dataclass, field
from typing import Callable, Optional
from urllib.parse import urlsplit

ALLOWLIST_VERSION = "v1.5"
ROW_TIMEOUT_S = 15.0
HQ = "/api/plugins/hq"
DEFAULT_DASHBOARD_PORT = 9119
API_SERVER_PORT = 8642
CADDY_ADMIN_PORT = 2019


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _header(typ: str) -> str:
    # Same bytes as constants._header_segment (SA-4): compact JSON, alg first.
    return _b64url(json.dumps({"alg": "ES256", "typ": typ}, separators=(",", ":")).encode())


DEVICE_HEADER = _header("hq-device+jwt")
PAIR_HEADER = _header("hq-pair+jwt")


@dataclass
class Creds:
    """Fake, well-shaped credentials for one run (baseline 2.3). None of them can authenticate."""
    dev: str
    pair: str
    basic: str
    ticket: str

    @classmethod
    def fresh(cls) -> "Creds":
        sig = _b64url(secrets.token_bytes(64))  # 86 chars, the ES256 r||s length
        body = _b64url(secrets.token_bytes(48))
        basic = _b64url(b'{"sub":"x","kind":"access","exp":9999999999}') + _b64url(secrets.token_bytes(32))
        return cls(dev=f"Bearer {DEVICE_HEADER}.{body}.{sig}", pair=f"Bearer {PAIR_HEADER}.{body}.{sig}",
                   basic=f"Bearer {basic}", ticket=_b64url(secrets.token_bytes(32))[:43])


# ---- rows ----------------------------------------------------------------------------------------

@dataclass(frozen=True)
class Row:
    id: str
    label: str
    method: str
    path: str
    expect: int
    bare: bool = False  # expect an empty body too (a Caddy `respond 404`)
    auth: str = ""  # "", "dev", "pair", "basic", "basic_http"
    headers: tuple[tuple[str, str], ...] = ()
    body: bytes = b""
    ws: str = ""  # "" = not a WebSocket row; "none" = upgrade without subprotocol; "ticket" = ticket subprotocol
    group: str = ""
    hint: str = ""


H_PASSTHROUGH = ("Your proxy is passing everything through. Install the allowlist file setup wrote, and make "
                 "sure the HQ site block imports it.")
H_NOT_EDGE = ("Something other than the HQ edge is answering. Check the hostname points at this box and the "
              "site block is loaded.")
H_REFUSING = ("The edge is refusing routes it should allow. Old allowlist, a hand edit, or Caddy didn't "
              "reload.")
H_OLD = "Your allowlist is older than this connector. Install the allowlist file setup wrote and reload Caddy."
H_HOST = "Host rewrite missing: the site block must send your `dashboard.public_url` host upstream."
H_WS = ("WebSocket upgrade isn't reaching the backend. If only these fail, a proxy in front of Caddy may be "
        "speaking HTTP/2 to it.")
H_AUTH_LAYER = "Something added auth or changed headers on the HQ hostname. Remove it; HQ has its own auth."
H_TLS = "Your certificate isn't valid for this name. The phone will refuse it too."
H_URL_CREDS = ("Credentials in the URL are not refused. Install the allowlist file setup wrote, unmodified, and "
               "reload Caddy.")
H_BODY_CAP = "Body size caps are missing. Install the allowlist file setup wrote, unmodified, and reload Caddy."
H_SHAPE = ("An allowed route accepts the wrong credential shape. Install the allowlist file setup wrote, "
           "unmodified, and reload Caddy.")
H_OLD_CANON = ("Encoded or dot-segment paths are routed: your allowlist predates v1.5 (@raw_path_bad). Install "
               "the allowlist file setup wrote and reload Caddy.")

_WS_TICKET = "ticket"


def build_rows(c: Creds) -> list[Row]:
    big = b"\0" * 20480
    rows = [
        # A. Default-deny (expect bare 404).
        Row("E-1", "GET / (no auth): SPA not served", "GET", "/", 404, True, group="A"),
        Row("E-2", "GET /login (no auth): login page not served", "GET", "/login", 404, True, group="A"),
        Row("E-3", "POST /auth/password-login (no auth): password login unreachable", "POST",
            "/auth/password-login", 404, True, headers=(("Content-Type", "application/json"),),
            body=b'{"provider":"basic","username":"x","password":"y"}', group="A"),
        Row("E-4", "GET /api/status: closed", "GET", "/api/status", 404, True, "dev", group="A"),
        Row("E-5", "GET /api/config: closed", "GET", "/api/config", 404, True, "dev", group="A"),
        Row("E-6", "GET /api/env: closed", "GET", "/api/env", 404, True, "dev", group="A"),
        Row("E-7", "GET /api/audio/voice-config: closed", "GET", "/api/audio/voice-config", 404, True, "dev", group="A"),
        Row("E-8", "GET hq/admin/pairings: pairing admin never on the edge", "GET", f"{HQ}/admin/pairings", 404,
            True, "dev", group="A"),
        Row("E-9", "POST /api/plugins/kanban/tasks: write routes outside the list closed", "POST",
            "/api/plugins/kanban/tasks", 404, True, "dev", group="A"),
        Row("E-10", "WS /api/pty (ticket subprotocol): terminal never reachable", "GET", "/api/pty", 404, True,
            ws=_WS_TICKET, group="A"),
        # B. Credential-shape filter.
        Row("E-11", "GET hq/capabilities, no Authorization", "GET", f"{HQ}/capabilities", 404, True, group="B"),
        Row("E-12", "GET hq/capabilities, basic-shaped bearer", "GET", f"{HQ}/capabilities", 404, True, "basic",
            group="B"),
        Row("E-13", "GET hq/capabilities, HTTP Basic", "GET", f"{HQ}/capabilities", 404, True, "basic_http",
            group="B"),
        Row("E-14", "GET hq/capabilities, cookie only", "GET", f"{HQ}/capabilities", 404, True,
            headers=(("Cookie", "hermes_session=x"),), group="B"),
        Row("E-15", "GET hq/capabilities, pair token", "GET", f"{HQ}/capabilities", 404, True, "pair", group="B"),
        Row("E-16", "POST hq/pair/redeem, device token", "POST", f"{HQ}/pair/redeem", 404, True, "dev", group="B"),
        Row("E-17", "GET /api/plugins/kanban/board?token=x: credentials in the URL refused", "GET",
            "/api/plugins/kanban/board?token=x", 400, False, "dev", group="B"),
        Row("E-18", "WS /api/ws?internal=x: refused", "GET", "/api/ws?internal=x", 400, False, ws=_WS_TICKET,
            group="B"),
        Row("E-19", "WS /api/ws?ticket=<t>: ticket only in the subprotocol", "GET", f"/api/ws?ticket={c.ticket}",
            404, True, ws=_WS_TICKET, group="B"),
        Row("E-20", "WS /api/ws, no subprotocol: no ticketless upgrade", "GET", "/api/ws", 404, True, ws="none",
            group="B"),
        # C. Path canonicalisation (v1.5), raw.
        Row("E-21", "GET encoded traversal to hq/capabilities (v1.5 canary)", "GET",
            "/api/files/x%2F..%2F..%2F..%2Fapi%2Fplugins%2Fhq%2Fcapabilities", 404, True, "dev", group="C"),
        Row("E-22", "GET hq/./capabilities (v1.5 canary)", "GET", f"{HQ}/./capabilities", 404, True, "dev",
            group="C"),
        Row("E-23", "GET hq/projects/../admin/pairings", "GET", f"{HQ}/projects/../admin/pairings", 404, True, "dev",
            group="C"),
        Row("E-24", "DELETE hq/x/%2E%2E%2Fdevices%2Fd_1 (cleans to an allowed write)", "DELETE",
            f"{HQ}/x/%2E%2E%2Fdevices%2Fd_1", 404, True, "dev", group="C"),
        # D. The backend is behind it.
        Row("E-25", "POST hq/pair/redeem (pair-shaped): reaches the connector", "POST", f"{HQ}/pair/redeem", 401,
            False, "pair", headers=(("Content-Type", "application/json"),), body=b"{}", group="D"),
        Row("E-26", "GET hq/capabilities + Cookie/Origin/X-Forwarded-Prefix: reaches the connector", "GET",
            f"{HQ}/capabilities", 401, False, "dev",
            headers=(("Cookie", "hermes_session=x"), ("Origin", "https://evil.example"),
                     ("X-Forwarded-Prefix", "/evil")), group="D"),
        Row("E-27", "POST /api/auth/ws-ticket: reaches the dashboard", "POST", "/api/auth/ws-ticket", 401, False,
            "dev", group="D"),
        Row("E-28", "WS /api/ws (ticket subprotocol, HTTP/1.1): reaches the dashboard", "GET", "/api/ws", 403,
            False, ws=_WS_TICKET, group="D"),
        Row("E-29", "WS /api/plugins/kanban/events (HTTP/1.1): reaches the backend", "GET",
            "/api/plugins/kanban/events", 403, False, ws=_WS_TICKET, group="D"),
        Row("E-30", "POST hq/pair/redeem with a 20 KB body: body caps on", "POST", f"{HQ}/pair/redeem", 413, False,
            "pair", body=big, group="D"),
        Row("E-33", "GET hq/projects: v1.5 section 2f present (canary)", "GET", f"{HQ}/projects", 401, False, "dev",
            group="D"),
    ]
    return rows


def _hint(row: Row, status: Optional[int], body_len: int) -> str:
    if row.id == "E-33" and status == 404:
        return H_OLD
    if row.id in ("E-21", "E-22") and status not in (404, None):
        return H_OLD_CANON
    if row.group in ("A",) or row.id in ("E-19", "E-20", "E-23", "E-24"):
        if status == 404 and body_len:
            return H_NOT_EDGE
        return H_PASSTHROUGH
    if row.id in ("E-11", "E-12", "E-13", "E-14", "E-15", "E-16"):
        if status == 404 and body_len:
            return H_NOT_EDGE
        return H_SHAPE
    if row.id in ("E-17", "E-18"):
        return H_URL_CREDS
    if row.id == "E-26" and status == 400:
        return H_HOST
    if row.id in ("E-28", "E-29"):
        return H_WS if status == 404 else H_REFUSING
    if row.id == "E-30":
        return H_BODY_CAP
    if status == 404 and body_len:
        return H_NOT_EDGE
    return H_REFUSING


# ---- transport -----------------------------------------------------------------------------------

class ProbeError(Exception):
    """A row could not be sent or answered (connection, TLS, timeout)."""

    def __init__(self, kind: str, msg: str):
        super().__init__(msg)
        self.kind = kind  # "tls" | "connect" | "timeout" | "protocol"


def tls_context() -> ssl.SSLContext:
    # System CAs and hostname check (SR-17: the phone uses system CAs only). ALPN pinned to
    # http/1.1 so no row is ever carried over h2.
    ctx = ssl.create_default_context()
    ctx.set_alpn_protocols(["http/1.1"])
    return ctx


@dataclass
class Response:
    status: int
    headers: dict[str, list[str]]
    body_len: int

    def has(self, name: str) -> bool:
        return name.lower() in self.headers

    def first(self, name: str) -> str:
        vals = self.headers.get(name.lower()) or [""]
        return vals[0]


def _family(addr: str) -> int:
    return socket.AF_INET6 if ":" in addr else socket.AF_INET


def _connect(addr: str, port: int, timeout: float) -> socket.socket:
    try:
        sock = socket.socket(_family(addr), socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect((addr, port))
        return sock
    except socket.timeout:
        raise ProbeError("timeout", f"timed out connecting to port {port}") from None
    except OSError as exc:
        raise ProbeError("connect", f"cannot connect to port {port} ({exc.strerror or type(exc).__name__})") from None


def send(row_method: str, path: str, headers: list[tuple[str, str]], body: bytes, *, host: str, port: int,
         addr: str, ctx: Optional[ssl.SSLContext], timeout: float, upgrade: bool = False) -> Response:
    """One HTTP/1.1 request on a fresh connection to ``addr`` with SNI/Host ``host``."""
    raw = _connect(addr, port, timeout)
    try:
        if ctx is not None:
            try:
                sock = ctx.wrap_socket(raw, server_hostname=host)
            except ssl.SSLCertVerificationError:
                raise ProbeError("tls", "certificate not valid for this name") from None
            except (ssl.SSLError, OSError) as exc:
                raise ProbeError("tls", f"TLS handshake failed ({type(exc).__name__})") from None
            if sock.selected_alpn_protocol() not in (None, "http/1.1"):
                raise ProbeError("protocol", "the server did not speak HTTP/1.1")
            conn: http.client.HTTPConnection = http.client.HTTPSConnection(host, port, timeout=timeout, context=ctx)
        else:
            sock = raw
            conn = http.client.HTTPConnection(host, port, timeout=timeout)
        conn.sock = sock  # already connected: http.client never re-resolves or re-dials
        hostport = host if port in (443, 80) else f"{host}:{port}"
        if ":" in host and not host.startswith("["):
            hostport = f"[{host}]" if port in (443, 80) else f"[{host}]:{port}"
        conn.putrequest(row_method, path, skip_host=True, skip_accept_encoding=True)
        conn.putheader("Host", hostport)
        conn.putheader("User-Agent", "hq-doctor-edge/1")
        for k, v in headers:
            conn.putheader(k, v)
        if body or row_method in ("POST", "PUT", "PATCH"):
            conn.putheader("Content-Length", str(len(body)))
        conn.endheaders()
        if body:
            try:
                conn.send(body)
            except (BrokenPipeError, ConnectionResetError):
                pass  # the edge may answer 413 and close before the whole body is sent
        try:
            resp = conn.getresponse()
        except socket.timeout:
            raise ProbeError("timeout", f"no answer within {timeout:.0f} s") from None
        except (http.client.HTTPException, OSError) as exc:
            raise ProbeError("protocol", f"no valid HTTP answer ({type(exc).__name__})") from None
        hdrs: dict[str, list[str]] = {}
        for k, v in resp.getheaders():
            hdrs.setdefault(k.lower(), []).append(v)
        body_len = 0
        if resp.status != 101:
            try:
                body_len = len(resp.read(65536))
            except (socket.timeout, http.client.HTTPException, OSError):
                body_len = 0 if hdrs.get("content-length", ["0"])[0] == "0" else 1
        return Response(resp.status, hdrs, body_len)
    finally:
        try:
            raw.close()
        except OSError:
            pass


# ---- the probe -----------------------------------------------------------------------------------

@dataclass
class RowResult:
    id: str
    label: str
    status: str  # "pass" | "fail" | "skip"
    detail: str = ""
    hint: str = ""


@dataclass
class ProbeReport:
    origin: str
    host: str
    port: int
    addresses: list[str]
    on_host: bool
    loopback: bool
    connect_to: bool = False  # addresses came from --connect-to, not DNS
    rows: list[RowResult] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    fatal: str = ""

    @property
    def core_passed(self) -> bool:
        """E-1..E-33 all pass (the BYO-14 condition)."""
        core = [r for r in self.rows if _row_num(r.id) <= 33]
        return bool(core) and all(r.status == "pass" for r in core) and not self.fatal

    @property
    def outside_ran(self) -> bool:
        return any(r.status != "skip" for r in self.rows if _row_num(r.id) >= 34)

    @property
    def outside_failed(self) -> bool:
        return any(r.status == "fail" for r in self.rows if _row_num(r.id) >= 34)

    @property
    def passed(self) -> bool:
        return self.core_passed and not self.outside_failed

    @property
    def probe_mode(self) -> str:
        """How the edge was reached (Anton N4): ``dns``, ``dns_loopback``, ``connect_to`` or
        ``connect_to_loopback``. Anything but ``dns`` tested what this host sees, which may not be
        the edge the internet reaches."""
        return ("connect_to" if self.connect_to else "dns") + ("_loopback" if self.loopback else "")

    def as_dict(self) -> dict:
        return {"origin": self.origin, "allowlist_version": ALLOWLIST_VERSION, "passed": self.passed,
                "core_passed": self.core_passed, "outside_ran": self.outside_ran, "on_host": self.on_host,
                "loopback": self.loopback, "connect_to": self.connect_to, "probe_mode": self.probe_mode,
                "addresses": len(self.addresses), "fatal": self.fatal,
                "notes": self.notes,
                "rows": [{"id": r.id, "status": r.status, "label": r.label, "detail": r.detail, "hint": r.hint}
                         for r in self.rows]}


def _row_num(row_id: str) -> int:
    return int(row_id.split("-", 1)[1])


def parse_edge_origin(value: str) -> tuple[str, str, int]:
    """``(origin, host, port)`` for a bare https origin; ValueError with a plain message otherwise."""
    try:
        parts = urlsplit((value or "").strip())
        port = parts.port or 443
    except ValueError:
        raise ValueError("--edge must look like https://hq.example.com") from None
    if parts.scheme != "https" or not parts.hostname:
        raise ValueError("--edge must be an https origin, e.g. https://hq.example.com")
    if parts.username or parts.password or parts.path not in ("", "/") or parts.query or parts.fragment:
        raise ValueError("--edge must be a bare origin: no path, query or user info")
    host = parts.hostname.lower()
    disp = f"[{host}]" if ":" in host else host
    return f"https://{disp}" + (f":{port}" if port != 443 else ""), host, port


def resolve(host: str, port: int) -> list[str]:
    out: list[str] = []
    for fam, _t, _p, _c, sa in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
        ip = str(sa[0])
        if fam in (socket.AF_INET, socket.AF_INET6) and ip not in out:
            out.append(ip)
    return out


def is_local_address(addr: str) -> bool:
    """True when ``addr`` is an address of this machine (we can bind it): doctor runs on the host."""
    try:
        ip = ipaddress.ip_address(addr.split("%", 1)[0])
    except ValueError:
        return False
    if ip.is_loopback:
        return True
    try:
        with socket.socket(_family(addr), socket.SOCK_STREAM) as s:
            s.bind((addr, 0))
        return True
    except OSError:
        return False


def _request_headers(row: Row, c: Creds) -> list[tuple[str, str]]:
    hdrs: list[tuple[str, str]] = []
    if row.auth == "dev":
        hdrs.append(("Authorization", c.dev))
    elif row.auth == "pair":
        hdrs.append(("Authorization", c.pair))
    elif row.auth == "basic":
        hdrs.append(("Authorization", c.basic))
    elif row.auth == "basic_http":
        hdrs.append(("Authorization", "Basic " + base64.b64encode(b"x:y").decode()))
    if row.ws:
        hdrs += [("Connection", "Upgrade"), ("Upgrade", "websocket"), ("Sec-WebSocket-Version", "13"),
                 ("Sec-WebSocket-Key", base64.b64encode(secrets.token_bytes(16)).decode())]
        if row.ws == _WS_TICKET:
            hdrs.append(("Sec-WebSocket-Protocol", f"hermes-gateway-v1, hermes-gateway-ticket.{c.ticket}"))
    hdrs += list(row.headers)
    return hdrs


def _check(row: Row, r: Response) -> Optional[str]:
    """None when the response is what the row expects, else a short reason (status only)."""
    if r.status != row.expect:
        return f"got {r.status}, want {row.expect}"
    if row.bare and r.body_len:
        return f"got {r.status} with a body, want a bare {row.expect}"
    return None


E31_HAS = (("strict-transport-security", "max-age=31536000"), ("x-content-type-options", "nosniff"),
           ("cache-control", "no-store"), ("referrer-policy", "no-referrer"))
E31_LACKS = ("server", "set-cookie", "www-authenticate")


def run_probe(edge: str, *, connect_to: Optional[list[str]] = None, timeout: float = ROW_TIMEOUT_S,
              outside: Optional[bool] = None, dashboard_port: int = DEFAULT_DASHBOARD_PORT,
              ctx: Optional[ssl.SSLContext] = None, outside_ports: Optional[dict[str, int]] = None,
              creds: Optional[Creds] = None, progress: Optional[Callable[[RowResult], None]] = None) -> ProbeReport:
    """Probe ``edge`` (a bare https origin). ``connect_to`` replaces DNS (like curl --resolve).
    ``outside`` forces the outside-only rows on/off (default: off when any address is this host's).
    ``outside_ports`` overrides the E-34..E-36 ports (tests only)."""
    origin, host, port = parse_edge_origin(edge)
    ctx = ctx or tls_context()
    c = creds or Creds.fresh()
    if connect_to:
        addrs = [a.strip("[]") for a in connect_to]
    else:
        try:
            addrs = resolve(host, port)
        except OSError:
            addrs = []
    rep = ProbeReport(origin=origin, host=host, port=port, addresses=addrs, on_host=False, loopback=False,
                      connect_to=bool(connect_to))
    if not addrs:
        rep.fatal = f"{host} does not resolve. Create the DNS record (A, and AAAA if you have IPv6) and wait for it."
        return rep
    rep.on_host = any(is_local_address(a) for a in addrs)
    rep.loopback = any(ipaddress.ip_address(a.split("%", 1)[0]).is_loopback for a in addrs)
    if rep.loopback:
        rep.notes.append(f"{host} resolves to a loopback address here: this tests your loopback, not your edge "
                         "as the internet sees it (check /etc/hosts).")
    if len(addrs) > 1:
        fams = sorted({"IPv6" if ":" in a else "IPv4" for a in addrs})
        rep.notes.append(f"{len(addrs)} addresses ({', '.join(fams)}): every row runs against each (BYO-S8).")

    # Preflight per address: a TLS or connect failure fails every core row with one clear hint.
    for a in addrs:
        try:
            send("GET", "/", [], b"", host=host, port=port, addr=a, ctx=ctx, timeout=timeout)
        except ProbeError as exc:
            fam = "IPv6" if ":" in a else "IPv4"
            if exc.kind == "tls":
                rep.fatal = f"TLS on {fam} {a}: {exc}. {H_TLS}"
            else:
                rep.fatal = f"{fam} {a}: {exc}. Nothing usable answers HTTPS on port {port} for {host}."
                if fam == "IPv6":
                    rep.fatal += (" If this machine has no IPv6, run the check from one that does; if the server "
                                  "has no IPv6, remove the AAAA record (BYO-S8).")
            for row in build_rows(c):
                rep.rows.append(RowResult(row.id, row.label, "fail", str(exc), H_TLS if exc.kind == "tls" else ""))
            rep.rows.append(RowResult("E-31", "response headers on a routed request", "fail", str(exc)))
            rep.rows.append(RowResult("E-32", "no WWW-Authenticate on any row", "fail", str(exc)))
            rep.rows.sort(key=lambda r: _row_num(r.id))
            _outside(rep, c, addrs, outside, dashboard_port, outside_ports, timeout, progress)
            return rep

    www_auth: list[str] = []
    e26: dict[str, Response] = {}
    for row in build_rows(c):
        failures: list[str] = []
        hint = ""
        for a in addrs:
            try:
                resp = send(row.method, row.path, _request_headers(row, c), row.body, host=host, port=port, addr=a,
                            ctx=ctx, timeout=timeout, upgrade=bool(row.ws))
            except ProbeError as exc:
                failures.append(_where(a, addrs, str(exc)))
                hint = hint or (H_TLS if exc.kind == "tls" else H_NOT_EDGE)
                continue
            if resp.has("www-authenticate"):
                www_auth.append(row.id)
            if row.id == "E-26":
                e26[a] = resp
            why = _check(row, resp)
            if why:
                failures.append(_where(a, addrs, why))
                hint = hint or _hint(row, resp.status, resp.body_len)
        res = RowResult(row.id, row.label, "fail" if failures else "pass", "; ".join(failures), hint if failures else "")
        rep.rows.append(res)
        if progress:
            progress(res)

    # E-31: headers of E-26 (names checked only; values never printed).
    bad: list[str] = []
    if not e26:
        bad.append("E-26 got no response")
    for a, resp in e26.items():
        for name, want in E31_HAS:
            if want.lower() not in resp.first(name).lower():
                bad.append(_where(a, addrs, f"missing {name}: {want}"))
        for name in E31_LACKS:
            if resp.has(name):
                bad.append(_where(a, addrs, f"has {name}"))
    rep.rows.append(RowResult("E-31", "response headers on a routed request (hq_headers, no cookies out)",
                              "fail" if bad else "pass", "; ".join(bad), H_AUTH_LAYER if bad else ""))
    rep.rows.append(RowResult("E-32", "no WWW-Authenticate on any row (no proxy auth layer)",
                              "fail" if www_auth else "pass",
                              ("on " + ", ".join(sorted(set(www_auth), key=_row_num))) if www_auth else "",
                              H_AUTH_LAYER if www_auth else ""))
    if progress:
        progress(rep.rows[-2])
        progress(rep.rows[-1])
    rep.rows.sort(key=lambda r: _row_num(r.id))
    _outside(rep, c, addrs, outside, dashboard_port, outside_ports, timeout, progress)
    return rep


def _where(addr: str, addrs: list[str], why: str) -> str:
    if len(addrs) == 1:
        return why
    return f"{'IPv6' if ':' in addr else 'IPv4'} {addr}: {why}"


def _tcp_open(addr: str, port: int, timeout: float) -> bool:
    try:
        with _connect(addr, port, timeout):
            return True
    except ProbeError:
        return False


def _outside(rep: ProbeReport, c: Creds, addrs: list[str], outside: Optional[bool], dashboard_port: int,
             ports: Optional[dict[str, int]], timeout: float, progress) -> None:
    """E-34..E-36: only meaningful from outside the host (baseline 2.3 E)."""
    run = (not rep.on_host) if outside is None else outside
    ports = dict(ports or {})
    dash = ports.get("dashboard", dashboard_port)
    api = ports.get("api_server", API_SERVER_PORT)
    admin = ports.get("caddy_admin", CADDY_ADMIN_PORT)
    http_port = ports.get("http", 80)
    rows = [("E-34", f"port {dash} (dashboard) closed from outside"),
            ("E-35", f"ports {api} (API server) and {admin} (Caddy admin) closed from outside"),
            ("E-36", f"http:// (port {http_port}) redirects to https or is closed")]
    if not run:
        for rid, label in rows:
            res = RowResult(rid, label, "skip", "run on this host; run `doctor --edge` from another machine for these")
            rep.rows.append(res)
            if progress:
                progress(res)
        return
    connect_timeout = min(timeout, 5.0)
    results: list[RowResult] = []
    open34 = [_where(a, addrs, f"port {dash} is open") for a in addrs if _tcp_open(a, dash, connect_timeout)]
    results.append(RowResult("E-34", rows[0][1], "fail" if open34 else "pass", "; ".join(open34),
                             f"Port {dash} is open to the internet. Firewall it, or publish the container port on "
                             "127.0.0.1." if open34 else ""))
    open35 = [_where(a, addrs, f"port {p} is open") for a in addrs for p in (api, admin)
              if _tcp_open(a, p, connect_timeout)]
    results.append(RowResult("E-35", rows[1][1], "fail" if open35 else "pass", "; ".join(open35),
                             "Port(s) open to the internet: firewall them, or bind them to 127.0.0.1."
                             if open35 else ""))
    bad36: list[str] = []
    for a in addrs:
        try:
            r = send("GET", f"{HQ}/capabilities", [("Authorization", c.dev)], b"", host=rep.host, port=http_port,
                     addr=a, ctx=None, timeout=timeout)
        except ProbeError as exc:
            if exc.kind in ("connect", "timeout"):
                continue  # refused or filtered: no clear-text route
            bad36.append(_where(a, addrs, str(exc)))
            continue
        loc = r.first("location")
        if r.status in (301, 308) and loc.lower().startswith(f"https://{rep.host}"):
            continue
        bad36.append(_where(a, addrs, f"got {r.status}" + (" (redirect not to https on this host)" if loc else "")))
    results.append(RowResult("E-36", rows[2][1], "fail" if bad36 else "pass", "; ".join(bad36),
                             "Plain http reaches something other than a redirect to https. Let Caddy redirect "
                             "port 80 (its default) and remove any http:// site for this hostname." if bad36 else ""))
    for res in results:
        rep.rows.append(res)
        if progress:
            progress(res)


# ---- output --------------------------------------------------------------------------------------

def format_report(rep: ProbeReport) -> list[str]:
    lines = [f"HQ edge check for {rep.origin} (allowlist {ALLOWLIST_VERSION} subset, 36 rows; read-only, "
             "fake credentials, TLS verified, HTTP/1.1)"]
    for n in rep.notes:
        lines.append(f"  note: {n}")
    if rep.fatal:
        lines.append(f"  FAIL  {rep.fatal}")
    for r in rep.rows:
        tag = {"pass": "PASS", "fail": "FAIL", "skip": "SKIP"}[r.status]
        line = f"  {tag}  {r.id:5} {r.label}"
        if r.detail and r.status != "pass":
            line += f": {r.detail}"
        lines.append(line)
        if r.status == "fail" and r.hint:
            lines.append(f"        fix: {r.hint}")
    n_pass = sum(r.status == "pass" for r in rep.rows)
    n_fail = sum(r.status == "fail" for r in rep.rows)
    n_skip = sum(r.status == "skip" for r in rep.rows)
    lines.append(f"  RESULT: {n_pass} passed, {n_fail} failed, {n_skip} skipped")
    if rep.passed and n_skip:
        lines.append("  WARN  the outside-only rows (E-34..E-36) were skipped because this ran on the host. Run it "
                     "once from another machine (laptop, phone hotspot) to check the ports.")
    lines.append("  This shows these probes passed now, from here. It is not a penetration test.")
    return lines


def main(argv: Optional[list[str]] = None) -> int:
    import argparse
    p = argparse.ArgumentParser(prog="edge_probe.py", description="Probe an HQ edge from anywhere (read-only).")
    p.add_argument("edge", help="https://<your HQ hostname>")
    p.add_argument("--connect-to", action="append", default=None, metavar="IP",
                   help="Probe this address instead of DNS (repeatable), e.g. before DNS has propagated")
    p.add_argument("--json", action="store_true")
    a = p.parse_args(argv)
    try:
        rep = run_probe(a.edge, connect_to=a.connect_to)
    except ValueError as exc:
        print(f"edge check: {exc}", file=sys.stderr)
        return 2
    if a.json:
        print(json.dumps(rep.as_dict(), indent=2))
    else:
        print("\n".join(format_report(rep)))
    return 0 if rep.passed else 1


if __name__ == "__main__":  # pragma: no cover - standalone use from a laptop
    os.environ.setdefault("PYTHONDONTWRITEBYTECODE", "1")
    sys.exit(main())
