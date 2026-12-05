"""M1 routes: agent media by opaque id (media design section 2; R-MEDIA-1).

``GET sessions/{session_id}/media?profile=&cursor=`` lists what the agent delivered in that
session, minting an id per servable file for THIS device. ``GET media/{media_id}`` serves one id,
with a single Range and at most 8 MiB per response. Both are GET only and device sessions only: an
operator or password session gets 403 ``device_only``, so every id has a device to bind to.

Neither route reads a path, URL or file name from the client (SR-M-1): unknown query parameters
are ignored, and nothing in a response names a path. The edge rows are allowlist v1.4 section 2e.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from collections import deque
from typing import Any, Callable, Deque, Dict, Optional
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from . import audit as _audit
from . import media as _media
from .constants import (
    MEDIA_BYTES_PER_WINDOW, MEDIA_BYTES_WINDOW_S, MEDIA_CHUNK_BYTES, MEDIA_CONCURRENT_PER_DEVICE,
    MEDIA_CONCURRENT_PER_PROCESS, MEDIA_CONTENT_PER_MIN, MEDIA_MANIFEST_BUDGET_S, MEDIA_MANIFEST_MAX_BYTES,
    MEDIA_MANIFEST_PAGE_ITEMS, MEDIA_MANIFEST_PER_MIN, MEDIA_REVOKE_CHECK_BYTES)
from .ratelimit import SlidingWindowLimiter

_log = logging.getLogger("hq_connector")

manifest_limiter = SlidingWindowLimiter(MEDIA_MANIFEST_PER_MIN, 60.0)
content_limiter = SlidingWindowLimiter(MEDIA_CONTENT_PER_MIN, 60.0)
_STREAM_CHUNK = 64 * 1024
_RANGE_RE = re.compile(r"^bytes=(\d{0,19})-(\d{0,19})$")


class ByteBudget:
    """Sliding-window byte budget per key (SR-M-11: 1 GiB per 10 min per device)."""

    def __init__(self, limit: int, window_s: float, clock: Callable[[], float] = time.monotonic):
        self.limit, self.window_s, self._clock = limit, window_s, clock
        self._hits: Dict[str, Deque[list]] = {}  # [ts, bytes]
        self._lock = threading.Lock()

    def take(self, key: str, n: int) -> Optional[list]:
        """Charge ``n`` bytes; returns a ticket for ``refund``, or None when over budget."""
        now = self._clock()
        with self._lock:
            hits = self._hits.setdefault(key, deque())
            while hits and now - hits[0][0] >= self.window_s:
                hits.popleft()
            if sum(b for _, b in hits) + n > self.limit:
                return None
            ticket = [now, n]
            hits.append(ticket)
            return ticket

    def refund(self, ticket: Optional[list], n: int) -> None:
        """N-4: give back ``n`` charged bytes that were never sent (a response that ended early)."""
        if ticket is None or n <= 0:
            return
        with self._lock:
            ticket[1] = max(0, ticket[1] - n)

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


class ConcurrencyGate:
    """At most ``per_key`` in-flight responses per device and ``total`` per process (SR-M-11)."""

    def __init__(self, per_key: int, total: int):
        self.per_key, self.total = per_key, total
        self._counts: Dict[str, int] = {}
        self._all = 0
        self._lock = threading.Lock()

    def acquire(self, key: str) -> bool:
        with self._lock:
            if self._all >= self.total or self._counts.get(key, 0) >= self.per_key:
                return False
            self._counts[key] = self._counts.get(key, 0) + 1
            self._all += 1
            return True

    def release(self, key: str) -> None:
        with self._lock:
            n = self._counts.get(key, 0)
            if n <= 1:
                self._counts.pop(key, None)
            else:
                self._counts[key] = n - 1
            self._all = max(0, self._all - 1)

    def in_flight(self, key: Optional[str] = None) -> int:
        with self._lock:
            return self._all if key is None else self._counts.get(key, 0)

    def reset(self) -> None:
        with self._lock:
            self._counts.clear()
            self._all = 0


byte_budget = ByteBudget(MEDIA_BYTES_PER_WINDOW, MEDIA_BYTES_WINDOW_S)
gate = ConcurrencyGate(MEDIA_CONCURRENT_PER_DEVICE, MEDIA_CONCURRENT_PER_PROCESS)


def reset_limits() -> None:
    manifest_limiter.reset()
    content_limiter.reset()
    byte_budget.reset()
    gate.reset()


def parse_range(header: str, size: int) -> Optional[tuple[int, int]]:
    """One ``bytes=`` range -> ``(start, end)`` inclusive, clamped to 8 MiB; None = 416."""
    h = header.strip()
    if "," in h:
        return None  # multi-range
    m = _RANGE_RE.match(h)
    if not m or (not m.group(1) and not m.group(2)) or size <= 0:
        return None
    a, b = m.group(1), m.group(2)
    if not a:
        n = int(b)
        if n <= 0:
            return None
        start, end = max(0, size - n), size - 1
    else:
        start = int(a)
        end = int(b) if b else size - 1
        if end < start or start >= size:
            return None
        end = min(end, size - 1)
    return start, min(end, start + MEDIA_CHUNK_BYTES - 1)


def content_disposition(name: str) -> str:
    ascii_name = "".join(c if 32 <= ord(c) < 127 and c not in '"\\;' else "_" for c in name) or "file"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name, safe='')}"


def _err(status: int, code: str, headers: Optional[dict] = None) -> JSONResponse:
    return JSONResponse({"error": code}, status_code=status,
                        headers={"Cache-Control": "no-store", **(headers or {})})


def add_routes(router: APIRouter, provider: Callable[[], Any], session: Callable[[Request], Any],
               device_id_of: Callable[[Any], Optional[str]]) -> None:

    def device_caller(request: Request):
        sess = session(request)
        device_id = device_id_of(sess)
        if device_id is None:
            raise HTTPException(status_code=403, detail="device_only")
        p = provider()
        device = p.store.get_device(device_id)
        if device is None or device.status != "active":  # the provider already refused these
            raise HTTPException(status_code=401, detail="Unauthorized")
        return p, device

    @router.get("/sessions/{session_id}/media")
    async def media_manifest(session_id: str, request: Request, profile: str = "", cursor: int = 0) -> Any:
        p, device = device_caller(request)
        if not manifest_limiter.allow(device.id):
            _audit.audit("media_rate_limited", device_id=device.id, route="manifest", outcome="429")
            return _err(429, "rate_limited", {"Retry-After": "60"})
        prof = profile or device.profile or "default"
        if (not _media.SESSION_ID_RE.match(session_id) or _media.profile_home(prof) is None
                or (device.profile and device.profile != prof)):
            # N-5: never echo a client string that is not a profile name.
            shown = prof if prof == "default" or _media.PROFILE_RE.match(prof) else "invalid"
            _audit.audit("media_manifest", device_id=device.id, profile=shown, outcome="404")
            return _err(404, "not_found")
        # N-7: ONE budget for the transcript scan and the mint loop together.
        deadline = time.monotonic() + MEDIA_MANIFEST_BUDGET_S
        try:
            found, partial = _media.deliveries(prof, session_id, deadline=deadline)
        except Exception as exc:
            _log.warning("hq-connector: media manifest read failed: %s", type(exc).__name__)
            return _err(503, "transcript_unavailable")
        if found is None:
            _audit.audit("media_manifest", device_id=device.id, profile=prof, session_id=session_id, outcome="404")
            return _err(404, "not_found")
        _media.purge_expired(p.store)
        roots = _media.media_roots(prof)
        etag_key = _media._etag_key(p.store)
        start = max(0, int(cursor))
        items: list[dict] = []
        used = 512  # envelope
        next_cursor: Optional[int] = None
        for i in range(start, len(found)):
            # Past the deadline the page ends with a next_cursor (the "more" flag), but only after
            # at least one item, so paging always makes progress.
            if len(items) >= MEDIA_MANIFEST_PAGE_ITEMS or (items and time.monotonic() > deadline):
                next_cursor = i
                break
            minted = _media.mint(p.store, device_id=device.id, profile=prof, session_id=session_id,
                                 delivery=found[i], roots=roots, etag_key=etag_key)
            size = len(json.dumps(minted.item, separators=(",", ":"))) + 1
            if used + size > MEDIA_MANIFEST_MAX_BYTES:
                next_cursor = i
                break
            used += size
            items.append(minted.item)
            if minted.refused_reason:
                _audit.audit("media_mint_refused", device_id=device.id, session_id=session_id,
                             kind=minted.item.get("kind"), reason=minted.refused_reason)
        _audit.audit("media_manifest", device_id=device.id, profile=prof, session_id=session_id,
                     count=len(items), outcome="ok")
        return JSONResponse(headers={"Cache-Control": "no-store"}, content={
            "session_id": session_id, "profile": prof, "items": items, "next_cursor": next_cursor,
            "partial": partial, "limits": {"chunk_bytes": MEDIA_CHUNK_BYTES}})

    @router.get("/media/{media_id}")
    async def media_content(media_id: str, request: Request) -> Any:
        p, device = device_caller(request)

        def done(status: int, outcome: str, nbytes: int = 0, offset: Optional[int] = None) -> None:
            _audit.audit("media_fetch", device_id=device.id, media_id=media_id[:30], outcome=outcome,
                         status=status, bytes=nbytes, offset=offset)

        if not content_limiter.allow(device.id):
            _audit.audit("media_rate_limited", device_id=device.id, route="content", outcome="429")
            return _err(429, "rate_limited", {"Retry-After": "60"})
        try:
            opened = _media.open_for_fetch(p.store, device_id=device.id, device_profile=device.profile,
                                           media_id=media_id)
        except _media.FetchError as exc:
            done(exc.status, exc.reason)
            return _err(exc.status, exc.code)
        fd, size = opened.fd, opened.size
        try:
            range_h = request.headers.get("range")
            if_range = request.headers.get("if-range")
            if range_h is not None and if_range is not None and if_range.strip() != opened.etag:
                range_h = None  # RFC 9110: a stale validator means the whole representation
            base_headers = {"Accept-Ranges": "bytes", "ETag": opened.etag, "Cache-Control": "no-store",
                            "X-Content-Type-Options": "nosniff"}
            if range_h is not None:
                rng = parse_range(range_h, size)
                if rng is None:
                    os.close(fd)
                    done(416, "range_unsatisfiable")
                    return _err(416, "range_not_satisfiable", {**base_headers, "Content-Range": f"bytes */{size}"})
                start, end = rng
                status = 206
            else:
                if size > MEDIA_CHUNK_BYTES:
                    os.close(fd)
                    done(400, "range_required")
                    return _err(400, "range_required", base_headers)
                start, end, status = 0, size - 1, 200
            length = max(0, end - start + 1)
            # N-4: the gate first, so a request the gate refuses spends no byte budget.
            if not gate.acquire(device.id):
                os.close(fd)
                _audit.audit("media_rate_limited", device_id=device.id, route="concurrency", outcome="429")
                return _err(429, "rate_limited", {"Retry-After": "1"})
            ticket = byte_budget.take(device.id, length)
            if ticket is None:
                os.close(fd)
                gate.release(device.id)
                _audit.audit("media_rate_limited", device_id=device.id, route="bytes", outcome="429")
                return _err(429, "rate_limited", {"Retry-After": str(int(MEDIA_BYTES_WINDOW_S))})
        except BaseException:
            try:
                os.close(fd)
            except OSError:
                pass
            raise

        store, device_id = p.store, device.id
        state = {"sent": 0, "outcome": "not_started", "closed": False}
        lock = threading.Lock()

        def cleanup() -> None:  # idempotent; runs from the body's finally or the response's
            with lock:
                if state["closed"]:
                    return
                state["closed"] = True
            os.close(fd)
            gate.release(device_id)
            byte_budget.refund(ticket, length - state["sent"])  # N-4: unsent bytes are not spent
            done(status, state["outcome"], state["sent"], start)

        def body():
            sent = 0
            outcome = "incomplete"  # client went away mid-body
            state["outcome"] = outcome
            next_check = MEDIA_REVOKE_CHECK_BYTES
            try:
                while sent < length:
                    if sent >= next_check:  # SR-M-12: a revoke stops the body within 1 MiB
                        d = store.get_device(device_id)
                        if d is None or d.status != "active":
                            outcome = "aborted_revoked"
                            return
                        next_check += MEDIA_REVOKE_CHECK_BYTES
                    chunk = os.pread(fd, min(_STREAM_CHUNK, length - sent), start + sent)
                    if not chunk:
                        outcome = "short_read"
                        return
                    sent += len(chunk)
                    state["sent"] = sent
                    yield chunk
                outcome = "ok"
            finally:
                state["outcome"] = outcome
                cleanup()

        headers = {**base_headers, "Content-Length": str(length),
                   "Content-Disposition": content_disposition(opened.name)}
        if status == 206:
            headers["Content-Range"] = f"bytes {start}-{end}/{size}"
        return _MediaStream(body(), cleanup, status_code=status, media_type=opened.mime, headers=headers)


class _MediaStream(StreamingResponse):
    """A StreamingResponse whose fd and concurrency slot are released even when the client goes
    away before the body generator ever starts (a never-started generator runs no ``finally``)."""

    def __init__(self, content, cleanup: Callable[[], None], **kwargs):
        super().__init__(content, **kwargs)
        self._cleanup = cleanup

    async def __call__(self, scope, receive, send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._cleanup()


__all__ = ["ByteBudget", "ConcurrencyGate", "add_routes", "byte_budget", "content_disposition",
           "content_limiter", "gate", "manifest_limiter", "parse_range", "reset_limits"]
