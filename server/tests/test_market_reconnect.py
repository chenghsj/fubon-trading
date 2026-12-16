"""行情 WebSocket 重連回歸測試。

fugle-marketdata 的 connect() 會 busy-wait 到 auth_status 變成成功或失敗；
連線沒建立時兩者都不會發生。這裡的 SDKSocket 重現同樣行為，全程離線。
"""
import socket as tcp
import threading
import time
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

from fubon_bridge.broker import Broker
from fubon_bridge.config import Config
from fubon_bridge.mapping import contract_from_ticker
from fubon_bridge.native_panels import NativePanels


class SDKSocket:
    def __init__(self):
        self.up = True
        self.refuse = False
        self.auth_status = 0
        self.error = None
        self.handlers = {}
        self.attempts = 0
        self.subscribed = []
        self.entered = threading.Event()

    def on(self, event, handler):
        self.handlers.setdefault(event, []).append(handler)

    def emit(self, event, *args):
        for handler in self.handlers.get(event, []):
            handler(*args)

    def connect(self):
        self.attempts += 1
        self.entered.set()
        if self.up:
            self.auth_status = 2
        elif self.refuse:
            self.emit('error', ConnectionRefusedError())
        while self.auth_status not in (2, 3):
            time.sleep(0.005)
        if self.error is not None:
            raise self.error

    def disconnect(self):
        self.auth_status = 0
        self.error = None

    def subscribe(self, params):
        assert self.auth_status == 2
        self.subscribed.append(params)


KEY = dict(code='TXFK6', security_type='FUT')


@pytest.fixture
def link():
    broker = Broker(Config(mode='paper', session='regular'))
    socket = SDKSocket()
    broker.sdk = NS(marketdata=NS(websocket_client=NS(futopt=socket, stock=socket)))
    broker.catalog['TXFK6'] = contract_from_ticker(dict(symbol='TXFK6'), 'FUT')
    broker.catalog_full.add('TXFK6')
    broker.connect_timeout = 0.5
    yield NS(broker=broker, socket=socket)
    # Release any connect() still spinning so no thread outlives the test.
    socket.auth_status = 3


def run(fn, *args):
    outcome = NS(error=None)
    def target():
        try:
            fn(*args)
        except Exception as error:
            outcome.error = error
    outcome.thread = threading.Thread(target=target, daemon=True)
    outcome.thread.start()
    return outcome


def lock_is_free(broker):
    acquired = broker.lock.acquire(timeout=0.2)
    if acquired:
        broker.lock.release()
    return acquired


def drop(link):
    link.broker.subscribe(KEY, 'Tick')
    link.broker.subscribe(KEY, 'BidAsk')
    assert link.broker.market_connected()
    link.socket.up = False
    link.socket.emit('disconnect')
    link.socket.entered.clear()
    link.socket.subscribed.clear()
    assert not link.broker.market_connected()


def test_reconnect_that_never_opens_gives_up_after_the_timeout(link):
    drop(link)
    call = run(link.broker.subscribe, KEY, 'Tick')
    call.thread.join(5)
    assert not call.thread.is_alive()
    assert call.error is not None
    assert not link.broker.market_connected()


def test_first_connection_that_never_opens_gives_up_after_the_timeout(link):
    link.socket.up = False
    call = run(link.broker.subscribe, KEY, 'Tick')
    call.thread.join(5)
    assert not call.thread.is_alive()
    assert call.error is not None


def test_broker_lock_stays_available_while_reconnecting(link):
    drop(link)
    link.broker.connect_timeout = 3
    call = run(link.broker.subscribe, KEY, 'Tick')
    assert link.socket.entered.wait(2)
    assert lock_is_free(link.broker)
    link.socket.auth_status = 2
    call.thread.join(5)
    assert call.error is None


def test_socket_error_fails_without_waiting_for_the_timeout(link):
    drop(link)
    link.socket.refuse = True
    link.broker.connect_timeout = 30
    call = run(link.broker.subscribe, KEY, 'Tick')
    call.thread.join(5)
    assert not call.thread.is_alive()
    assert call.error is not None


def test_concurrent_subscribers_share_one_connection_attempt(link):
    drop(link)
    link.broker.connect_timeout = 3
    before = link.socket.attempts
    first = run(link.broker.subscribe, KEY, 'Tick')
    assert link.socket.entered.wait(2)
    second = run(link.broker.subscribe, KEY, 'BidAsk')
    time.sleep(0.2)
    link.socket.auth_status = 2
    first.thread.join(5)
    second.thread.join(5)
    assert first.error is None and second.error is None
    assert link.socket.attempts == before + 1


def test_recovers_without_a_browser_once_the_network_returns(link):
    drop(link)
    call = run(link.broker.subscribe, KEY, 'Tick')
    call.thread.join(5)
    link.socket.up = True
    deadline = time.monotonic() + 8
    while not link.broker.market_connected() and time.monotonic() < deadline:
        link.broker.recover_market_sockets()
        time.sleep(0.05)
    assert link.broker.market_connected()
    assert {row['channel'] for row in link.socket.subscribed} == {'trades', 'books'}


def test_repeated_failures_back_off(link, monkeypatch):
    drop(link)
    link.socket.refuse = True
    clock = [1000.0]
    monkeypatch.setattr(link.broker, '_retry_clock', lambda: clock[0], raising=False)
    before = link.socket.attempts
    def tick():
        link.broker.recover_market_sockets()
        deadline = time.monotonic() + 3
        while link.broker.market_connecting('futopt') and time.monotonic() < deadline:
            time.sleep(0.01)
        return link.socket.attempts - before
    assert tick() == 1
    assert tick() == 2      # the first retry is immediate
    assert tick() == 2      # then 1 second
    clock[0] += 1.1
    assert tick() == 3
    clock[0] += 1.1
    assert tick() == 3      # then 2 seconds
    clock[0] += 1.0
    assert tick() == 4


def test_session_rollover_inside_a_locked_order_path_does_not_wait_for_the_network(link, monkeypatch):
    from dataclasses import replace
    drop(link)
    link.broker.config = replace(link.broker.config, session='auto')
    contract = dict(link.broker.catalog['TXFK6'], market_session='regular',
                    market_open='2026-12-16T08:45:00+08:00', market_close='2026-12-16T13:45:00+08:00')
    for sub in link.broker.subscriptions.values():
        sub['contract'] = contract
    rolled = dict(contract, market_session='afterhours')
    monkeypatch.setattr(link.broker, 'market_contract', lambda _: rolled)
    link.broker.connect_timeout = 3
    def locked():
        with link.broker.lock:
            link.broker.refresh_market_sessions(wait=False)
    call = run(locked)
    call.thread.join(1)
    assert not call.thread.is_alive()
    assert call.error is None
    assert not link.broker.market_connected()


def test_index_subscription_connects_outside_the_broker_lock(link):
    link.socket.up = False
    link.broker.connect_timeout = 3
    panels = NativePanels(link.broker)
    panels.query = Mock(return_value=dict(rows=[]))
    call = run(panels.subscribe_index, NS(symbol='IX0001', lease_id='qa-index-lease-0001'))
    assert link.socket.entered.wait(2)
    assert lock_is_free(link.broker)
    link.socket.auth_status = 2
    call.thread.join(5)
    assert call.error is None
    assert link.socket.subscribed == [dict(channel='indices', symbol='IX0001')]


def test_real_sdk_client_is_released_when_the_endpoint_is_unreachable(link):
    module = pytest.importorskip('fugle_marketdata.websocket.futopt')
    with tcp.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    client = module.WebSocketFutOptClient(url=f'ws://127.0.0.1:{port}', sdk_token='offline-test')
    link.broker.sdk.marketdata.websocket_client.futopt = client
    threads = set(threading.enumerate())
    call = run(link.broker.subscribe, KEY, 'Tick')
    call.thread.join(5)
    stuck = call.thread.is_alive()
    client.auth_status = 3
    assert not stuck
    assert call.error is not None
    deadline = time.monotonic() + 3
    while set(threading.enumerate()) - threads and time.monotonic() < deadline:
        time.sleep(0.05)
    assert not set(threading.enumerate()) - threads


def test_recovery_leaves_futures_to_session_refresh_while_the_schedule_is_unavailable(link):
    drop(link)
    link.socket.up = True
    link.broker.session_error = '期權自動盤別更新失敗'
    before = link.socket.attempts
    link.broker.recover_market_sockets()
    time.sleep(0.2)
    assert link.socket.attempts == before
    assert not link.broker.market_connecting('futopt')


def test_market_timeout_during_login_does_not_fail_the_broker_session(monkeypatch):
    from dataclasses import replace
    socket = SDKSocket()
    socket.up = False
    socket.refuse = True
    account = NS(account_type='futopt', branch_no='1', account='2', name='offline QA')
    sdk = Mock()
    sdk.apikey_login.return_value = NS(is_success=True, data=[account])
    sdk.marketdata.websocket_client.futopt = socket
    config = replace(Config(mode='paper', session='regular'), personal_id='x', api_key='x',
                     cert_path='x', cert_password='x')
    monkeypatch.setattr(Config, 'with_credentials', lambda self: self)
    broker = Broker(config, sdk_factory=lambda: sdk)
    broker.catalog['TXFK6'] = contract_from_ticker(dict(symbol='TXFK6'), 'FUT')
    broker.catalog_full.add('TXFK6')
    working = dict(contract=KEY, order=dict(id='resting'), status=dict(status='Submitted'))
    broker.paper = NS(refresh=Mock(), orders=dict(resting=working), tick=Mock())
    broker.connect()
    assert broker.error is None
    assert broker.sdk is sdk
    assert {key[1] for key in broker.subscriptions} == {'Tick', 'BidAsk'}


def test_concurrent_index_subscribers_attach_socket_handlers_once(link):
    attached = []
    original = link.socket.on
    def slow_on(event, handler):
        if threading.current_thread().name.startswith('index-'):
            attached.append(event)
            time.sleep(0.05)
        original(event, handler)
    link.broker.market_socket('stock')
    link.socket.on = slow_on
    class SlowRead(NativePanels):
        # Widens the gap between checking and setting the attached socket.
        def __getattribute__(self, name):
            try:
                return super().__getattribute__(name)
            finally:
                if name == '_attached_index_socket':
                    time.sleep(0.05)
    panels = SlowRead(link.broker)
    threads = [threading.Thread(target=panels._index_socket, name=f'index-{i}') for i in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)
    assert sorted(attached) == ['disconnect', 'error', 'message']
