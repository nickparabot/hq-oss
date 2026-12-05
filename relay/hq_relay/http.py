"""Minimal HTTP client (stdlib urllib). No retries here; callers decide."""

from __future__ import annotations

import json
import socket
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Mapping

from . import __version__


class TransportError(Exception):
    """Network failure or timeout. Message is generic on purpose."""


@dataclass
class HttpResponse:
    status: int
    headers: Mapping[str, str]
    body: bytes

    def json(self) -> Any:
        try:
            return json.loads(self.body or b"null")
        except ValueError:
            return None


HttpFn = Callable[[str, str, bytes, Mapping[str, str], float], HttpResponse]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # never follow: credentials must not move hosts
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def http_request(
    method: str, url: str, body: bytes, headers: Mapping[str, str], timeout: float
) -> HttpResponse:
    hdrs = {"User-Agent": f"hq-relay/{__version__}", **headers}
    req = urllib.request.Request(url, data=body, method=method, headers=hdrs)
    try:
        with _opener.open(req, timeout=timeout) as resp:
            return HttpResponse(resp.status, dict(resp.headers.items()), resp.read(1 << 20))
    except urllib.error.HTTPError as err:
        try:
            data = err.read(1 << 20)
        except Exception:  # noqa: BLE001
            data = b""
        finally:
            err.close()
        return HttpResponse(err.code, dict(err.headers.items()) if err.headers else {}, data)
    except (urllib.error.URLError, socket.timeout, TimeoutError, ConnectionError, OSError):
        raise TransportError("request failed") from None
