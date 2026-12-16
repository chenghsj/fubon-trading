"""Chart stop-loss / take-profit as a broker condition order. Fake SDK only."""
from dataclasses import replace

from fastapi import HTTPException
from pydantic import ValidationError
import pytest

from test_native_panel_actions import (  # noqa: F401  (fixtures)
    FUTURE, STOCK, action, body, native, prohibit_external_access, write_count,
)


def exit_values(selector=STOCK, market=True, **overrides):
    future = selector['account_type'] == 'F'
    values = dict(
        price_type='Market' if market else 'Limit', price=0 if market else 95,
        side='Sell', order_type='Close' if future else 'New',
        time_in_force='IOC' if future and market else 'ROD',
        triggers=[dict(value=95, comparison='LessThanOrEqual')], take_profit=None,
    )
    return values | overrides


@pytest.mark.parametrize('selector,market,kind,price', [
    (STOCK, True, 'ConditionPriceType.Market', None),
    (STOCK, False, 'ConditionPriceType.Limit', '95.0'),
    (FUTURE, True, 'FutOptConditionPriceType.RangeMarket', None),
    (FUTURE, False, 'FutOptConditionPriceType.Limit', '95.0'),
])
def test_exit_dispatches_one_condition_without_children(native, selector, market, kind, price):
    native.adapter.action(action(native, 'condition_exit', selector, **exit_values(selector, market)))
    future = selector['account_type'] == 'F'
    client = native.futopt if future else native.stock
    assert write_count(native) == 1
    args = client.multi_condition.call_args.args
    triggers, order, child = args[4], args[5], args[6]
    assert len(triggers) == 1 and child is None
    assert triggers[0].comparison == 'Operator.LessThanOrEqual'
    assert order.price_type == kind and order.price == price
    assert order.buy_sell == 'BSAction.Sell'
    assert order.order_type == ('FutOptConditionOrderType.Close' if future else 'ConditionOrderType.Stock')


@pytest.mark.parametrize('selector,overrides', [
    (STOCK, dict(side='Buy')),
    (STOCK, dict(time_in_force='IOC')),
    (STOCK, dict(session='afterhours')),
    (FUTURE, dict(order_type='New')),
    (FUTURE, dict(time_in_force='ROD')),
    (STOCK, dict(price=95)),
    (STOCK, dict(price_type='Limit')),
    (STOCK, dict(triggers=[dict(value=95), dict(value=96)])),
    (STOCK, dict(triggers=[dict(value=95, trigger='TotalQuantity')])),
    (STOCK, dict(triggers=[dict(value=95, comparison='LessThan')])),
    (STOCK, dict(stop_loss=90)),
])
def test_exit_rejects_anything_that_is_not_a_plain_exit(selector, overrides):
    with pytest.raises(ValidationError):
        body('condition_exit', selector, **exit_values(selector, **overrides))


@pytest.mark.parametrize('operation', ['condition_create', 'condition_tpsl', 'trail_create'])
def test_market_price_stays_unavailable_to_other_operations(operation):
    with pytest.raises(ValidationError, match='僅支援限價'):
        body(operation, price_type='Market')


@pytest.mark.parametrize('mode', ['paper', 'demo'])
def test_exit_is_not_sent_in_local_modes(native, mode):
    native.broker.config = replace(native.broker.config, mode=mode)
    with pytest.raises(HTTPException):
        native.adapter.action(action(native, 'condition_exit', **exit_values()))
    assert write_count(native) == 0


def test_exit_keeps_the_local_quantity_limit(native):
    with pytest.raises(ValueError, match='上限'):
        native.adapter.action(action(native, 'condition_exit', **exit_values(quantity=3000)))
    assert write_count(native) == 0


@pytest.mark.parametrize('group,params', [
    ('ConditionOrder', dict(market='ConditionMarketType.Common', price='ConditionPriceType.Market',
        order='ConditionOrderType.Stock', tif='ROD', size=dict(quantity=1000))),
    ('FutOptConditionOrder', dict(market='FutOptConditionMarketType.Future', price='FutOptConditionPriceType.RangeMarket',
        order='FutOptConditionOrderType.Close', tif='IOC', size=dict(lot=1))),
])
def test_installed_sdk_accepts_priceless_order_dto(group, params):
    constant = pytest.importorskip('fubon_neo.constant')
    sdk = pytest.importorskip('fubon_neo.sdk')

    def const(path):
        enum, name = path.split('.')
        return getattr(getattr(constant, enum), name)

    assert getattr(sdk, group)(
        buy_sell=constant.BSAction.Sell, symbol='QA', market_type=const(params['market']),
        price_type=const(params['price']), time_in_force=getattr(constant.TimeInForce, params['tif']),
        order_type=const(params['order']), price=None, **params['size'],
    ) is not None
