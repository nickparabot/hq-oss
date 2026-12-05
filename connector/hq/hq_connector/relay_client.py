"""Client for the HQ push relay (``docs/protocol/push-relay.md``, hq-relay v1).

The backend talks to the relay outbound only, authenticated by its own ``backend_key``. The key
lives in ``<root>/hq/relay.json`` (0600, in the 0700 connector directory), never in
``config.yaml``, never in a log line, never in a response to a phone. The phone only learns the
opaque ``backend_id`` (``b``).

Stdlib only (``urllib``): the managed Hermes environment is not ours to add packages to.
"""
from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.parse import urlsplit

from .constants import CONNECTOR_VERSION

BACKEND_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{21}$")
BACKEND_KEY_RE = re.compile(r"^hqrk_[A-Za-z0-9_-]{43}$")
ENROL_TOKEN_RE = re.compile(r"^hqre_[A-Za-z0-9_-]{43}$")
_LOOPBACK = {"127.0.0.1", "::1", "localhost"}
USER_AGENT = f"hq-connector/{CONNECTOR_VERSION}"
SEND_TIMEOUT_S = 60.0  # contract 4.7: up to 50 devices x 10 s, answered when all were tried
CALL_TIMEOUT_S = 15.0
MAX_TARGETS = 50


class RelayError(Exception):
    """A relay call that did not succeed. ``code`` is the contract's error code (section 7), or
    ``network`` / ``bad_response``. Never carries a key, token or body."""

    def __init__(self, status: int, code: str, retry_after: Optional[int] = None):
        super().__init__(f"relay {status} {code}")
        self.status = status
        self.code = code
        self.retry_after = retry_after

    @property
    def retryable(self) -> bool:
        return self.status in (0, 429, 500, 502, 503, 504) or self.code in ("network", "bad_response")


def normalise_relay_url(value: Any) -> Optional[str]:
    """``https://host[:port]`` (the ``/v1`` is added by the client). Plain ``http`` only to a
    loopback host (tests, or an SSH tunnel to the relay). No path, query or userinfo."""
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parts = urlsplit(value.strip().rstrip("/"))
        port = parts.port
    except ValueError:
        return None
    host = (parts.hostname or "").lower()
    if not host or parts.username or parts.password or parts.query or parts.fragment:
        return None
    if parts.path not in ("", "/v1"):
        return None
    if parts.scheme == "http" and host not in _LOOPBACK:
        return None
    if parts.scheme not in ("https", "http"):
        return None
    shown = f"[{host}]" if ":" in host else host
    return f"{parts.scheme}://{shown}" + (f":{port}" if port else "")


@dataclass(frozen=True)
class RelayCredentials:
    url: str
    backend_id: str
    backend_key: str
    enrolled_at: int

    def redacted(self) -> dict:
        return {"url": self.url, "backend_id": self.backend_id, "enrolled_at": self.enrolled_at}


def credentials_path() -> Path:
    from .store import data_dir
    return data_dir() / "relay.json"


def load_credentials(path: Optional[Path] = None) -> Optional[RelayCredentials]:
    path = path or credentials_path()
    try:
        st = path.stat()
    except FileNotFoundError:
        return None
    if st.st_mode & 0o077:
        # Never use a key that others could have read; `hermes hq relay status` says so.
        raise PermissionError(f"{path} is readable by group/others; chmod 600 it or re-enrol")
    data = json.loads(path.read_text(encoding="utf-8"))
    url = normalise_relay_url(data.get("url"))
    if url is None or not BACKEND_ID_RE.match(str(data.get("backend_id", ""))) \
            or not BACKEND_KEY_RE.match(str(data.get("backend_key", ""))):
        raise ValueError(f"{path} is not a valid relay credential file")
    return RelayCredentials(url=url, backend_id=data["backend_id"], backend_key=data["backend_key"],
                            enrolled_at=int(data.get("enrolled_at", 0)))


def save_credentials(creds: RelayCredentials, path: Optional[Path] = None) -> Path:
    path = path or credentials_path()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump({"url": creds.url, "backend_id": creds.backend_id, "backend_key": creds.backend_key,
                   "enrolled_at": creds.enrolled_at}, fh)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return path


def delete_credentials(path: Optional[Path] = None) -> bool:
    path = path or credentials_path()
    try:
        path.unlink()
        return True
    except FileNotFoundError:
        return False


Transport = Callable[[str, str, dict, Optional[bytes], float], tuple[int, dict, bytes]]


def urllib_transport(method: str, url: str, headers: dict, body: Optional[bytes],
                     timeout: float) -> tuple[int, dict, bytes]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read(65536)
    except urllib.error.HTTPError as exc:
        try:
            data = exc.read(65536)
        except Exception:
            data = b""
        return exc.code, dict(exc.headers.items()) if exc.headers else {}, data


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A relay never redirects; following one could send the key elsewhere."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401
        return None


class RelayClient:
    def __init__(self, url: str, backend_key: Optional[str] = None, *,
                 transport: Transport = urllib_transport):
        norm = normalise_relay_url(url)
        if norm is None:
            raise ValueError("relay URL must be https (http only to a loopback host)")
        self.base = norm + "/v1"
        self._key = backend_key
        self._transport = transport

    @classmethod
    def from_credentials(cls, creds: RelayCredentials, **kw) -> "RelayClient":
        return cls(creds.url, creds.backend_key, **kw)

    # ---- plumbing ---------------------------------------------------------------------------

    def _call(self, method: str, path: str, body: Optional[dict] = None, *, key: Optional[str] = None,
              timeout: float = CALL_TIMEOUT_S) -> tuple[int, Any]:
        headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
        auth = key if key is not None else self._key
        if auth:
            headers["Authorization"] = f"Bearer {auth}"
        data = None
        if body is not None:
            data = json.dumps(body, separators=(",", ":")).encode("utf-8")
            headers["Content-Type"] = "application/json"
        try:
            status, resp_headers, raw = self._transport(method, self.base + path, headers, data, timeout)
        except (OSError, urllib.error.URLError, TimeoutError, ValueError):
            raise RelayError(0, "network") from None
        parsed: Any = None
        if raw:
            try:
                parsed = json.loads(raw)
            except ValueError:
                raise RelayError(status, "bad_response") from None
        if 200 <= status < 300:
            return status, parsed
        code = parsed.get("error") if isinstance(parsed, dict) and isinstance(parsed.get("error"), str) \
            else f"http_{status}"
        retry_after = None
        if isinstance(parsed, dict) and isinstance(parsed.get("retry_after"), int):
            retry_after = parsed["retry_after"]
        else:
            ra = {k.lower(): v for k, v in (resp_headers or {}).items()}.get("retry-after")
            if ra and str(ra).isdigit():
                retry_after = int(ra)
        raise RelayError(status, code[:40], retry_after)

    # ---- contract endpoints -------------------------------------------------------------------

    def health(self) -> bool:
        status, body = self._call("GET", "/health", key="")
        return status == 200 and isinstance(body, dict) and body.get("ok") is True

    def enrol(self, enrol_token: str) -> tuple[str, str]:
        if not ENROL_TOKEN_RE.match(enrol_token or ""):
            raise RelayError(400, "bad_enrol_token")
        _status, body = self._call("POST", "/backends", {}, key=enrol_token)
        return _ident(body)

    def rotate(self) -> tuple[str, str]:
        _status, body = self._call("POST", "/backend/rotate", {})
        return _ident(body)

    def leave(self) -> None:
        self._call("DELETE", "/backend", None)

    def register_device(self, token: str, platform: str) -> bool:
        status, _body = self._call("PUT", "/devices", {"token": token, "platform": platform})
        return status == 201

    def unregister_device(self, token: str) -> None:
        self._call("DELETE", "/devices", {"token": token})

    def send_event(self, event_id: str, priority: int, tokens: Optional[list[str]] = None) -> dict:
        body: dict[str, Any] = {"e": event_id, "p": int(priority)}
        if tokens is not None:
            if not 1 <= len(tokens) <= MAX_TARGETS:
                raise ValueError("tokens must hold 1 to 50 entries")
            body["tokens"] = list(tokens)
        _status, resp = self._call("POST", "/events", body, timeout=SEND_TIMEOUT_S)
        if not isinstance(resp, dict):
            raise RelayError(200, "bad_response")
        out = {
            "sent": _int(resp, "sent"), "failed": _int(resp, "failed"), "skipped": _int(resp, "skipped"),
            "pruned": [t for t in resp.get("pruned", []) if isinstance(t, str)],
            "p": _int(resp, "p", default=int(priority)), "retryable": resp.get("retryable") is True,
        }
        return out


def _int(body: dict, key: str, default: int = 0) -> int:
    value = body.get(key, default)
    return value if isinstance(value, int) and not isinstance(value, bool) else default


def _ident(body: Any) -> tuple[str, str]:
    if not isinstance(body, dict):
        raise RelayError(200, "bad_response")
    b, k = body.get("backend_id"), body.get("backend_key")
    if not isinstance(b, str) or not BACKEND_ID_RE.match(b) or not isinstance(k, str) \
            or not BACKEND_KEY_RE.match(k):
        raise RelayError(200, "bad_response")
    return b, k

