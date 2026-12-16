"""A pushed fill closes the matching order without waiting for an order query."""
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest

from test_order_deals import futures_broker, ok


def push(number='1', lots=2, **changes):
    return NS(**{**dict(date='2026/12/16', branch_no='15901', account='123', order_no='P1', seq_no=None,
                        symbol='FITM', expiry_date='202612', buy_sell='Buy', filled_no=number,
                        filled_lots=lots, filled_price=25001.0, filled_time='21:05:00'), **changes})


@pytest.fixture
def working():
    broker, row, _, account = futures_broker([], filled=0)
    broker.emit = Mock()
    [trade] = broker.order_list(account)
    assert trade['status']['status'] == 'Submitted'
    def status():
        [current] = broker.order_list(account, refresh=False)
        return current['status']['status'], current['status']['deal_quantity']
    return broker, row, account, status


def test_full_fill_is_visible_from_cache_without_an_order_query(working):
    broker, _, _, status = working
    broker.sdk.futopt.get_order_results = Mock(side_effect=RuntimeError('broker unavailable'))
    broker._on_fill(None, push())
    assert status() == ('Filled', 2)
    broker.sdk.futopt.get_order_results.assert_not_called()


def test_partial_fills_accumulate(working):
    broker, _, _, status = working
    broker._on_fill(None, push('1', 1))
    assert status() == ('PartFilled', 1)
    broker._on_fill(None, push('2', 1))
    assert status() == ('Filled', 2)


def test_redelivered_fill_counts_once(working):
    broker, _, _, status = working
    broker._on_fill(None, push('1', 1))
    assert status() == ('PartFilled', 1)
    broker._on_fill(None, push('1', 1))
    assert status() == ('PartFilled', 1)


def test_lagging_order_result_does_not_undo_a_pushed_fill(working):
    broker, _, account, status = working
    broker._on_fill(None, push())
    [trade] = broker.order_list(account)
    assert trade['status']['status'] == 'Filled'


def test_order_result_that_already_counts_the_fill_is_not_doubled(working):
    broker, row, account, status = working
    row.filled_lot = 1
    broker.order_list(account)
    broker._on_fill(None, push('1', 1))
    assert status() == ('PartFilled', 1)


def test_cancelled_order_is_left_to_the_broker(working):
    broker, row, account, status = working
    row.status = 30
    broker.order_list(account)
    broker._on_fill(None, push())
    assert status() == ('Cancelled', 0)


@pytest.mark.parametrize('changes', [
    dict(order_no='P2'), dict(order_no=''), dict(account='999'), dict(branch_no='999'),
    dict(buy_sell='Sell'), dict(filled_no=''), dict(filled_lots=0), dict(filled_lots=5),
    dict(filled_lots=float('nan')), dict(symbol_leg2='FITM'),
], ids=str)
def test_fill_that_does_not_match_changes_nothing(working, changes):
    broker, _, _, status = working
    broker._on_fill(None, push(**changes))
    assert status() == ('Submitted', 0)


def test_fill_for_another_contract_changes_nothing(working):
    broker, _, _, status = working
    broker._row_contract = Mock(return_value=dict(code='TXFL6'))
    broker._on_fill(None, push())
    assert status() == ('Submitted', 0)


@pytest.mark.parametrize('args', [(), (None,), (None, None), (None, object()), ('boom', push(filled_lots='x'))])
def test_unreadable_callback_still_requests_reconciliation(working, args):
    broker, _, _, status = working
    broker._on_fill(*args)
    broker.emit.assert_called_with('fubon_reconcile_required', {'reason': 'broker_fill'})
    assert status() == ('Submitted', 0)


def test_callback_never_waits_for_the_broker_lock(working):
    import threading
    broker, _, _, _ = working
    with broker.lock:
        thread = threading.Thread(target=broker._on_fill, args=(None, push()))
        thread.start()
        thread.join(timeout=2)
        assert not thread.is_alive()


def test_quantity_under_the_documented_field_name(working):
    """The official docs call the pushed lot count filled_lot; the SDK sample says filled_lots."""
    broker, _, _, status = working
    event = push()
    event.filled_lot = event.filled_lots
    del event.filled_lots
    broker._on_fill(None, event)
    assert status() == ('Filled', 2)


def test_fill_pushed_before_the_placement_response_is_in_that_response(working):
    import sys
    from types import ModuleType
    from unittest.mock import MagicMock, patch
    broker, row, account, _ = working
    broker.trades.clear()
    def place_order(*_):
        broker._on_fill(None, push())
        return ok(row)
    broker.sdk.futopt.place_order = place_order
    contract = {**broker.catalog['TMFL6'], 'multiplier': 10}
    broker.connected_sockets.add('futopt')
    broker.market_contract = Mock(return_value=contract)
    broker.session_for = Mock(return_value='regular')
    broker.refresh_market_sessions = Mock()
    broker.session_error = None
    with patch.dict(sys.modules, {'fubon_neo.sdk': MagicMock(), 'fubon_neo.constant': MagicMock()}):
        trade = broker.place(contract, dict(action='Buy', price=25000, quantity=2, price_type='LMT', order_type='ROD', octype='Auto'), account)
    assert (trade['status']['status'], trade['status']['deal_quantity']) == ('Filled', 2)


def test_old_unmatched_fills_make_room_for_new_ones(working):
    broker, _, _, status = working
    for i in range(1024):
        broker._record_fill(push(str(i + 10), 1, order_no=f'X{i}'))
    broker._on_fill(None, push())
    assert len(broker.pending_fills) == 1024
    assert status() == ('Filled', 2)
