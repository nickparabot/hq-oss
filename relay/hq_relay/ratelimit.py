"""In-memory sliding-window rate limits (contract §6). A restart resets them; one process."""

from __future__ import annotations

import math
import threading
import time
from collections import deque
from typing import Callable, Hashable, Sequence


class SlidingWindow:
    """At most `limit` hits per `window` seconds per key."""

    def __init__(self, limit: int, window: float, clock: Callable[[], float] = time.monotonic):
        self.limit = limit
        self.window = window
        self._clock = clock
        self._hits: dict[Hashable, deque[float]] = {}
        self._lock = threading.Lock()
        self._ops = 0

    def _trim(self, key: Hashable, now: float) -> deque[float]:
        q = self._hits.get(key)
        if q is None:
            q = self._hits[key] = deque()
        while q and q[0] <= now - self.window:
            q.popleft()
        return q

    def _gc(self, now: float) -> None:
        self._ops += 1
        if self._ops % 1024:
            return
        for key in [k for k, q in self._hits.items() if not q or q[-1] <= now - self.window]:
            del self._hits[key]

    def retry_after(self, key: Hashable) -> int:
        """0 if a hit is allowed now, else whole seconds to wait. Does not record."""
        with self._lock:
            now = self._clock()
            q = self._trim(key, now)
            if len(q) < self.limit:
                return 0
            return max(1, math.ceil(q[0] + self.window - now))

    def hit(self, key: Hashable) -> None:
        with self._lock:
            now = self._clock()
            self._trim(key, now).append(now)
            self._gc(now)

    def take(self, key: Hashable) -> int:
        """Record a hit if allowed. Returns 0 on success, else retry-after seconds."""
        with self._lock:
            now = self._clock()
            q = self._trim(key, now)
            if len(q) >= self.limit:
                return max(1, math.ceil(q[0] + self.window - now))
            q.append(now)
            self._gc(now)
            return 0


class MultiWindow:
    """All windows must allow; a hit is recorded in every window only if all allow."""

    def __init__(self, specs: Sequence[tuple[int, int]], clock: Callable[[], float] = time.monotonic):
        self._windows = [SlidingWindow(n, s, clock) for n, s in specs]
        self._lock = threading.Lock()

    def take(self, key: Hashable) -> int:
        with self._lock:
            wait = max((w.retry_after(key) for w in self._windows), default=0)
            if wait:
                return wait
            for w in self._windows:
                w.hit(key)
            return 0
