"""Process-wide pacing for Fubon account queries.

Fubon documents 帳務查詢 at five requests per second per login, shared by stock
and futures reads. Every account read in this process waits on one sliding
window, so bursts of up to five go out at once and nothing sleeps when the
quota is free.
"""
from __future__ import annotations

import threading
import time
from collections import deque

ACCOUNT_READS_PER_WINDOW = 5
ACCOUNT_WINDOW_SECONDS = 1.05


class AccountReadLimiter:
    def __init__(self, limit: int = ACCOUNT_READS_PER_WINDOW, window: float = ACCOUNT_WINDOW_SECONDS, clock=None, sleep=None):
        self._reads: deque[float] = deque(maxlen=limit)
        self._window = window
        self._lock = threading.Lock()
        self._clock = clock
        self._sleep = sleep

    def wait(self) -> None:
        while True:
            with self._lock:
                now = (self._clock or time.monotonic)()
                if len(self._reads) < (self._reads.maxlen or 0) or self._reads[0] + self._window <= now:
                    self._reads.append(now)
                    return
                delay = self._reads[0] + self._window - now
            (self._sleep or time.sleep)(delay)

    def reset(self) -> None:
        with self._lock:
            self._reads.clear()


ACCOUNT_READS = AccountReadLimiter()
