"""Live order reads carry executions, including orders placed outside this app."""
from datetime import datetime
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

from fubon_bridge.broker import Broker
from fubon_bridge.config import Config
from fubon_bridge.mapping import TAIPEI, contract_from_ticker


def ok(data):
    return NS(is_success=True, data=data, message=None)


def fill(number, price, lots, *, time='09:15:23.120', date='2026/12/16', action='Buy', order_no='P1'):
    return NS(date=date, order_no=order_no, filled_no=number, filled_time=time, buy_sell=action,
              filled_lot=lots, filled_price=price, symbol='FITM', expiry_date='202612', asset_type=1)


def futures_broker(fills, *, market='Future', filled=2):
    broker = Broker(Config(mode='live', live_enabled=True, session='regular'))
    row = NS(lot=2, after_lot=2, filled_lot=filled, status=50 if filled else 10, seq_no='phone', order_no='P1',
             date='2026/12/16', symbol='FITM', expiry_date='202612', buy_sell='Buy', price=25000,
             order_type='New', asset_type=1, market_type=market)
    history = Mock(return_value=ok(fills))
    broker.sdk = NS(futopt=NS(get_order_results=lambda *_: ok([row]), filled_history=history,
                              convert_symbol=lambda *a, **kw: 'TMFL6'))
    broker.accounts_raw[('F', '15901', '123')] = NS(name='test')
    broker.catalog['TMFL6'] = contract_from_ticker(
        dict(symbol='TMFL6', referencePrice=25000, settlementDate='2026-12-16'), 'FUT')
    broker.catalog_full.add('TMFL6')
    return broker, row, history, broker.account_rows()[0]


def deals_of(broker, account):
    [trade] = broker.order_list(account)
    return trade['status']['deals']


def test_filled_order_carries_its_executions():
    broker, _, _, account = futures_broker([fill('1', 25001, 1), fill('2', 25002, 1, time='09:15:24')])
    deals = deals_of(broker, account)
    assert [(d['seq'], d['price'], d['quantity']) for d in deals] == [('1', 25001, 1), ('2', 25002, 1)]
    assert deals[0]['ts'] == pytest.approx(datetime(2026, 12, 16, 9, 15, 23, 120000, tzinfo=TAIPEI).timestamp())
    # A cache-only read keeps them too.
    [cached] = broker.order_list(account, refresh=False)
    assert cached['status']['deals'] == deals


def test_working_orders_do_not_query_executions():
    broker, _, history, account = futures_broker([], filled=0)
    assert deals_of(broker, account) == []
    history.assert_not_called()


def test_executions_are_read_again_only_when_filled_quantity_changes():
    broker, row, history, account = futures_broker([fill('1', 25001, 1)], filled=1)
    assert len(deals_of(broker, account)) == 1
    assert len(deals_of(broker, account)) == 1
    assert history.call_count == 1
    row.filled_lot = 2
    history.return_value = ok([fill('1', 25001, 1), fill('2', 25002, 1)])
    assert len(deals_of(broker, account)) == 2
    assert history.call_count == 2


def test_incomplete_executions_are_withheld_and_retried():
    broker, _, history, account = futures_broker([fill('1', 25001, 1)])
    assert deals_of(broker, account) == []
    history.return_value = ok([fill('1', 25001, 1), fill('2', 25002, 1)])
    assert len(deals_of(broker, account)) == 2


def test_other_orders_and_sides_are_not_attributed():
    broker, _, _, account = futures_broker([fill('1', 25001, 2, order_no='P2'), fill('2', 25002, 2, action='Sell')])
    assert deals_of(broker, account) == []


def test_repeated_execution_rows_count_once():
    one = fill('1', 25001, 2)
    broker, _, _, account = futures_broker([one, one])
    assert len(deals_of(broker, account)) == 1


def test_execution_query_failure_keeps_the_order_list():
    broker, _, history, account = futures_broker([])
    history.side_effect = RuntimeError('boom')
    [trade] = broker.order_list(account)
    assert trade['status']['status'] == 'Filled' and trade['status']['deals'] == []


def test_night_order_reads_night_executions():
    pytest.importorskip('fubon_neo')
    broker, _, history, account = futures_broker([fill('1', 25001, 2, time='21:05:00')], market='FutureNight')
    assert len(deals_of(broker, account)) == 1
    assert str(history.call_args.args[1]).endswith('FutureNight')


def test_stock_executions_are_reported_in_lots():
    broker = Broker(Config(mode='live', live_enabled=True, session='regular'))
    row = NS(quantity=2000, after_qty=2000, filled_qty=2000, status=50, seq_no='phone', order_no='S1',
             date='2026/12/16', stock_no='2330', buy_sell='Sell', price=1000, market_type='Common')
    history = Mock(return_value=ok([NS(date='2026/12/16', order_no='S1', filled_no='9', filled_time='10:00:00',
                                       buy_sell='Sell', filled_qty=2000, filled_price=1000, stock_no='2330')]))
    broker.sdk = NS(stock=NS(get_order_results=lambda *_: ok([row]), filled_history=history))
    broker.accounts_raw[('S', '96', '456')] = NS(name='test')
    broker.catalog['2330'] = contract_from_ticker(dict(symbol='2330', referencePrice=1000, exchange='TSE'), 'STK')
    broker.catalog_full.add('2330')
    deals = deals_of(broker, broker.account_rows()[0])
    assert [(d['seq'], d['price'], d['quantity']) for d in deals] == [('9', 1000, 2)]


@pytest.mark.parametrize('placed', [
    dict(seq_no='other'), dict(date='2026/12/17'), dict(seq_no='', order_no='P1'),
    dict(date='2026/12/17', order_no=''),
], ids=['different-seq', 'different-booking-date', 'no-seq-yet', 'no-order-number-yet'])
def test_fill_closes_the_order_published_by_the_placement_response(placed):
    broker, row, _, account = futures_broker([fill('1', 25001, 2)])
    first = NS(**{**vars(row), 'filled_lot': 0, 'status': 10, **placed})
    published = broker._remember(first, broker._row_contract(first, account), account)
    for _ in range(2):  # later reads must keep resolving to the same order
        [trade] = broker.order_list(account)
        assert trade['order']['id'] == published['order']['id']
        assert trade['status']['status'] == 'Filled' and trade['status']['deal_quantity'] == 2
        assert [d['seq'] for d in trade['status']['deals']] == ['1']


@pytest.mark.parametrize('other', [
    dict(seq_no='other', order_no='P2'), dict(seq_no='other', buy_sell='Sell'), dict(seq_no='', order_no=''),
], ids=['different-order-number', 'opposite-side', 'no-identifiers'])
def test_unrelated_working_order_is_not_merged_into_a_fill(other):
    broker, row, _, account = futures_broker([fill('1', 25001, 2)])
    first = NS(**{**vars(row), 'filled_lot': 0, 'status': 10, **other})
    broker._remember(first, broker._row_contract(first, account), account)
    assert sorted(t['status']['status'] for t in broker.order_list(account)) == ['Filled', 'Submitted']


def test_rows_listed_together_stay_separate_orders():
    broker, row, _, account = futures_broker([fill('1', 25001, 2)])
    working = NS(**{**vars(row), 'filled_lot': 0, 'status': 10, 'seq_no': 'second'})
    broker.sdk.futopt.get_order_results = lambda *_: ok([working, row])
    for _ in range(2):
        assert sorted(t['status']['status'] for t in broker.order_list(account)) == ['Filled', 'Submitted']
