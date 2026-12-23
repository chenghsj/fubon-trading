"""A panic inside the Fubon SDK's native code must reach the user as a clear answer.

Seen live: the disk filled, the SDK could not write its log and panicked, and
every later call panicked too (poisoned lock). The client only got a bare 500.
"""
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from fubon_bridge.app import create_app
from fubon_bridge.broker import SDK_BROKEN_MESSAGE, Broker, OrderNotSent, is_sdk_panic
from fubon_bridge.config import Config
from fubon_bridge.mapping import contract_from_ticker
from fubon_bridge.passkeys import PasskeyStore
from fubon_bridge.research import ResearchStore

# pyo3 raises its panics as this class: a BaseException, not an Exception.
PanicException = type('PanicException', (BaseException,), {'__module__': 'pyo3_runtime'})
POISONED = "called `Result::unwrap()` on an `Err` value: PoisonError { .. }"

ACCOUNT = dict(account_type='S', broker_id='LOCAL', account_id='X')
ORDER = dict(action='Buy', price=100, quantity=1, price_type='LMT', order_type='ROD')
PLACE_BODY = dict(contract=dict(code='2330', security_type='STK'), stock_order=dict(ORDER, account=ACCOUNT))


def test_recognises_only_the_native_panic():
    assert is_sdk_panic(PanicException(POISONED))
    assert is_sdk_panic(BaseExceptionGroup('unhandled errors in a TaskGroup', [PanicException(POISONED)]))
    assert not is_sdk_panic(RuntimeError(POISONED))
    assert not is_sdk_panic(KeyboardInterrupt())
    assert not is_sdk_panic(type('PanicException', (BaseException,), {'__module__': 'elsewhere'})())
    assert not is_sdk_panic(BaseExceptionGroup('other', [ValueError('x')]))


@pytest.fixture
def served(tmp_path):
    app = create_app(Config(mode='live', live_enabled=True), passkey_store=PasskeyStore(tmp_path / 'passkeys.db'),
                     research_store=ResearchStore(tmp_path / 'research.db'))
    broker = app.state.broker
    broker.account = Mock(return_value=ACCOUNT)
    with TestClient(app, raise_server_exceptions=False) as client:
        client.headers['Authorization'] = 'Bearer ' + app.state.session.issue()
        yield client, broker


def test_panic_while_placing_answers_outcome_unknown(served):
    client, broker = served
    broker.place = Mock(side_effect=PanicException(POISONED))
    response = client.post('/api/v1/order/place_order', json=PLACE_BODY)
    assert response.status_code == 409
    body = response.json()
    assert body['error_code'] == 'OrderOutcomeUnknown'
    assert SDK_BROKEN_MESSAGE in body['detail'] and '結果不確定' in body['detail']
    assert 'PoisonError' not in response.text
    assert broker.sdk_broken is True


@pytest.mark.parametrize('path, body', [
    ('/api/v1/order/cancel_order', dict(trade_id='t')),
    ('/api/v1/order/update_price', dict(trade_id='t', price=1)),
    ('/api/v1/order/update_qty', dict(trade_id='t', quantity=1)),
])
def test_panic_while_changing_an_order_answers_outcome_unknown(served, path, body):
    client, broker = served
    broker.mutate = Mock(side_effect=PanicException(POISONED))
    response = client.post(path, json=body)
    assert response.status_code == 409
    assert response.json()['error_code'] == 'OrderOutcomeUnknown'


def test_panic_while_reading_answers_service_broken(served):
    client, broker = served
    broker.order_list = Mock(side_effect=PanicException(POISONED))
    response = client.post('/api/v1/order/trades', json=ACCOUNT)
    assert response.status_code == 503
    assert response.json() == {'detail': SDK_BROKEN_MESSAGE, 'error_code': 'SdkBroken'}
    assert broker.sdk_broken is True


def test_other_base_exceptions_are_not_swallowed(served):
    client, broker = served
    broker.order_list = Mock(side_effect=RuntimeError('unrelated'))
    response = client.post('/api/v1/order/trades', json=ACCOUNT)
    assert response.status_code == 502
    assert broker.sdk_broken is False


def test_after_a_panic_the_next_order_is_refused_before_the_sdk(served):
    client, broker = served
    broker.order_list = Mock(side_effect=PanicException(POISONED))
    client.post('/api/v1/order/trades', json=ACCOUNT)
    broker.sdk = NS(stock=NS(place_order=Mock()), shutdown=Mock())
    broker.connected_sockets.add('stock')
    broker.raw_account = lambda _: object()
    broker.contract = lambda _: contract_from_ticker(dict(symbol='2330'), 'STK')
    response = client.post('/api/v1/order/place_order', json=PLACE_BODY)
    assert response.status_code == 400
    body = response.json()
    assert body['error_code'] == 'OrderNotSent'
    assert SDK_BROKEN_MESSAGE in body['detail'] and '沒有送出' in body['detail']
    broker.sdk.stock.place_order.assert_not_called()


@pytest.mark.parametrize('kind, code, market, account_type', [('STK', '2330', 'stock', 'S'), ('FUT', 'TXFA7', 'futopt', 'F')])
def test_broken_sdk_refuses_stock_and_futures_orders(kind, code, market, account_type):
    broker = Broker(Config(mode='live', live_enabled=True, session='regular'))
    broker.sdk = NS(stock=NS(place_order=Mock()), futopt=NS(place_order=Mock()))
    broker.connected_sockets.update({'stock', 'futopt'})
    broker.refresh_market_sessions = lambda **_: None
    broker.session_for = lambda _: 'regular'
    broker.raw_account = lambda _: object()
    broker.contract = lambda _: contract_from_ticker(dict(symbol=code), kind)
    broker.sdk_broken = True
    with pytest.raises(OrderNotSent, match='沒有送出'):
        broker.place(dict(code=code, security_type=kind), ORDER, dict(ACCOUNT, account_type=account_type))
    getattr(broker.sdk, market).place_order.assert_not_called()


def test_a_healthy_sdk_still_receives_the_order():
    broker = Broker(Config(mode='live', live_enabled=True))
    broker.sdk = NS(stock=NS(place_order=Mock(return_value=NS(is_success=False, message='stop here', data=None))))
    broker.connected_sockets.add('stock')
    broker.raw_account = lambda _: object()
    broker.contract = lambda _: contract_from_ticker(dict(symbol='2330'), 'STK')
    with pytest.raises(ValueError, match='stop here'):
        broker.place(dict(code='2330', security_type='STK'), ORDER, ACCOUNT)
    broker.sdk.stock.place_order.assert_called_once()


def test_broken_sdk_refuses_a_cancel_before_the_sdk():
    from test_bridge import fake_live_broker
    broker, row, captured = fake_live_broker("afterhours")
    account = broker.account_rows()[0]
    trade = broker._remember(row, broker.catalog["TXFK6"], account)
    # every SDK call panics once it is broken, the order read before a cancel included
    broker.sdk.futopt.get_order_results = Mock(side_effect=PanicException(POISONED))
    broker.sdk_broken = True
    with pytest.raises(OrderNotSent, match='沒有送出'):
        broker.mutate(trade["order"]["id"], "cancel")
    broker.sdk.futopt.get_order_results.assert_not_called()
    assert not captured


def test_a_new_sdk_object_clears_the_broken_mark():
    sdk = Mock()
    sdk.apikey_login.return_value = NS(is_success=False, message='login refused', data=None)
    broker = Broker(Config(mode='live', live_enabled=True, personal_id='A123456789', api_key='k', cert_path='c', cert_password='p'),
                    sdk_factory=Mock(return_value=sdk))
    broker.sdk_broken = True
    broker.connect()
    broker.sdk_factory.assert_called_once()
    assert broker.sdk_broken is False
