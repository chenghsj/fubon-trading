"""停止服務時，該放手的馬上放手，該等的等完。

`pnpm stop` 與啟動器只送 SIGTERM、不強制終止；橋接服務若為了等一條不會自己結束的
即時串流，或逐一等行情 socket 關閉而遲遲不退出，停止就會被回報為失敗，重新啟動也
停在一半。進行中的請求則相反：要等它做完才關閉券商連線，不能取消。全程離線。
"""
import logging
import re
import socket as tcp
import threading
import time
from unittest.mock import Mock

from fubon_bridge import __main__ as cli
from fubon_bridge.app import create_app
from fubon_bridge.broker import Broker
from fubon_bridge.config import Config
from fubon_bridge.passkeys import PasskeyStore


class SilentFeed:
    """A market socket whose server never answers the close handshake.

    fugle-marketdata's disconnect() then blocks for its own three-second limit.
    """

    def __init__(self):
        self.closing = threading.Event()
        self.release = threading.Event()

    def disconnect(self):
        self.closing.set()
        self.release.wait(3)


def test_close_does_not_wait_out_each_market_socket_in_turn(monkeypatch):
    monkeypatch.setattr('fubon_bridge.broker.MARKET_CLOSE_WAIT', 0.2)
    broker = Broker(Config(mode='paper', session='regular'))
    stock, futopt = SilentFeed(), SilentFeed()
    broker.sockets = dict(stock=stock, futopt=futopt)
    broker.connected_sockets = {'stock', 'futopt'}
    broker.sdk = sdk = Mock()
    started = time.monotonic()
    try:
        broker.close()
        elapsed = time.monotonic() - started
        assert stock.closing.is_set() and futopt.closing.is_set()
        # One silent socket alone used to hold the SDK shutdown for three seconds, two for six.
        assert elapsed < 1.5
        sdk.shutdown.assert_called_once_with()
        assert broker.sdk is None and not broker.connected_sockets
    finally:
        stock.release.set()
        futopt.release.set()


def test_close_shuts_the_sdk_down_even_when_a_socket_refuses_to_close():
    broker = Broker(Config(mode='paper', session='regular'))
    broker.sockets = dict(stock=Mock(disconnect=Mock(side_effect=RuntimeError('already closed'))), futopt=Mock())
    broker.sdk = sdk = Mock()
    broker.close()
    broker.sockets['futopt'].disconnect.assert_called_once_with()
    sdk.shutdown.assert_called_once_with()
    assert broker.sdk is None


class Bridge:
    """The real application behind a real server on a free port, built the way the CLI builds it."""

    def __init__(self, tmp_path):
        self.app = create_app(Config(), launch_token='launch', passkey_store=PasskeyStore(tmp_path / 'passkeys.db'))
        with tcp.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            self.port = probe.getsockname()[1]
        self.server = cli.BridgeServer(cli.server_config(self.app, self.port))
        self.thread = threading.Thread(target=self.server.run, daemon=True)
        self.clients = []
        self.log = []
        self.listener = logging.Handler()
        self.listener.emit = lambda record: self.log.append(record.getMessage())

    def __enter__(self):
        logging.getLogger('uvicorn.error').addHandler(self.listener)
        self.thread.start()
        deadline = time.monotonic() + 10
        while not self.server.started and time.monotonic() < deadline:
            time.sleep(0.02)
        assert self.server.started
        return self

    def __exit__(self, *_):
        self.server.should_exit = True
        for client in self.clients:
            client.close()
        self.thread.join(timeout=10)
        logging.getLogger('uvicorn.error').removeHandler(self.listener)

    def send(self, method, path, body=b''):
        client = tcp.create_connection(('127.0.0.1', self.port), timeout=5)
        self.clients.append(client)
        client.sendall((f'{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n'
                        f'Authorization: Bearer {self.app.state.session.issue()}\r\n'
                        f'Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n').encode() + body)
        return client

    def stops_within(self, seconds):
        self.server.should_exit = True
        self.thread.join(timeout=seconds)
        return not self.thread.is_alive()


def test_a_client_holding_the_event_stream_cannot_hold_a_stop(tmp_path):
    """uvicorn waits for open connections, and the stream never ends by itself."""
    with Bridge(tmp_path) as bridge:
        client = bridge.send('GET', '/api/v1/stream/data')
        received = b''
        while b'retry: 2000' not in received:
            chunk = client.recv(4096)
            assert chunk, received
            received += chunk
        assert b' 200 ' in received.split(b'\r\n', 1)[0]
        # The stop arrives while the client still reads and never hangs up. The stream
        # ends by itself, and nothing has to be cancelled for the stop to go on.
        assert bridge.stops_within(3)
        while chunk := client.recv(4096):
            received += chunk
        assert received.endswith(b'0\r\n\r\n')
    assert 'Shutting down' in bridge.log and not any(line.startswith('Cancel') for line in bridge.log)
    # The broker's share of a stop has its own line, between uvicorn's.
    assert bridge.log.index('Closing broker connections.') < bridge.log.index('Application shutdown complete.')


def test_a_stream_opened_after_the_hang_up_ends_at_once(tmp_path):
    """A reader that reconnects while the service stops must not start a stream that outlives the hang-up."""
    with Bridge(tmp_path) as bridge:
        bridge.app.state.end_streams()
        client = bridge.send('GET', '/api/v1/stream/data')
        received = b''
        while chunk := client.recv(4096):
            received += chunk
            if received.endswith(b'0\r\n\r\n'):
                break
        assert b' 200 ' in received.split(b'\r\n', 1)[0] and b'retry: 2000' in received
        assert received.endswith(b'0\r\n\r\n')


def test_a_stop_waits_for_a_request_in_flight_and_closes_the_broker_after_it(tmp_path, monkeypatch):
    """Cancelling it would close the broker under an order that is only half sent."""
    entered, release = threading.Event(), threading.Event()

    def slow(*_):
        entered.set()
        release.wait(30)

    with Bridge(tmp_path) as bridge:
        monkeypatch.setattr(bridge.app.state.broker, 'subscribe', slow)
        try:
            client = bridge.send('POST', '/api/v1/stream/subscribe', b'{"contract":{"code":"2330","security_type":"STK"},"quote_type":"Tick"}')
            assert entered.wait(5)
            assert not bridge.stops_within(1.5)
            assert 'Shutting down' in bridge.log and 'Closing broker connections.' not in bridge.log
        finally:
            release.set()
        assert bridge.stops_within(5)
        answer = b''
        while chunk := client.recv(4096):
            answer += chunk
        # The caller gets the real answer, not an error for something the broker did.
        assert b' 200 ' in answer.split(b'\r\n', 1)[0] and b'"success":true' in answer
    assert 'Closing broker connections.' in bridge.log and not any(line.startswith('Cancel') for line in bridge.log)


def test_server_log_lines_carry_the_time():
    """Without the time, a slow stop does not show which of its steps was the slow one."""
    cli.server_config(Mock(), 0)
    record = logging.LogRecord('uvicorn.error', logging.INFO, __file__, 0, 'Shutting down', None, None)
    line = logging.getLogger('uvicorn').handlers[0].format(record)
    assert re.fullmatch(r'\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},\d{3} .*Shutting down', line)


def test_the_cli_serves_with_no_limit_on_requests_in_flight(tmp_path, monkeypatch):
    monkeypatch.setattr(cli, 'ROOT', tmp_path)
    monkeypatch.setattr('sys.argv', ['bridge', '--no-browser'])
    monkeypatch.setattr(cli.Config, 'from_env', lambda: Config())
    monkeypatch.setattr(cli, 'create_app', Mock())
    served = Mock(return_value=Mock(force_exit=False, _captured_signals=[]))
    monkeypatch.setattr(cli, 'BridgeServer', served)
    cli.main()
    # When such a limit ends, uvicorn cancels whatever still runs, an order included.
    assert served.call_args.args[0].timeout_graceful_shutdown is None
