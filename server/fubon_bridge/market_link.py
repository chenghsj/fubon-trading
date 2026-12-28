"""Bounded connection attempts for the SDK's market-data WebSockets.

fugle-marketdata's `connect()` busy-waits until authentication succeeds or
fails. A connection that never opens produces neither, so the call would spin
forever. Every attempt therefore runs on its own thread with a deadline, and
callers never wait for one while holding the broker lock.
"""
import threading
import time


# Seconds to wait before the next attempt, by consecutive failures so far.
RETRY_DELAYS = (0, 1, 2, 4, 8, 15)


def _unauthenticated():
    try:
        from fugle_marketdata.websocket.client import AuthenticationState
    except ImportError:
        return 3
    return AuthenticationState.UNAUTHENTICATED


class MarketConnectionError(ValueError):
    """The market feed is down for now; registered subscriptions replay once it returns."""


class Attempt:
    def __init__(self):
        self.done = threading.Event()
        self.failed = threading.Event()
        self.error = None

    def wait(self, timeout):
        # The attempt enforces its own deadline; the margin covers its cleanup.
        if not self.done.wait(timeout + 5) or self.error is not None:
            raise MarketConnectionError('富邦行情連線失敗，服務會自動重試') from self.error


class Link:
    def __init__(self):
        self.attempt = None
        self.failures = 0
        self.retry_at = 0.0
        # Bumped by every disconnect/error event, so an attempt can tell that
        # its connection died before it was published as connected.
        self.epoch = 0
        # Set by the first connection that succeeds and kept: until then nothing
        # was lost, so a page has nothing to catch up on.
        self.opened = False


def connect_within(socket, timeout, failed):
    """Run `socket.connect()`; raise if it fails, errors or exceeds `timeout`."""
    finished = threading.Event()
    outcome = []

    def run():
        try:
            socket.connect()
        except Exception as error:
            outcome.append(error)
        finally:
            finished.set()

    threading.Thread(target=run, name='fubon-market-connect', daemon=True).start()
    deadline = time.monotonic() + timeout
    while not finished.wait(0.05):
        if failed.is_set() or time.monotonic() >= deadline:
            error = TimeoutError('market websocket did not connect')
            # The only exits from the SDK's wait loop are these two states.
            socket.error = error
            socket.auth_status = _unauthenticated()
            finished.wait(2)
            raise error
    if outcome:
        raise outcome[0]
