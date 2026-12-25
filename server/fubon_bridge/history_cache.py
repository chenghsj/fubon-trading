"""Short-lived cache for Fubon history reads that can no longer change.

Fills and close records for days that are fully over are final, so asking
Fubon for them again only spends the five-per-second account quota. A read is
cached only when every date it names is before today (Taipei); anything that
touches today, or tonight's night session, always goes to the broker. The
night session that opened yesterday trades until 05:00 and is filed under
yesterday, so yesterday only counts as over from 06:00.
"""
from __future__ import annotations

import copy
import threading
import time
from collections import OrderedDict
from datetime import timedelta
from typing import Any, Callable

from .mapping import field, now

HISTORY_FUNCTIONS = frozenset({"filled_history", "close_position_record"})
_TTL_SECONDS = 6 * 3600
_MAX_ENTRIES = 256


def _arg_key(value: Any) -> str:
    # Raw SDK accounts and market-type enums have no stable repr: key on what identifies them.
    if isinstance(value, str):
        return value
    account = field(value, "account", None)
    if account is not None:
        return f"acct:{field(value, 'branch_no', '')}:{account}"
    return str(getattr(value, "name", None) or value)


class HistoryCache:
    def __init__(self, clock: Callable[[], float] = time.monotonic, today: Callable[[], str] | None = None):
        self._entries: OrderedDict[tuple, tuple[float, Any]] = OrderedDict()
        self._lock = threading.Lock()
        self._clock = clock
        self._today = today or (lambda: (now() - timedelta(hours=6)).strftime("%Y%m%d"))

    def key(self, fn: Any, args: tuple, scope: str) -> tuple | None:
        name = getattr(fn, "__name__", "")
        if name not in HISTORY_FUNCTIONS:
            return None
        dates = [a for a in args if isinstance(a, str) and len(a) == 8 and a.isdigit()]
        if not dates or max(dates) >= self._today():
            return None
        owner = getattr(getattr(fn, "__self__", None), "__class__", type(None)).__name__
        return (scope, owner, name, *(_arg_key(a) for a in args))

    def get(self, key: tuple | None) -> tuple[bool, Any]:
        if key is None:
            return False, None
        with self._lock:
            hit = self._entries.get(key)
            if hit is None or self._clock() - hit[0] > _TTL_SECONDS:
                self._entries.pop(key, None)
                return False, None
            self._entries.move_to_end(key)
            return True, copy.deepcopy(hit[1])

    def put(self, key: tuple | None, value: Any) -> None:
        if key is None:
            return
        with self._lock:
            self._entries[key] = (self._clock(), copy.deepcopy(value))
            self._entries.move_to_end(key)
            while len(self._entries) > _MAX_ENTRIES:
                self._entries.popitem(last=False)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()


def cache_for(broker: Any) -> HistoryCache | None:
    """One cache per broker instance, so a new login or test double starts empty."""
    cache = getattr(broker, "history_cache", None)
    if cache is None:
        try:
            cache = HistoryCache()
            setattr(broker, "history_cache", cache)
        except (AttributeError, TypeError):
            return None
    return cache


def cached_read(broker: Any, fn: Any, args: tuple, read: Callable[[], Any]) -> Any:
    """Return `read()` for live data; for finished days reuse the last successful value."""
    cache = cache_for(broker)
    mode = str(field(getattr(broker, "config", None), "mode", "") or "")
    key = cache.key(fn, args, mode) if cache is not None else None
    hit, value = cache.get(key) if cache is not None else (False, None)
    if hit:
        return value
    value = read()
    if cache is not None:
        cache.put(key, value)
    return value
