"""A 條件單 that triggers but is refused reaches the terminal, and only that."""
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

from fubon_bridge import broker as broker_module
from test_order_deals import futures_broker

REASON = '超過客戶可平倉口數(後檯)[8481301]'


def rejected(**changes):
    return NS(**{**dict(status=90, date='2026/12/16', branch_no='15901', account='123', seq_no='S9', order_no=None,
                        symbol='FITM', expiry_date='202612', buy_sell='BSAction.Buy', lot=2, user_def='G00001',
                        error_message=REASON), **changes})


@pytest.fixture
def broker(monkeypatch):
    class Inline:
        def __init__(self, target, **_):
            self.start = target
    broker, *_ = futures_broker([], filled=0)
    broker.emit = Mock()
    monkeypatch.setattr(broker_module.threading, 'Thread', Inline)
    return broker


def failures(broker):
    return [call.args[1] for call in broker.emit.call_args_list if call.args[0] == 'fubon_condition_failed']


def test_refused_condition_order_is_reported_with_the_broker_reason(broker):
    broker._on_order(None, rejected())
    assert failures(broker) == [dict(id='15901:123:2026/12/16:S9', code='TMFL6', action='Buy', quantity=2, unit='口', reason=REASON)]
    broker.emit.assert_called_with('fubon_reconcile_required', {'reason': 'broker_order'})


def test_report_has_the_same_id_as_the_order_list(broker):
    row = rejected(price=0, filled_lot=0, after_lot=0, order_type='Close', asset_type=1, market_type='FutureNight')
    broker.sdk.futopt.get_order_results = lambda *a: NS(is_success=True, data=[row] if a[1:] else [], message=None)
    [trade] = broker.order_list(broker.account_rows()[0])
    broker._on_order(None, row)
    assert failures(broker)[0]['id'] == trade['order']['id']
    assert (trade['status']['status'], trade['status']['msg'], trade['order']['custom_field']) == ('Failed', REASON, 'G00001')


def test_stock_condition_order_is_reported_in_shares(broker):
    broker._on_order(None, rejected(symbol=None, stock_no='2330', expiry_date=None, lot=None, quantity=2000, buy_sell='Sell'))
    [report] = failures(broker)
    assert (report['code'], report['quantity'], report['unit']) == ('2330', 2000, '股')


@pytest.mark.parametrize('changes', [dict(status=10), dict(status=50), dict(status=None), dict(user_def='FubonWeb'),
                                     dict(user_def=None), dict(user_def='sjgrid'), dict(user_def='G000017')], ids=str)
def test_other_reports_are_not_condition_failures(broker, changes):
    broker._on_order(None, rejected(**changes))
    assert failures(broker) == []


def test_symbol_lookup_failure_still_reports(broker):
    broker.sdk.futopt.convert_symbol = Mock(side_effect=RuntimeError)
    broker._on_order(None, rejected())
    assert failures(broker)[0]['code'] == 'FITM 202612'


def test_every_refusal_is_logged_without_the_account(broker, caplog):
    with caplog.at_level('WARNING', logger='fubon_bridge.mutations'):
        broker._on_order(None, rejected(user_def=None, account='7654321'))
    assert REASON in caplog.text and 'tag=-' in caplog.text and '7654321' not in caplog.text


@pytest.mark.parametrize('args', [(), (None,), (None, None), ('boom', object()), (None, rejected(status='x'))])
def test_unreadable_report_still_requests_reconciliation(broker, args):
    broker._on_order(*args)
    assert failures(broker) == []
    broker.emit.assert_called_with('fubon_reconcile_required', {'reason': 'broker_order'})
