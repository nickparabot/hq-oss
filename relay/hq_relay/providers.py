"""PushProvider interface (G7) with the FCM HTTP v1 sender (R1) and the APNs stub (I3).

Every provider takes the same four-key data map built by `push_data`, so the content-free rule
(SR-14) is enforced once, here, for every platform.
"""

from __future__ import annotations

import enum
import json
import time
from typing import Callable, Mapping, Protocol, runtime_checkable

from .credentials import ServiceAccount
from .googleauth import TokenError, TokenSource
from .http import HttpFn, TransportError, http_request

PAYLOAD_KEYS = ("v", "b", "e", "p")
PAYLOAD_VERSION = 1
FCM_TTL = "86400s"


class Outcome(enum.Enum):
    OK = "ok"
    DEAD_TOKEN = "dead"  # prune the registration (contract §4.7 `pruned`)
    TRANSIENT = "transient"  # 429/5xx/timeout after our one retry (`retryable`)
    FAILED = "failed"  # anything else


class ProviderUnavailable(Exception):
    """The provider can't send at all right now (no access token). Contract: 503."""


def push_data(backend_id: str, event_id: str, priority: int) -> dict[str, str]:
    """The whole push, ever: exactly {v, b, e, p}, string values (FCM data map rule)."""
    if priority not in (0, 1):
        raise ValueError("priority must be 0 or 1")
    data = {"v": str(PAYLOAD_VERSION), "b": backend_id, "e": event_id, "p": str(priority)}
    assert tuple(data) == PAYLOAD_KEYS
    return data


@runtime_checkable
class PushProvider(Protocol):
    """One push platform. `platform` is the value stored with a registration ("fcm"/"apns")."""

    platform: str

    @property
    def available(self) -> bool:
        """False means registrations for this platform are refused (422 platform_unavailable)."""
        ...

    def send(self, token: str, data: Mapping[str, str], high_priority: bool) -> Outcome:
        """Deliver `data` (from push_data) to one device. Raises ProviderUnavailable."""
        ...


def fcm_message(token: str, data: Mapping[str, str], high_priority: bool) -> dict:
    """FCM HTTP v1 `message`: data-only. No notification block, title, body or analytics label."""
    if tuple(data) != PAYLOAD_KEYS:
        raise ValueError("push data must be exactly {v, b, e, p}")
    return {
        "message": {
            "token": token,
            "data": dict(data),
            "android": {"priority": "HIGH" if high_priority else "NORMAL", "ttl": FCM_TTL},
        }
    }


def _fcm_error_code(body: object) -> str | None:
    """FcmError.errorCode from an error response, else the google.rpc status."""
    if not isinstance(body, dict):
        return None
    err = body.get("error")
    if not isinstance(err, dict):
        return None
    for detail in err.get("details") or []:
        if isinstance(detail, dict) and isinstance(detail.get("errorCode"), str):
            return detail["errorCode"]
    status = err.get("status")
    return status if isinstance(status, str) else None


class FcmProvider:
    platform = "fcm"
    available = True

    def __init__(
        self,
        account: ServiceAccount,
        endpoint: str = "https://fcm.googleapis.com",
        http: HttpFn = http_request,
        tokens: TokenSource | None = None,
        timeout: float = 10.0,
        sleep: Callable[[float], None] = time.sleep,
        retry_delay: float = 0.5,
    ) -> None:
        self.url = f"{endpoint.rstrip('/')}/v1/projects/{account.project_id}/messages:send"
        self._http = http
        self._tokens = tokens or TokenSource(account, http=http, timeout=timeout)
        self._timeout = timeout
        self._sleep = sleep
        self._retry_delay = retry_delay

    def send(self, token: str, data: Mapping[str, str], high_priority: bool) -> Outcome:
        body = json.dumps(fcm_message(token, data, high_priority), separators=(",", ":")).encode()
        reauthed = retried = False
        while True:
            try:
                access = self._tokens.get()
            except TokenError:
                raise ProviderUnavailable("fcm") from None
            try:
                resp = self._http(
                    "POST",
                    self.url,
                    body,
                    {"Authorization": f"Bearer {access}", "Content-Type": "application/json"},
                    self._timeout,
                )
            except TransportError:
                if not retried:
                    retried = True
                    self._sleep(self._retry_delay)
                    continue
                return Outcome.TRANSIENT
            status = resp.status
            if 200 <= status < 300:
                return Outcome.OK
            code = _fcm_error_code(resp.json())
            if status == 401 and not reauthed:
                reauthed = True
                self._tokens.invalidate(access)
                continue
            if code in ("UNREGISTERED", "SENDER_ID_MISMATCH") or status == 404:
                return Outcome.DEAD_TOKEN
            if status in (429, 500, 502, 503, 504) or code in ("QUOTA_EXCEEDED", "UNAVAILABLE", "INTERNAL"):
                if not retried:
                    retried = True
                    self._sleep(min(self._retry_after(resp.headers), 2.0))
                    continue
                return Outcome.TRANSIENT
            return Outcome.FAILED

    def _retry_after(self, headers: Mapping[str, str]) -> float:
        for k, v in headers.items():
            if k.lower() == "retry-after":
                try:
                    return max(float(v), 0.0)
                except ValueError:
                    break
        return self._retry_delay


class ApnsProvider:
    """APNs sender: interface stub until I3 (token-based auth with a topic-specific key, B.4).

    Not available, so the relay refuses `apns` registrations with 422 platform_unavailable and
    never reaches `send`.
    """

    platform = "apns"
    available = False

    def send(self, token: str, data: Mapping[str, str], high_priority: bool) -> Outcome:
        raise NotImplementedError("the APNs sender lands in I3 (feasibility §9b)")
