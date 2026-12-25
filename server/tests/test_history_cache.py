import threading
from types import SimpleNamespace

from fubon_bridge.account_rate import AccountReadLimiter
from fubon_bridge.history_cache import HistoryCache, cached_read


class Futopt:
    def __init__(self):
        self.calls = 0

    def filled_history(self, *args):
        self.calls += 1
        return [{"n": self.calls}]

    def get_order_results(self, *args):
        self.calls += 1
        return [{"n": self.calls}]


def broker(today="20261217"):
    b = SimpleNamespace(config=SimpleNamespace(mode="live"))
    b.history_cache = HistoryCache(today=lambda: today)
    return b


ACCOUNT = SimpleNamespace(account="123", branch_no="9A")


def test_finished_days_are_read_once_and_copies_are_isolated():
    b, api = broker(), Futopt()
    args = (ACCOUNT, "Future", "20261201", "20261216")
    first = cached_read(b, api.filled_history, args, lambda: api.filled_history(*args))
    first[0]["n"] = 99
    second = cached_read(b, api.filled_history, args, lambda: api.filled_history(*args))
    assert api.calls == 1
    assert second == [{"n": 1}]


def test_ranges_touching_today_and_live_reads_always_go_to_the_broker():
    b, api = broker(), Futopt()
    today = (ACCOUNT, "Future", "20261210", "20261217")
    for _ in range(2):
        cached_read(b, api.filled_history, today, lambda: api.filled_history(*today))
        cached_read(b, api.get_order_results, (ACCOUNT,), lambda: api.get_order_results(ACCOUNT))
    assert api.calls == 4


def test_accounts_and_errors_are_not_shared():
    b, api = broker(), Futopt()
    other = SimpleNamespace(account="456", branch_no="9A")
    for acct in (ACCOUNT, other):
        args = (acct, "Future", "20261201", "20261201")
        cached_read(b, api.filled_history, args, lambda: api.filled_history(*args))
    assert api.calls == 2

    def fail():
        raise ValueError("boom")
    args = (ACCOUNT, "Future", "20261202", "20261202")
    for _ in range(2):
        try:
            cached_read(b, api.filled_history, args, fail)
        except ValueError:
            pass
    assert cached_read(b, api.filled_history, args, lambda: api.filled_history(*args)) == [{"n": 3}]


def test_limiter_lets_a_burst_through_then_waits_for_the_window():
    t = [0.0]
    slept = []

    def sleep(d):
        slept.append(round(d, 2))
        t[0] += d

    limiter = AccountReadLimiter(limit=5, window=1.05, clock=lambda: t[0], sleep=sleep)
    for _ in range(5):
        limiter.wait()
    assert slept == []
    limiter.wait()
    assert slept == [1.05]


def test_limiter_is_shared_across_threads():
    t, lock, slept = [0.0], threading.Lock(), []

    def sleep(d):
        with lock:
            slept.append(d)
            t[0] += d

    limiter = AccountReadLimiter(limit=5, window=1.0, clock=lambda: t[0], sleep=sleep)
    threads = [threading.Thread(target=limiter.wait) for _ in range(10)]
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    assert slept  # the second five had to wait for the window


def test_yesterday_stays_live_until_its_night_session_has_closed(monkeypatch):
    from datetime import datetime

    import fubon_bridge.history_cache as module
    from fubon_bridge.mapping import TAIPEI

    def close_position_record():
        pass

    november = (ACCOUNT, "20261101", "20261130")
    for hour, cached in ((1, False), (5, False), (6, True), (15, True)):
        monkeypatch.setattr(module, "now", lambda hour=hour: datetime(2026, 12, 1, hour, tzinfo=TAIPEI))
        assert (HistoryCache().key(close_position_record, november, "live") is not None) is cached
