"""Native account-panel QA using documented fixtures, with no SDK imports or I/O."""
from copy import deepcopy
from datetime import date, datetime, timedelta
from enum import Enum
from types import SimpleNamespace as NS
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError

from fubon_bridge.app import create_app
from fubon_bridge.broker import Broker
from fubon_bridge.config import Config
from fubon_bridge.native_panels import FILLS_BISECT_THRESHOLD
from fubon_bridge.mapping import TAIPEI
from fubon_bridge.native_models import NativeQuery
from fubon_bridge.native_panels import NativePanels, native_json, result_view
from fubon_bridge.passkeys import PasskeyStore


TODAY = date(2026, 11, 17)
AT = datetime(2026, 11, 17, 14, 0, tzinfo=TAIPEI)
STOCK = dict(account_type='S', broker_id='QA-S', account_id='READ-S')
FUTURE = dict(account_type='F', broker_id='QA-F', account_id='READ-F')
SECOND = dict(account_type='S', broker_id='QA-S', account_id='OTHER-S')
LOCAL = dict(account_type='S', broker_id='LOCAL', account_id='PAPER-S')
ACCOUNT_OPS = ('credit_margin', 'credit_daytrade', 'settlements', 'realized',
               'close_records', 'maintenance', 'conditions', 'condition_history',
               'trails', 'trail_history', 'condition_by_id', 'order_history',
               'batch_lists', 'batch_detail', 'today_orders', 'filled_history',
               'broker_positions', 'broker_equity')


def ok(payload):
    return NS(is_success=True, data=deepcopy(payload), message=None)


def condition_row():
    child = dict(guid='child-guid', condition_content='原生子條件',
                 condition_price='市價(IOC)', condition_volume='5張',
                 condition_filled_volume='0張', status='條件比對中(W)',
                 error_message=None)
    return NS(guid='parent-guid', parent_guid=None, condition_type='多條件',
              condition_content='成交價大於等於580元 全部成交為止',
              condition_price='580元(ROD)', condition_volume='5張',
              condition_filled_volume='0張', status='未生效(W)',
              detail_records_count='1', detail_records=[child],
              TPSLCount='1', TPSLRecord=[dict(child, guid='tpsl-guid')],
              error_message=None)


@pytest.fixture
def native(monkeypatch):
    import fubon_bridge.native_panels as module
    monkeypatch.setattr(module, 'now', lambda: AT)
    broker = Broker(Config(mode='paper'), sdk_factory=Mock(side_effect=AssertionError('SDK initialization forbidden')))
    raw_s, raw_f, raw_other = NS(marker='raw-s'), NS(marker='raw-f'), NS(marker='raw-other')
    broker.accounts_raw = {
        ('S', 'QA-S', 'READ-S'): raw_s,
        ('F', 'QA-F', 'READ-F'): raw_f,
        ('S', 'QA-S', 'OTHER-S'): raw_other,
    }
    rows = [condition_row()]
    batch = NS(function_type=0, date='2026/11/17', branch_no='QA-S',
               account='READ-S', batch_seq_no='batch-owned-by-read-s')
    stock = NS(
        margin_quota=Mock(return_value=ok(NS(stock_no='2330', date='2026/11/17',
            shortsell_orig_quota=0, shortsell_tradable_quota=0,
            margin_orig_quota=None, margin_tradable_quota=None,
            margin_ratio=60, short_ratio=None))),
        daytrade_and_stock_info=Mock(return_value=ok(NS(stock_no='2330', date='2026/11/17',
            daytrade_orig_quota=0, daytrade_tradable_quota=0, precollect_single=None,
            precollect_accumulate=None, status=15, disposition_status='{"MARK-W":1}'))),
        get_condition_order=Mock(return_value=ok(rows)),
        get_condition_history=Mock(return_value=ok(rows)),
        get_condition_order_by_id=Mock(return_value=ok(rows)),
        get_trail_order=Mock(return_value=ok(rows)),
        get_trail_history=Mock(return_value=ok(rows)),
        order_history=Mock(return_value=ok([NS(order_no='stock-order', price=100,
            quantity=1000, filled_qty=0, status=10,
            details=[NS(function_type=15, modified_time='13:00:00.001', before_qty=1000, after_qty=1000)])])),
        get_order_results=Mock(return_value=ok([NS(order_no='today-stk', stock_no='2330', status=10)])),
        filled_history=Mock(return_value=ok([NS(filled_no='stk-fill-1', stock_no='2330', filled_qty=1000, filled_price=1000)])),
        batch_order_lists=Mock(return_value=NS(is_success=True, data=[batch], message=None)),
        batch_order_detail=Mock(return_value=ok([NS(order_no='batch-order', status=90, error_message='原生逐筆拒絕')]))
    )
    futopt = NS(**{method: Mock(return_value=ok(rows)) for method in (
        'get_condition_order', 'get_condition_history', 'get_condition_order_by_id',
        'get_trail_order', 'get_trail_history')},
        get_order_results=Mock(return_value=ok([NS(order_no='today-fut', symbol='TMF', status=50)])),
        filled_history=Mock(return_value=ok([NS(filled_no='fut-fill-1', symbol='TMF', filled_lots=1, filled_price=23000)])),
        order_history=Mock(return_value=ok([NS(order_no='spread-order', symbol='TXO',
            symbol_leg2='TXO', expiry_date_leg2='202611', strike_price_leg2=25000,
            call_put_leg2='Put', buy_sell_leg2='Buy', details=[])])))
    accounting = NS(
        query_settlement=Mock(return_value=ok(NS(account=NS(branch_no='QA-S', account='READ-S'), details=[
            NS(date='2026/11/17', settlement_date='2026/11/19', buy_settlement=-200,
               sell_settlement=100, total_settlement_amount=-100, currency='TWD'),
            NS(date='2026/11/18', settlement_date=None, buy_settlement=None,
               sell_settlement=None, total_settlement_amount=None, currency=None)]))),
        realized_gains_and_loses=Mock(return_value=ok([
            NS(date='2026/11/16', stock_no='OLD', filled_qty=1000, filled_price=100,
               realized_profit=0, realized_loss=20),
            NS(date='20261117', stock_no='2330', filled_qty=500, filled_price=100,
               realized_profit=30, realized_loss=0)])),
        unrealized_gains_and_loses=Mock(return_value=ok([NS(stock_no='2330', today_qty=1000, cost_price=950)])),
        bank_remain=Mock(return_value=ok(NS(balance=500000))),
        maintenance=Mock(return_value=ok(NS(date='2026/11/17',
            maintenance_summary=NS(margin_value=1000, shortsell_value=0,
                shortsell_margin=0, collateral=None, margin_loan_amt=500, maintenance_ratio=200.0),
            maintenance_detail=[NS(stock_no='2330', quantity=1000, price=100,
                cost_price=95, maintenance_ratio=200.0, margin_interest=None)])))
    )
    fut_accounting = NS(
        close_position_record=Mock(return_value=ok([
            NS(date='2026/11/17', position_kind=1, symbol='FITX', expiry_date='202611',
               strike_price=None, call_put=None, buy_sell='Buy', price=25000,
               orig_lots=2, transaction_fee=40, tax=20)])),
        query_single_position=Mock(return_value=ok([NS(symbol='TMF', expiry_date='202611', orig_lots=1, price=23000)])),
        query_margin_equity=Mock(return_value=ok([NS(currency='NTD', today_equity=100000, available_margin=80000)])),
    )
    broker.sdk = NS(stock=stock, futopt=futopt, accounting=accounting,
                    futopt_accounting=fut_accounting)
    adapter = NativePanels(broker)
    adapter.dto_loader = lambda kind, group, name: f'{group}.{name}'
    return NS(adapter=adapter, broker=broker, stock=stock, futopt=futopt,
              accounting=accounting, fut_accounting=fut_accounting,
              raw_s=raw_s, raw_f=raw_f, raw_other=raw_other, batch=batch)


def query(operation, account=STOCK, **values):
    return NativeQuery(operation=operation, account=account, **values)


def read_calls(native):
    return sum(method.call_count for group in (native.stock, native.futopt,
        native.accounting, native.fut_accounting) for method in vars(group).values())


def test_native_read_accounts_are_explicit_and_do_not_replace_paper_trading_accounts(native):
    before = native.broker.account_rows()
    rows = native.adapter.accounts()
    assert {(r['account_type'], r['broker_id'], r['account_id']) for r in rows} == set(native.broker.accounts_raw)
    assert all(r['environment'] == 'production-readonly' for r in rows)
    assert all(r['source'] == 'fubon' for r in rows)
    assert native.broker.account_rows() == before
    assert all(row['broker_id'] == 'LOCAL' for row in before)
    assert read_calls(native) == 0
    native.broker.sdk_factory.assert_not_called()


@pytest.mark.parametrize('operation', ACCOUNT_OPS)
@pytest.mark.parametrize('selector', [None, LOCAL,
    dict(account_type='S', broker_id='FOREIGN', account_id='READ-S'),
    dict(account_type='S', broker_id='QA-S', account_id='MISSING')])
def test_native_account_queries_reject_missing_local_and_unreturned_selectors_before_dispatch(native, operation, selector):
    with pytest.raises(ValueError, match='帳戶'):
        native.adapter.query(query(operation, selector, symbol='2330'))
    assert read_calls(native) == 0


@pytest.mark.parametrize('operation', ['credit_margin', 'credit_daytrade', 'settlements', 'realized', 'maintenance', 'batch_lists', 'batch_detail'])
def test_stock_native_queries_reject_future_accounts(native, operation):
    with pytest.raises(ValueError, match='查詢市場'):
        native.adapter.query(query(operation, FUTURE, symbol='2330'))
    assert read_calls(native) == 0


def test_close_records_reject_stock_account(native):
    with pytest.raises(ValueError, match='查詢市場'):
        native.adapter.query(query('close_records', STOCK, start=TODAY, end=TODAY))
    assert read_calls(native) == 0


def test_credit_null_unlimited_suspended_and_zero_are_preserved(native):
    view = native.adapter.query(query('credit_margin', symbol='2330'))
    native.stock.margin_quota.assert_called_once_with(native.raw_s, '2330')
    row = view['rows'][0]
    assert row['margin_tradable_quota'] is None and row['shortsell_tradable_quota'] == 0
    assert row['short_ratio'] is None and row['margin_ratio'] == 60
    assert 'null' in view['note'] and view['source'] == 'fubon'
    assert {'margin_tradable_quota', 'shortsell_tradable_quota'} <= {c['key'] for c in view['columns']}


def test_daytrade_bitmask_and_json_string_are_not_fabricated_into_boolean_or_dates(native):
    row = native.adapter.query(query('credit_daytrade', symbol='2330'))['rows'][0]
    assert row['status'] == 15 and isinstance(row['status'], int)
    assert row['disposition_status'] == '{"MARK-W":1}'
    assert row['precollect_single'] is None and row['precollect_accumulate'] is None
    native.stock.daytrade_and_stock_info.assert_called_once_with(native.raw_s, '2330')


@pytest.mark.parametrize('operation', ['credit_margin', 'credit_daytrade'])
def test_credit_queries_require_symbol_before_native_call(native, operation):
    with pytest.raises(ValueError, match='商品代號'):
        native.adapter.query(query(operation))
    assert read_calls(native) == 0


@pytest.mark.parametrize('settlement_range', ['0d', '3d'])
def test_settlement_object_details_keep_lookup_and_actual_settlement_dates_distinct(native, settlement_range):
    view = native.adapter.query(query('settlements', settlement_range=settlement_range))
    native.accounting.query_settlement.assert_called_once_with(native.raw_s, settlement_range)
    assert len(view['rows']) == 2
    assert view['rows'][0]['date'] == '2026/11/17'
    assert view['rows'][0]['settlement_date'] == '2026/11/19'
    assert view['rows'][1]['total_settlement_amount'] is None
    assert view['rows'][1]['settlement_date'] is None
    assert not any(c['key'].startswith('account.') for c in view['columns'])


def test_maintenance_summary_object_and_detail_list_remain_separate(native):
    view = native.adapter.query(query('maintenance'))
    native.accounting.maintenance.assert_called_once_with(native.raw_s)
    assert view['summary']['maintenance_ratio'] == 200.0
    assert view['summary']['collateral'] is None
    assert view['rows'][0]['margin_interest'] is None
    assert view['metadata']['date'] == '2026/11/17'
    assert view['rows'][0]['stock_no'] == '2330'


def test_realized_dates_filter_only_returned_rows_without_pretending_provider_date_arguments(native):
    view = native.adapter.query(query('realized', start=TODAY, end=TODAY))
    native.accounting.realized_gains_and_loses.assert_called_once_with(native.raw_s)
    assert len(view['rows']) == 1 and view['rows'][0]['stock_no'] == '2330'
    assert view['rows'][0]['filled_qty'] == 500
    assert view['rows'][0]['realized_profit'] == 30
    assert '未保證' in view['note']


def test_realized_without_filter_preserves_all_provider_records(native):
    assert len(native.adapter.query(query('realized'))['rows']) == 2


def test_close_records_preserve_original_lots_and_do_not_invent_pnl(native):
    view = native.adapter.query(query('close_records', FUTURE, start=TODAY, end=TODAY))
    native.fut_accounting.close_position_record.assert_called_once_with(native.raw_f, '20261117', '20261117')
    row = view['rows'][0]
    assert row['orig_lots'] == 2 and row['strike_price'] is None
    assert 'pnl' not in row and 'entry_price' not in row
    assert '未提供逐筆損益' in view['note']


@pytest.mark.parametrize('operation,method,history', [
    ('conditions', 'get_condition_order', False),
    ('condition_history', 'get_condition_history', True),
    ('condition_by_id', 'get_condition_order_by_id', False),
    ('trails', 'get_trail_order', False),
    ('trail_history', 'get_trail_history', True),
])
@pytest.mark.parametrize('selector,session', [(STOCK, 'regular'), (FUTURE, 'regular'), (FUTURE, 'afterhours')])
def test_condition_reads_use_selected_raw_account_native_signatures_and_preserve_children(native, operation, method, history, selector, session):
    args = dict(session=session, guid='parent-guid')
    if history:
        args.update(start=TODAY-timedelta(days=1), end=TODAY)
    view = native.adapter.query(query(operation, selector, **args))
    client, raw = (native.stock, native.raw_s) if selector['account_type'] == 'S' else (native.futopt, native.raw_f)
    positional = (raw, '20261116', '20261117') if history else (raw, 'parent-guid') if operation == 'condition_by_id' else (raw,)
    kwargs = {} if selector['account_type'] == 'S' else dict(market_type='FutOptConditionMarketType.'+('FutureNight' if session == 'afterhours' else 'Future'))
    getattr(client, method).assert_called_once_with(*positional, **kwargs)
    assert len(view['rows']) == 1  # By-ID also returns a native list.
    row = view['rows'][0]
    assert row['condition_price'] == '580元(ROD)' and row['condition_volume'] == '5張'
    assert row['status'] == '未生效(W)' and row['parent_guid'] is None
    assert row['TPSLCount'] == '1' and row['TPSLRecord'][0]['guid'] == 'tpsl-guid'
    assert row['detail_records'][0]['condition_price'] == '市價(IOC)'
    assert set(view['detail_keys']) == {'detail_records', 'TPSLRecord'}
    assert not {'detail_records', 'TPSLRecord'} & {c['key'] for c in view['columns']}


@pytest.mark.parametrize('operation', ['close_records', 'condition_history', 'trail_history', 'order_history'])
def test_required_read_dates_are_rejected_before_native_method(native, operation):
    with pytest.raises(ValueError, match='日期'):
        native.adapter.query(query(operation, FUTURE))
    assert read_calls(native) == 0


def test_by_id_requires_guid(native):
    with pytest.raises(ValueError, match='條件單號'):
        native.adapter.query(query('condition_by_id'))
    assert read_calls(native) == 0


@pytest.mark.parametrize('selector', [STOCK, FUTURE])
def test_order_history_preserves_native_detail_and_second_leg(native, selector):
    view = native.adapter.query(query('order_history', selector, start=TODAY, end=TODAY))
    source, raw = (native.stock, native.raw_s) if selector['account_type'] == 'S' else (native.futopt, native.raw_f)
    source.order_history.assert_called_once_with(raw, '20261117', '20261117')
    if selector['account_type'] == 'S':
        assert view['rows'][0]['details'][0]['modified_time'] == '13:00:00.001'
    else:
        assert view['rows'][0]['symbol_leg2'] == 'TXO'
        assert view['rows'][0]['strike_price_leg2'] == 25000


@pytest.mark.parametrize('selector,start,end', [
    (STOCK, TODAY-timedelta(days=30), TODAY),
    (FUTURE, TODAY-timedelta(days=2), TODAY),
    (FUTURE, TODAY, TODAY+timedelta(days=1)),
])
def test_history_rejects_outside_official_ranges_before_dispatch(native, selector, start, end):
    with pytest.raises(ValueError, match='歷史'):
        native.adapter.query(query('order_history', selector, start=start, end=end))
    assert read_calls(native) == 0


def test_batch_detail_accepts_only_object_returned_for_selected_account(native):
    view = native.adapter.query(query('batch_detail', batch_id='batch-owned-by-read-s'))
    native.stock.batch_order_lists.assert_called_once_with(native.raw_s)
    native.stock.batch_order_detail.assert_called_once_with(native.raw_s, native.batch)
    assert view['rows'][0]['status'] == 90
    assert view['rows'][0]['error_message'] == '原生逐筆拒絕'
    assert '不等於最新委託狀態' in view['note']


@pytest.mark.parametrize('batch_id', ['', 'batch-owned-by-other-account'])
def test_batch_detail_rejects_unreturned_batch_id(native, batch_id):
    with pytest.raises(ValueError, match='此帳戶'):
        native.adapter.query(query('batch_detail', batch_id=batch_id))
    native.stock.batch_order_detail.assert_not_called()


def test_duplicate_batch_identifiers_are_not_ambiguously_selected(native):
    native.stock.batch_order_lists.return_value = ok([native.batch, native.batch])
    with pytest.raises(ValueError, match='此帳戶'):
        native.adapter.query(query('batch_detail', batch_id='batch-owned-by-read-s'))
    native.stock.batch_order_detail.assert_not_called()


def test_another_returned_account_is_passed_as_its_own_raw_identity(native):
    native.adapter.query(query('maintenance', SECOND))
    native.accounting.maintenance.assert_called_once_with(native.raw_other)


@pytest.mark.parametrize('values', [
    dict(start='2026-11-17'), dict(end='2026-11-17'),
    dict(start='2026-11-18', end='2026-11-17'),
    dict(start='2020-01-01', end='2026-11-17'),
    dict(start='not-date', end='2026-11-17'),
    dict(settlement_range='30d'), dict(symbol='../2330'),
    dict(guid='../../foreign'), dict(operation='__getattribute__'),
    dict(sdk_method='place_order'),
])
def test_read_dto_rejects_invalid_dates_ranges_and_method_injection(values):
    with pytest.raises(ValidationError):
        NativeQuery.model_validate(dict(operation='maintenance', account=STOCK) | values)


def test_empty_valid_native_lists_remain_empty_not_zero_rows(native):
    native.stock.get_condition_order.return_value = ok([])
    view = native.adapter.query(query('conditions'))
    assert view['rows'] == [] and view['columns'] == [] and view['summary'] == {}


def test_native_failures_are_not_converted_to_empty_success(native):
    native.accounting.maintenance.return_value = NS(is_success=False, data=None, message='synthetic permission denial')
    with pytest.raises(ValueError, match='synthetic permission denial'):
        native.adapter.query(query('maintenance'))


def test_serializer_preserves_null_non_numeric_status_and_native_enum_without_secrets():
    class Action(Enum):
        Sell = 2
    payload = NS(data=[NS(price=None, status='未生效(W)', side=Action.Sell,
                         detail_records=[dict(condition_volume='5張', token='synthetic-private')])],
                 api_key='synthetic-private', date=TODAY)
    view = result_view(payload, 'conditions')
    assert view['rows'][0]['price'] is None and view['rows'][0]['side'] == 'Sell'
    assert view['rows'][0]['status'] == '未生效(W)'
    assert view['metadata']['date'] == '2026-11-17'
    assert view['rows'][0]['detail_records'] == [dict(condition_volume='5張')]
    assert 'synthetic-private' not in str(view)


@pytest.mark.parametrize('bad', [float('nan'), float('inf'), float('-inf')])
def test_non_finite_native_data_is_rejected_instead_of_becoming_json_numbers(bad):
    with pytest.raises(ValueError, match='無效數值'):
        native_json(NS(price=bad))


@pytest.fixture
def http(native, tmp_path):
    # The app itself remains demo; only this route's account adapter receives
    # the fake connected Paper broker. No login, SDK import or network seam.
    app = create_app(Config(mode='demo'), passkey_store=PasskeyStore(tmp_path/'native-qa-passkeys.sqlite3'))
    app.state.native_panels.broker = native.broker
    app.state.native_panels.dto_loader = native.adapter.dto_loader
    with TestClient(app, raise_server_exceptions=False) as client:
        yield client


def authorize(client):
    client.headers['Authorization'] = 'Bearer '+client.app.state.session.issue()


def test_http_native_account_list_and_queries_require_session(http, native):
    assert http.get('/api/v1/native/accounts').status_code == 401
    assert http.post('/api/v1/native/query', json=dict(operation='maintenance', account=STOCK)).status_code == 401
    assert read_calls(native) == 0
    authorize(http)
    response = http.get('/api/v1/native/accounts')
    assert response.status_code == 200
    assert {r['account_id'] for r in response.json()} == {'READ-S', 'READ-F', 'OTHER-S'}
    assert 'marker' not in response.text


@pytest.mark.parametrize('operation', ACCOUNT_OPS)
def test_http_all_account_read_operations_preserve_the_documented_envelope(http, native, operation):
    authorize(http)
    selector = FUTURE if operation == 'close_records' else STOCK
    body = dict(operation=operation, account=selector, symbol='2330',
                start=TODAY.isoformat(), end=TODAY.isoformat(), guid='parent-guid',
                batch_id='batch-owned-by-read-s')
    response = http.post('/api/v1/native/query', json=body)
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload['operation'] == operation and payload['source'] == 'fubon'
    assert isinstance(payload['rows'], list) and isinstance(payload['columns'], list)
    assert isinstance(payload['metadata'], dict) and isinstance(payload['note'], str)
    assert 'fetched_at' in payload and 'detail_keys' in payload and 'summary' in payload
    assert read_calls(native) >= 1
    native.broker.sdk_factory.assert_not_called()


@pytest.mark.parametrize('override,status', [
    (dict(account=None), 400), (dict(account=LOCAL), 400),
    (dict(account=dict(account_type='F', broker_id='QA-F', account_id='READ-F')), 400),
    (dict(start='2026-11-18', end='2026-11-17'), 422),
    (dict(operation='sdk.stock.place_order'), 422),
    (dict(account=dict(STOCK, raw_account='client-controlled')), 422),
    (dict(sdk_method='place_order'), 422),
])
def test_http_invalid_selectors_dates_and_method_injection_never_reach_native(http, native, override, status):
    authorize(http)
    body = dict(operation='maintenance', account=STOCK) | override
    response = http.post('/api/v1/native/query', json=body)
    assert response.status_code == status, response.text
    assert read_calls(native) == 0


def test_http_native_query_keeps_origin_and_content_type_guards(http, native):
    authorize(http)
    body = dict(operation='maintenance', account=STOCK)
    assert http.post('/api/v1/native/query', json=body, headers={'Origin':'https://foreign.example'}).status_code == 403
    assert http.post('/api/v1/native/query', content='operation=maintenance').status_code == 415
    assert read_calls(native) == 0


def test_http_native_sdk_failure_is_rejected_without_exposing_its_message(http, native):
    authorize(http)
    native.accounting.maintenance.side_effect = RuntimeError('synthetic-keychain-path-and-identity')
    response = http.post('/api/v1/native/query', json=dict(operation='maintenance', account=STOCK))
    assert response.status_code == 502
    assert 'synthetic-keychain-path-and-identity' not in response.text


@pytest.mark.parametrize('selector', [STOCK, FUTURE])
def test_readonly_paper_trade_review_native_ops_dispatch_for_both_markets(native, selector):
    raw = native.raw_s if selector['account_type'] == 'S' else native.raw_f
    orders_view = native.adapter.query(query('today_orders', selector))
    assert orders_view['rows'][0]['order_no'] == ('today-stk' if selector['account_type'] == 'S' else 'today-fut')
    (native.stock if selector['account_type'] == 'S' else native.futopt).get_order_results.assert_called_once_with(raw)

    fills_view = native.adapter.query(query('filled_history', selector, start=TODAY, end=TODAY, session='afterhours'))
    assert fills_view['rows'][0]['filled_no'] == ('stk-fill-1' if selector['account_type'] == 'S' else 'fut-fill-1')
    if selector['account_type'] == 'S':
        native.stock.filled_history.assert_called_once_with(raw, '20261117', '20261117')
    else:
        assert [call.args for call in native.futopt.filled_history.call_args_list] == [
            (raw, 'FutOptMarketType.FutureNight', '20261117', '20261117'),
            (raw, 'FutOptMarketType.OptionNight', '20261117', '20261117'),
        ]

    pos_view = native.adapter.query(query('broker_positions', selector))
    assert pos_view['rows']
    if selector['account_type'] == 'S':
        native.accounting.unrealized_gains_and_loses.assert_called_once_with(raw)
    else:
        native.fut_accounting.query_single_position.assert_called_once_with(raw)

    eq_view = native.adapter.query(query('broker_equity', selector))
    assert eq_view['rows']
    if selector['account_type'] == 'S':
        native.accounting.bank_remain.assert_called_once_with(raw)
    else:
        native.fut_accounting.query_margin_equity.assert_called_once_with(raw)


def _by_market(day, night):
    def filled(_account, market, _start, _end):
        outcome = night if market.endswith('Night') else day
        if isinstance(outcome, Exception):
            raise outcome
        return ok(outcome)
    return filled


def test_futopt_fills_without_a_session_return_day_and_night_together(native):
    native.futopt.filled_history.side_effect = _by_market(
        [NS(filled_no='d1', symbol='TMF', filled_lots=1, filled_price=23000)],
        [NS(filled_no='n1', symbol='TMF', filled_lots=2, filled_price=23100)])
    view = native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY))
    assert [(row['market_session'], row['filled_no']) for row in view['rows']] == [('日盤', 'd1'), ('夜盤', 'n1')]
    assert {c['key']: c['label'] for c in view['columns']}['market_session'] == '盤別'


@pytest.mark.parametrize('broken,kept', [('day', '夜盤'), ('night', '日盤')])
def test_futopt_fills_keep_one_session_and_warn_when_the_other_fails(native, broken, kept):
    rows = [NS(filled_no='x', symbol='TMF', filled_lots=1, filled_price=23000)]
    error = ValueError('upstream')
    native.futopt.filled_history.side_effect = _by_market(error if broken == 'day' else rows, error if broken == 'night' else rows)
    view = native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY))
    assert [row['market_session'] for row in view['rows']] == [kept]
    assert ('日盤' if broken == 'day' else '夜盤') + '查詢失敗' in view['note']


@pytest.mark.parametrize('empty', ['day', 'night', 'both'])
def test_futopt_fills_treat_a_no_data_answer_as_an_empty_session(native, empty):
    def filled(_account, market, _start, _end):
        is_night = market.endswith('Night')
        if empty == 'both' or is_night == (empty == 'night'):
            return NS(is_success=False, data=None, message='查無資料')
        return ok([NS(filled_no='x', symbol='TMF', filled_lots=1, filled_price=23000)])
    native.futopt.filled_history.side_effect = filled
    view = native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY))
    assert len(view['rows']) == (0 if empty == 'both' else 1)
    assert '查詢失敗' not in view['note']


def test_futopt_fills_fail_when_both_sessions_fail(native):
    native.futopt.filled_history.side_effect = ValueError('upstream')
    with pytest.raises(Exception):
        native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY))


def test_filled_history_rejects_missing_dates_and_30_day_stock_limit(native):
    with pytest.raises(ValueError, match='日期'):
        native.adapter.query(query('filled_history', STOCK))
    with pytest.raises(ValueError, match='30日'):
        native.adapter.query(query('filled_history', STOCK, start=TODAY-timedelta(days=30), end=TODAY))
    assert read_calls(native) == 0


def test_futopt_matched_pnl_rejects_stock_and_long_ranges(native):
    native.adapter._pacing_seconds = 0
    with pytest.raises(ValueError, match='帳戶'):
        native.adapter.query(query('futopt_matched_pnl', STOCK, start=TODAY, end=TODAY))
    with pytest.raises(ValidationError, match='一年'):
        query('futopt_matched_pnl', FUTURE, start=TODAY-timedelta(days=367), end=TODAY)
    assert read_calls(native) == 0


def test_futopt_matched_pnl_resolves_fiqef_multiplier_and_empty_night_via_http(http, native):
    native.adapter._pacing_seconds = 0
    future_products = {'QEF': {'symbol': 'QEF', 'contractSize': 100}}
    native.broker.future_product_catalog = future_products
    native.broker._future_products = lambda: future_products
    write_guard = Mock(side_effect=AssertionError('Broker writes forbidden in read-only futopt_matched_pnl'))
    native.broker.place = write_guard
    native.broker.mutate = write_guard

    def fake_filled(_raw, mkt, _s, _e):
        if 'Night' in str(mkt):
            return NS(is_success=False, data=None, message='查無資料')
        return ok([
            NS(date='2026/11/16', symbol='FIQEF', expiry_date='202611', buy_sell='Buy',
               filled_no='f1', order_no='o1', filled_lots=2, filled_price=350.0,
               order_type='New', filled_time='09:10:00'),
            NS(date='2026/11/17', symbol='FIQEF', expiry_date='202611', buy_sell='Sell',
               filled_no='f2', order_no='o2', filled_lot=2, filled_price=353.0,
               order_type='Close', filled_time='10:20:00'),
        ])

    native.futopt.filled_history.side_effect = fake_filled
    native.fut_accounting.close_position_record.return_value = ok([
        NS(date='2026/11/17', position_kind=1, symbol='FIQEF', expiry_date='202611',
           buy_sell='Sell', price=353.0, orig_lots=2, transaction_fee=40, tax=6),
    ])

    authorize(http)
    response = http.post('/api/v1/native/query', json=dict(
        operation='futopt_matched_pnl',
        account=FUTURE,
        start='2026-11-16',
        end='2026-11-17',
    ))
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload['operation'] == 'futopt_matched_pnl'
    # (353 - 350) * 2 * 100 = 600
    assert payload['summary']['matched_gross_pnl'] == 600.0
    assert payload['summary']['total_fee'] == 40.0
    assert payload['summary']['total_tax'] == 6.0
    assert payload['summary']['estimated_net_pnl'] == 554.0
    assert payload['summary_labels']['matched_gross_pnl'] == '已配對估算毛利'
    assert payload['rows'][0]['multiplier'] == 100.0
    assert payload['rows'][0]['estimated_gross_pnl'] == 600.0
    write_guard.assert_not_called()


def test_broker_positions_empty_response_returns_empty_rows(native):
    native.fut_accounting.query_single_position.return_value = NS(is_success=False, data=None, message='查無資料')
    view = native.adapter.query(query('broker_positions', FUTURE))
    assert view['rows'] == []


def test_futopt_matched_pnl_preserves_empty_filled_no_and_queries_option_fills(native):
    native.adapter._pacing_seconds = 0
    native.fut_accounting.close_position_record.return_value = ok([
        NS(date='2026/11/17', position_kind=2, call_put='Call', symbol='TXO', expiry_date='202611',
           strike_price=23000, buy_sell='Sell', price=120.0, orig_lots=2, transaction_fee=40, tax=4),
    ])

    def fake_filled(_raw, mkt, _s, _e):
        if mkt == 'FutOptMarketType.Option':
            # Two legitimate distinct option buys without filled_no/order_no collision + two sells
            return ok([
                NS(date='2026/11/17', symbol='TXO', expiry_date='202611', strike_price=23000, call_put='Call',
                   buy_sell='Buy', filled_no='', order_no='', filled_lots=1, filled_price=100.0,
                   order_type='New', filled_time='09:05:00'),
                NS(date='2026/11/17', symbol='TXO', expiry_date='202611', strike_price=23000, call_put='Call',
                   buy_sell='Buy', filled_no='', order_no='', filled_lots=1, filled_price=100.0,
                   order_type='New', filled_time='09:05:00'),
                NS(date='2026/11/17', symbol='TXO', expiry_date='202611', strike_price=23000, call_put='Call',
                   buy_sell='Sell', filled_no='o3', order_no='3', filled_lots=2, filled_price=120.0,
                   order_type='Close', filled_time='10:15:00'),
            ])
        return NS(is_success=False, data=None, message='查無資料')

    native.futopt.filled_history.side_effect = fake_filled
    view = native.adapter.query(query('futopt_matched_pnl', FUTURE, start=TODAY, end=TODAY))
    called_markets = [call.args[1] for call in native.futopt.filled_history.call_args_list]
    assert 'FutOptMarketType.Option' in called_markets
    assert 'FutOptMarketType.OptionNight' in called_markets
    # Both 1-lot fills with empty filled_no preserved and matched against the 2-lot sell -> (120-100)*2*50 = 2000
    assert view['summary']['round_trip_count'] == 2
    assert view['summary']['matched_gross_pnl'] == 2000.0
    assert view['summary']['unmatched_close_lots'] == 0


def test_futopt_backfill_keeps_other_contracts_from_the_same_date(native):
    native.adapter._pacing_seconds = 0
    day = TODAY.strftime('%Y/%m/%d')
    native.fut_accounting.close_position_record.return_value = ok([
        NS(date=day, position_kind=2, call_put='Call', symbol='TXO', expiry_date='202611',
           strike_price=strike, buy_sell='Sell', price=120.0, orig_lots=1, transaction_fee=20, tax=2)
        for strike in (23000, 23500)
    ])

    def fake_filled(_raw, mkt, start, end):
        if mkt != 'FutOptMarketType.Option':
            return ok([])
        strike = 23000 if start != end else 23500
        return ok([
            NS(date=day, symbol='TXO', expiry_date='202611', strike_price=strike, call_put='Call',
               buy_sell=side, filled_no=f'{strike}-{idx}', filled_lots=1, filled_price=price,
               order_type=octype, filled_time=at)
            for idx, (side, price, octype, at) in enumerate((
                ('Buy', 100.0, 'New', '09:05:00'),
                ('Sell', 120.0, 'Close', '10:15:00'),
            ))
        ])

    native.futopt.filled_history.side_effect = fake_filled
    view = native.adapter.query(query(
        'futopt_matched_pnl', FUTURE, start=TODAY.replace(day=TODAY.day - 1), end=TODAY,
    ))
    assert view['summary']['round_trip_count'] == 2
    assert view['metadata']['opt_fills'] == 4


def test_futopt_matched_pnl_includes_active_night_session_and_falls_back(monkeypatch, native):
    import fubon_bridge.native_panels as module
    monkeypatch.setattr(module, 'now', lambda: datetime(2026, 12, 14, 20, 50, tzinfo=TAIPEI))
    native.adapter._pacing_seconds = 0

    def fake_close(_raw, start_ymd, end_ymd):
        assert start_ymd == '20261211'
        assert end_ymd == '20261215'
        return ok([
            NS(date='2026/12/14', position_kind=1, symbol='TMF', expiry_date='202612',
               buy_sell='Sell', price=37045.0, orig_lots=2, transaction_fee=20, tax=5),
            NS(date='2026/12/15', position_kind=1, symbol='TMF', expiry_date='202612',
               buy_sell='Sell', price=37200.0, orig_lots=1, transaction_fee=10, tax=3),
        ])

    def fake_filled(_raw, mkt, start_ymd, end_ymd):
        if end_ymd == '20261210':  # 期初部位回推
            return ok([])
        if mkt == 'FutOptMarketType.Future':
            assert end_ymd == '20261214'
            return ok([
                NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Sell',
                   filled_no='d1', order_no='od1', filled_lots=2, filled_price=37161.0,
                   order_type='New', filled_time='13:03:15.340'),
                NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Buy',
                   filled_no='d2', order_no='od2', filled_lots=2, filled_price=37045.0,
                   order_type='Close', filled_time='13:13:46.920'),
            ])
        if mkt == 'FutOptMarketType.FutureNight':
            assert end_ymd == '20261215'
            return ok([
                NS(date='2026/12/15', symbol='TMF', expiry_date='202612', buy_sell='Buy',
                   filled_no='n1', order_no='on1', filled_lots=1, filled_price=37150.0,
                   order_type='New', filled_time='20:10:00.000'),
                NS(date='2026/12/15', symbol='TMF', expiry_date='202612', buy_sell='Sell',
                   filled_no='n2', order_no='on2', filled_lots=1, filled_price=37200.0,
                   order_type='Close', filled_time='20:30:00.000'),
            ])
        return ok([])

    native.fut_accounting.close_position_record.side_effect = fake_close
    native.futopt.filled_history.side_effect = fake_filled
    view = native.adapter.query(
        query('futopt_matched_pnl', FUTURE, start=date(2026, 12, 11), end=date(2026, 12, 14))
    )
    assert view['summary']['round_trip_count'] == 2
    # Short day trade (37161-37045)*2*10 = 2320 + long night trade (37200-37150)*1*10 = 500
    assert view['summary']['matched_gross_pnl'] == 2820.0
    assert view['summary']['total_fee'] == 30.0
    assert view['summary']['total_tax'] == 8.0
    assert '2026-12-15' in view['note']
    assert '日盤成交 2 筆、夜盤成交 2 筆、平倉紀錄 2 筆' in view['note']
    assert view['rows'][1]['exit_at'] == '2026-12-15 夜盤 20:30:00.000'
    assert view['metadata']['night_fills'] == 2

    # Direct filled_history afterhours also extends to active trading date 2026-12-15
    raw_view = native.adapter.query(
        query('filled_history', FUTURE, start=date(2026, 12, 14), end=date(2026, 12, 14), session='afterhours')
    )
    assert len(raw_view['rows']) == 2
    assert '2026-12-15' in raw_view['note']

    # Graceful fallback when broker rejects future end_date 20261215
    def reject_future_close(_raw, _s, end_ymd):
        if end_ymd == '20261215':
            return NS(is_success=False, data=None, message='日期不可大於今日')
        return ok([
            NS(date='2026/12/14', position_kind=1, symbol='TMF', expiry_date='202612',
               buy_sell='Sell', price=37045.0, orig_lots=2, transaction_fee=20, tax=5),
        ])

    def reject_future_filled(_raw, mkt, _s, end_ymd):
        if end_ymd == '20261215':
            return NS(is_success=False, data=None, message='日期不可大於今日')
        if mkt == 'FutOptMarketType.Future':
            return ok([
                NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Sell',
                   filled_no='d1', order_no='od1', filled_lots=2, filled_price=37161.0,
                   order_type='New', filled_time='13:03:15.340'),
                NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Buy',
                   filled_no='d2', order_no='od2', filled_lots=2, filled_price=37045.0,
                   order_type='Close', filled_time='13:13:46.920'),
            ])
        return ok([])

    native.fut_accounting.close_position_record.side_effect = reject_future_close
    native.futopt.filled_history.side_effect = reject_future_filled
    fallback_view = native.adapter.query(
        query('futopt_matched_pnl', FUTURE, start=date(2026, 12, 14), end=date(2026, 12, 14))
    )
    assert fallback_view['summary']['matched_gross_pnl'] == 2320.0
    assert fallback_view['metadata']['effective_end'] == '2026-12-14'


def test_futopt_matched_pnl_bisects_capped_batches_backfills_gaps_and_skips_spreads(native):
    native.adapter._pacing_seconds = 0
    native.broker.futopt_mock_convert = True
    # 1) Bisection without double-counting (including all-zero and empty filled_no)
    capped_rows = [
        NS(date='2026/11/10', symbol='TMF', expiry_date='202611', buy_sell='Buy',
           filled_no='00000000000', order_no='', filled_lots=1, filled_price=23000.0,
           order_type='New', filled_time=f'09:{i // 60:02d}:{i % 60:02d}')
        for i in range(FILLS_BISECT_THRESHOLD)
    ]
    left_rows = [
        NS(date='2026/11/10', symbol='TMF', expiry_date='202611', buy_sell='Buy',
           filled_no='00000000000', order_no='', filled_lots=1, filled_price=23000.0,
           order_type='New', filled_time='09:00:00'),
        NS(date='2026/11/10', symbol='TMF', expiry_date='202611', buy_sell='Sell',
           filled_no='', order_no='', filled_lots=1, filled_price=23050.0,
           order_type='Close', filled_time='09:05:00'),
    ]
    # Include a date gap on 2026/11/12 present in close_position_record + a spread row on right branch
    right_spread = NS(date='2026/11/13', symbol='TMF', expiry_date='202611', buy_sell='Buy',
                      symbol_leg2='TMF', expiry_date_leg2='202612', filled_no='sp1', order_no='osp1',
                      filled_lots=1, filled_price=10.0, order_type='New', filled_time='10:00:00')
    gap_fill_rows = [
        NS(date='2026/11/12', symbol='TMF', expiry_date='202611', buy_sell='Buy',
           filled_no='g1', order_no='og1', filled_lots=1, filled_price=23100.0,
           order_type='New', filled_time='10:00:00'),
        NS(date='2026/11/12', symbol='TMF', expiry_date='202611', buy_sell='Sell',
           filled_no='g2', order_no='og2', filled_lots=1, filled_price=23120.0,
           order_type='Close', filled_time='10:15:00'),
    ]
    native.fut_accounting.close_position_record.return_value = ok([
        NS(date='2026/11/10', position_kind=1, symbol='TMF', expiry_date='202611',
           buy_sell='Sell', price=23050.0, orig_lots=1, transaction_fee=10, tax=5),
        NS(date='2026/11/12', position_kind=1, symbol='TMF', expiry_date='202611',
           buy_sell='Sell', price=23120.0, orig_lots=1, transaction_fee=10, tax=5),
    ])

    def fake_filled(_raw, mkt, s, e):
        if mkt != 'FutOptMarketType.Future':
            return ok([])
        if (s, e) == ('20261110', '20261113'):
            return ok(capped_rows)
        if (s, e) == ('20261110', '20261111'):
            return ok(left_rows)
        if (s, e) == ('20261112', '20261113'):
            # Deliberately omit 2026/11/12 on wide call to exercise close_dates - fill_dates backfill
            return ok([right_spread])
        if (s, e) == ('20261112', '20261112'):
            return ok(gap_fill_rows)
        return ok([])

    native.futopt.filled_history.side_effect = fake_filled
    view = native.adapter.query(
        query('futopt_matched_pnl', FUTURE, start=date(2026, 11, 10), end=date(2026, 11, 13))
    )
    # Must NOT double-count the 200 capped_rows: only left_rows (50*10=500) + gap_fill_rows (20*10=200)
    assert view['summary']['round_trip_count'] == 2
    assert view['summary']['matched_gross_pnl'] == 700.0
    assert view['metadata']['day_fills'] == 4
    assert view['metadata']['skipped_spread'] == 1
    assert '已略過 1 筆價差成交' in view['note']


def test_futopt_matched_pnl_rolls_post_midnight_night_fills_to_actual_calendar_date(monkeypatch, native):
    import fubon_bridge.native_panels as module
    monkeypatch.setattr(module, 'now', lambda: datetime(2026, 12, 15, 2, 14, tzinfo=TAIPEI))
    native.adapter._pacing_seconds = 0
    native.futopt.convert_symbol = Mock(return_value='TMFL6')
    native.fut_accounting.close_position_record.return_value = ok([])

    night_rows = [
        NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Buy',
           filled_no='n1', order_no='on1', filled_lots=1, filled_price=37155.0,
           order_type='New', filled_time='20:08:57.280'),
        NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Sell',
           filled_no='n2', order_no='on2', filled_lots=1, filled_price=37150.0,
           order_type='Close', filled_time='20:24:45.120'),
        NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Buy',
           filled_no='n3', order_no='on3', filled_lots=2, filled_price=37550.0,
           order_type='New', filled_time='22:56:12.830'),
        NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Sell',
           filled_no='n4', order_no='on4', filled_lots=2, filled_price=37320.0,
           order_type='Close', filled_time='00:26:19.260'),
        NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Sell',
           filled_no='n5', order_no='on5', filled_lots=2, filled_price=37040.0,
           order_type='New', filled_time='00:46:38.070'),
        NS(date='2026/12/14', symbol='TMF', expiry_date='202612', buy_sell='Buy',
           filled_no='n6', order_no='on6', filled_lots=2, filled_price=36660.0,
           order_type='Close', filled_time='01:17:44.950'),
    ]

    def fake_filled(_raw, mkt, _s, _e):
        if mkt == 'FutOptMarketType.FutureNight':
            return ok(night_rows)
        return ok([])

    native.futopt.filled_history.side_effect = fake_filled
    view = native.adapter.query(
        query('futopt_matched_pnl', FUTURE, start=date(2026, 12, 8), end=date(2026, 12, 15))
    )
    rows = view['rows']
    assert len(rows) == 3
    assert rows[0]['date'] == '2026-12-14'
    assert rows[0]['entry_at'] == '2026-12-14 夜盤 20:08:57.280'
    assert rows[0]['exit_at'] == '2026-12-14 夜盤 20:24:45.120'
    assert rows[0]['estimated_gross_pnl'] == -50.0

    assert rows[1]['date'] == '2026-12-15'
    assert rows[1]['entry_at'] == '2026-12-14 夜盤 22:56:12.830'
    assert rows[1]['exit_at'] == '2026-12-15 夜盤 00:26:19.260'
    assert rows[1]['estimated_gross_pnl'] == -4600.0

    assert rows[2]['date'] == '2026-12-15'
    assert rows[2]['entry_at'] == '2026-12-15 夜盤 00:46:38.070'
    assert rows[2]['exit_at'] == '2026-12-15 夜盤 01:17:44.950'
    assert rows[2]['estimated_gross_pnl'] == 7600.0

    # Ranges follow when fills happened: 12/14 keeps only fills before midnight, and the
    # 22:56 entry closed after midnight is left open at the end of the range.
    view_end_14 = native.adapter.query(
        query('futopt_matched_pnl', FUTURE, start=date(2026, 12, 14), end=date(2026, 12, 14))
    )
    assert [r['date'] for r in view_end_14['rows']] == ['2026-12-14']
    assert view_end_14['summary']['unmatched_open_lots'] == 2

    # 12/15 alone lists the post-midnight trades although Fubon stamps them 2026/12/14;
    # the 22:56 entry comes from the look-back, so its close still pairs.
    view_15 = native.adapter.query(
        query('futopt_matched_pnl', FUTURE, start=date(2026, 12, 15), end=date(2026, 12, 15))
    )
    assert [(r['entry_at'], r['exit_at']) for r in view_15['rows']] == [
        ('2026-12-14 夜盤 22:56:12.830', '2026-12-15 夜盤 00:26:19.260'),
        ('2026-12-15 夜盤 00:46:38.070', '2026-12-15 夜盤 01:17:44.950'),
    ]
    assert view_15['summary']['matched_gross_pnl'] == 3000.0


def _tmf_fill(day, side, price, kind, at, no, lots=1):
    return NS(date=day, symbol='TMF', expiry_date='202612', buy_sell=side, filled_no=no, order_no=no,
              filled_lots=lots, filled_price=price, order_type=kind, filled_time=at)


def _tmf_close(day, price, no, *, lots=1, fee=13, tax=7):
    return NS(date=day, position_kind=1, symbol='TMF', expiry_date='202612', buy_sell='Sell',
              order_no=no, price=price, orig_lots=lots, transaction_fee=fee, tax=tax)


def _matched_pnl(native, monkeypatch, *, day=(), night=(), closes=(), start=date(2026, 12, 10), fail_before=None):
    import fubon_bridge.native_panels as module
    monkeypatch.setattr(module, 'now', lambda: datetime(2026, 12, 15, 14, 30, tzinfo=TAIPEI))
    native.adapter._pacing_seconds = 0
    native.fut_accounting.close_position_record.return_value = ok(list(closes))

    def filled(_raw, mkt, s, e):
        if fail_before and e < fail_before:
            return NS(is_success=False, data=None, message='日期超出可查詢範圍')
        rows = day if mkt == 'FutOptMarketType.Future' else night if mkt == 'FutOptMarketType.FutureNight' else ()
        return ok([row for row in rows if s <= row.date.replace('/', '') <= e])

    native.futopt.filled_history.side_effect = filled
    return native.adapter.query(query('futopt_matched_pnl', FUTURE, start=start, end=date(2026, 12, 15)))


_DAY_PAIR = (_tmf_fill('2026/12/14', 'Buy', 100., 'New', '09:00:00', 'a'),
             _tmf_fill('2026/12/14', 'Sell', 110., 'Close', '10:00:00', 'b'))
_NIGHT_PAIR = (_tmf_fill('2026/12/14', 'Buy', 100., 'New', '20:00:00', 'c'),
               _tmf_fill('2026/12/14', 'Sell', 50., 'Close', '21:00:00', 'e'))
_BOTH_CLOSES = (_tmf_close('2026/12/14', 110., 'b'), _tmf_close('2026/12/14', 50., 'e'))


def test_futopt_matched_pnl_complete_data_has_no_warning(monkeypatch, native):
    view = _matched_pnl(native, monkeypatch, day=_DAY_PAIR, night=_NIGHT_PAIR, closes=_BOTH_CLOSES)
    assert view['summary']['estimated_net_pnl'] == -440
    assert not view['metadata'].get('warning')


def test_futopt_matched_pnl_flags_close_records_without_fills(monkeypatch, native):
    # 日盤抓到、夜盤整批沒抓到：同日同契約有成交，仍不能算淨利
    view = _matched_pnl(native, monkeypatch, day=_DAY_PAIR, closes=_BOTH_CLOSES)
    assert view['summary']['matched_gross_pnl'] == 100
    assert view['summary']['estimated_net_pnl'] is None
    assert '1 口平倉紀錄找不到對應成交' in view['metadata']['warning']


def test_futopt_matched_pnl_compares_lots_but_counts_split_close_rows_once(monkeypatch, native):
    fills = (_tmf_fill('2026/12/14', 'Buy', 100., 'New', '09:00:00', 'a', 2),
             _tmf_fill('2026/12/14', 'Sell', 110., 'Close', '10:00:00', 'b', 2))
    split = [_tmf_close('2026/12/14', 110., 'b', lots=2) for _ in range(2)]
    assert not _matched_pnl(native, monkeypatch, day=fills, closes=split)['metadata'].get('warning')
    view = _matched_pnl(native, monkeypatch, day=fills, closes=[_tmf_close('2026/12/14', 110., 'b', lots=3)])
    assert '1 口平倉紀錄找不到對應成交' in view['metadata']['warning']


@pytest.mark.parametrize('missing', ['fee', 'tax'])
def test_futopt_matched_pnl_missing_fee_or_tax_stays_unknown(monkeypatch, native, missing):
    closes = (_BOTH_CLOSES[0], _tmf_close('2026/12/14', 50., 'e', **{missing: None}))
    view = _matched_pnl(native, monkeypatch, day=_DAY_PAIR, night=_NIGHT_PAIR, closes=closes)
    other = 'tax' if missing == 'fee' else 'fee'
    assert view['summary'][f'total_{missing}'] is None
    assert view['summary'][f'total_{other}'] is not None
    assert view['summary']['estimated_net_pnl'] is None
    assert '1 筆平倉紀錄缺手續費或稅' in view['metadata']['warning']


def test_futopt_matched_pnl_pairs_closes_with_positions_opened_before_start(monkeypatch, native):
    # 第一口平倉配當日開倉；當日開倉用完後，第二口才配區間前的留倉。
    day = (_tmf_fill('2026/12/08', 'Buy', 100., 'New', '09:00:00', 'a'),
           _tmf_fill('2026/12/14', 'Buy', 200., 'New', '09:00:00', 'b'),
           _tmf_fill('2026/12/14', 'Sell', 210., 'Close', '10:00:00', 'c'),
           _tmf_fill('2026/12/14', 'Sell', 220., 'Close', '11:00:00', 'd'))
    view = _matched_pnl(native, monkeypatch, day=day,
                        closes=[_tmf_close('2026/12/14', 210., 'c'), _tmf_close('2026/12/14', 220., 'd')])
    assert sorted((row['entry_price'], row['exit_price']) for row in view['rows']) == [(100, 220), (200, 210)]
    assert view['summary']['matched_gross_pnl'] == 1300
    assert view['summary']['unmatched_open_lots'] == 0
    assert view['metadata']['day_fills'] == 3
    assert not view['metadata'].get('warning')


def test_futopt_matched_pnl_excludes_round_trips_closed_before_start(monkeypatch, native):
    day = (_tmf_fill('2026/12/07', 'Buy', 100., 'New', '09:00:00', 'x'),
           _tmf_fill('2026/12/08', 'Sell', 900., 'Close', '10:00:00', 'y'), *_DAY_PAIR)
    view = _matched_pnl(native, monkeypatch, day=day, closes=_BOTH_CLOSES[:1])
    assert view['summary']['round_trip_count'] == 1
    assert view['summary']['matched_gross_pnl'] == 100


def test_futopt_matched_pnl_warns_when_opening_position_predates_lookback(monkeypatch, native):
    day = (_tmf_fill('2026/12/08', 'Sell', 90., 'Close', '10:00:00', 'y'), *_DAY_PAIR)
    view = _matched_pnl(native, monkeypatch, day=day, closes=_BOTH_CLOSES[:1])
    assert view['summary']['unmatched_close_lots'] == 0
    assert '期初部位' in view['metadata']['warning']


def test_futopt_matched_pnl_warns_when_lookback_query_fails(monkeypatch, native):
    view = _matched_pnl(native, monkeypatch, day=_DAY_PAIR, closes=_BOTH_CLOSES[:1], fail_before='20261210')
    assert view['summary']['matched_gross_pnl'] == 100
    assert '期初部位' in view['metadata']['warning']


@pytest.mark.parametrize('kind,warns', [('Auto', True), ('New', False)])
def test_futopt_matched_pnl_warns_when_pairing_against_an_unclassified_lookback_fill(monkeypatch, native, kind, warns):
    # 區間前的 Auto 賣出可能其實是平掉更早的多單；拿它當新倉配對時必須提醒
    day = (_tmf_fill('2026/12/08', 'Sell', 90., kind, '10:00:00', 'y'),
           _tmf_fill('2026/12/14', 'Buy', 100., 'Auto', '09:00:00', 'a'))
    view = _matched_pnl(native, monkeypatch, day=day, closes=[_tmf_close('2026/12/14', 100., 'a')])
    assert view['summary']['round_trip_count'] == 1
    assert ('期初部位' in (view['metadata'].get('warning') or '')) is warns


def test_matched_pnl_segments_are_calendar_months_newest_first():
    split = NativePanels._matched_pnl_segments
    assert split(date(2026, 11, 14), date(2026, 12, 15)) == [(date(2026, 11, 14), date(2026, 12, 15))]
    assert split(date(2025, 12, 20), date(2026, 2, 3)) == [
        (date(2026, 2, 1), date(2026, 2, 3)),
        (date(2026, 1, 1), date(2026, 1, 31)),
        (date(2025, 12, 20), date(2025, 12, 31)),
    ]


def test_futopt_matched_pnl_accepts_a_full_year(monkeypatch, native):
    view = _matched_pnl(native, monkeypatch, day=_DAY_PAIR, closes=_BOTH_CLOSES[:1], start=date(2025, 12, 14))
    assert view['summary']['matched_gross_pnl'] == 100
    # 沒有任何資料的舊月份不能算「已涵蓋」
    assert view['metadata']['covered_start'] == '2026-12-01'
    assert '2025-12-14 到 2026-11-30 查無成交與平倉紀錄' in view['metadata']['warning']


def test_futopt_matched_pnl_long_range_pairs_across_months_and_counts_each_fill_once(monkeypatch, native):
    # 10 月開倉、12 月平倉；11/30 夜盤的成交會同時出現在 11、12 月兩段查詢，跨午夜的那筆屬於 12/1
    day = (_tmf_fill('2026/10/05', 'Buy', 100., 'New', '09:00:00', ''),
           _tmf_fill('2026/12/14', 'Sell', 130., 'Close', '10:00:00', ''))
    night = (_tmf_fill('2026/11/30', 'Buy', 200., 'New', '23:00:00', ''),
             _tmf_fill('2026/11/30', 'Sell', 210., 'Close', '01:00:00', ''))
    # 平倉紀錄替身每段都回傳全部資料，因此也驗證每段只取自己的日期
    closes = [_tmf_close('2026/12/14', 130., 'x'), _tmf_close('2026/11/30', 210., 'y')]
    view = _matched_pnl(native, monkeypatch, day=day, night=night, closes=closes, start=date(2026, 10, 1))
    assert sorted((row['entry_price'], row['exit_price']) for row in view['rows']) == [(100, 130), (200, 210)]
    assert view['summary']['matched_gross_pnl'] == 400
    assert view['summary']['unmatched_open_lots'] == 0
    assert (view['metadata']['day_fills'], view['metadata']['night_fills']) == (2, 2)
    assert view['metadata']['close_records'] == 2
    assert view['summary']['total_fee'] == 26
    assert not view['metadata'].get('warning')


def test_futopt_matched_pnl_long_range_reads_options_in_months_without_option_closes(monkeypatch, native):
    option_close = NS(date='2026/12/14', position_kind=1, symbol='TXO', expiry_date='202612', strike_price=23000,
                      call_put='Call', buy_sell='Sell', order_no='o', price=50., orig_lots=1, transaction_fee=1, tax=1)
    native.broker.futopt_mock_convert = True
    _matched_pnl(native, monkeypatch, closes=[option_close], start=date(2026, 10, 1))
    asked = [call.args[1:3] for call in native.futopt.filled_history.call_args_list]
    assert ('FutOptMarketType.Option', '20261001') in asked
    assert ('FutOptMarketType.Option', '20261101') in asked


def test_futopt_matched_pnl_long_range_reports_the_part_it_covers_when_old_months_fail(monkeypatch, native):
    day = (_tmf_fill('2026/10/05', 'Buy', 100., 'New', '09:00:00', 'x'),
           _tmf_fill('2026/10/06', 'Sell', 900., 'Close', '09:00:00', 'y'), *_DAY_PAIR)
    view = _matched_pnl(native, monkeypatch, day=day, closes=_BOTH_CLOSES[:1],
                        start=date(2026, 9, 1), fail_before='20261101')
    assert view['summary']['matched_gross_pnl'] == 100
    assert view['metadata']['covered_start'] == '2026-12-01'  # 11 月讀到了，但沒有資料
    assert '只計入 2026-11-01 起' in view['metadata']['warning']
    # 9 月不必再查：10 月已失敗，後面配對不能跨過缺口
    assert not any(call.args[2] == '20260901' for call in native.futopt.filled_history.call_args_list)


def test_futopt_matched_pnl_long_range_still_fails_when_the_newest_month_fails(monkeypatch, native):
    with pytest.raises(ValueError, match='超出可查詢範圍'):
        _matched_pnl(native, monkeypatch, start=date(2026, 9, 1), fail_before='20270101')


def test_futopt_matched_pnl_long_range_stops_when_time_runs_out(monkeypatch, native):
    import fubon_bridge.native_panels as module
    monkeypatch.setattr(module, '_MATCHED_PNL_TOTAL_SECONDS', 0.0)
    view = _matched_pnl(native, monkeypatch, day=_DAY_PAIR, closes=_BOTH_CLOSES[:1], start=date(2026, 9, 1))
    assert view['summary']['matched_gross_pnl'] == 100
    assert view['metadata']['covered_start'] == '2026-12-01'
    assert '查詢時間已達上限' in view['metadata']['warning']


def test_futopt_matched_pnl_looks_back_from_the_first_month_with_data(monkeypatch, native):
    _matched_pnl(native, monkeypatch, day=_DAY_PAIR, closes=_BOTH_CLOSES[:1], start=date(2026, 9, 1))
    assert native.futopt.filled_history.call_args_list[-1].args[2:] == ('20261117', '20261130')


def test_futopt_matched_pnl_same_price_fill_months_apart_does_not_hide_a_missing_fill(monkeypatch, native):
    # 10 月另一筆同價成交，不能拿來抵 12 月平倉紀錄缺少的成交
    day = (_tmf_fill('2026/10/05', 'Buy', 50., 'New', '09:00:00', 'z'), *_DAY_PAIR)
    view = _matched_pnl(native, monkeypatch, day=day, closes=_BOTH_CLOSES, start=date(2026, 10, 1))
    assert '1 口平倉紀錄找不到對應成交' in view['metadata']['warning']
    assert view['summary']['estimated_net_pnl'] is None


def test_futopt_matched_pnl_keeps_recent_months_when_the_sdk_raises_on_an_old_one(monkeypatch, native):
    adapter, real = native.adapter, native.adapter._call_sdk_optional

    def flaky(fn, *args, **kwargs):
        if args[-1] == '20261031':
            raise RuntimeError('connection lost')
        return real(fn, *args, **kwargs)
    monkeypatch.setattr(adapter, '_call_sdk_optional', flaky)
    view = _matched_pnl(native, monkeypatch, day=_DAY_PAIR, closes=_BOTH_CLOSES[:1], start=date(2026, 9, 1))
    assert view['summary']['matched_gross_pnl'] == 100
    assert '只計入 2026-11-01 起' in view['metadata']['warning']


def test_futopt_matched_pnl_newer_query_from_the_same_panel_stops_the_older_one(monkeypatch, native):
    adapter, real = native.adapter, native.adapter._call_sdk_optional
    calls = []

    def superseded_midway(fn, *args, **kwargs):
        calls.append(args)
        if len(calls) == 3:
            adapter.matched_pnl_runs['panel-a'] = object()
        return real(fn, *args, **kwargs)
    monkeypatch.setattr(adapter, '_call_sdk_optional', superseded_midway)
    adapter._pacing_seconds = 0
    native.futopt.filled_history.return_value = ok([])
    native.fut_accounting.close_position_record.return_value = ok([])
    with pytest.raises(HTTPException) as stopped:
        adapter.query(query('futopt_matched_pnl', FUTURE, start=date(2026, 1, 1), end=TODAY, panel_id='panel-a'))
    assert stopped.value.status_code == 409
    assert len(calls) == 3
    assert 'panel-a' in adapter.matched_pnl_runs  # 較新的查詢仍登記著


def _fill(filled_no, symbol, **extra):
    return NS(date='2026/11/17', filled_no=filled_no, symbol=symbol, filled_lot=1, filled_price=100.0, **extra)


@pytest.mark.parametrize('session,markets', [
    ('regular', ['FutOptMarketType.Future', 'FutOptMarketType.Option']),
    ('afterhours', ['FutOptMarketType.FutureNight', 'FutOptMarketType.OptionNight']),
])
def test_futopt_filled_history_merges_futures_and_option_markets(native, session, markets):
    rows = {markets[0]: [_fill('f1', 'TMF')], markets[1]: [_fill('o1', 'TXO', strike_price=23000, call_put='Call')]}
    native.futopt.filled_history.side_effect = lambda _raw, mkt, _s, _e: ok(rows[mkt])
    view = native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY, session=session))
    assert [row['filled_no'] for row in view['rows']] == ['f1', 'o1']
    assert [call.args[1] for call in native.futopt.filled_history.call_args_list] == markets


def test_futopt_filled_history_shows_options_when_futures_has_no_data(native):
    def fills(_raw, mkt, _s, _e):
        if mkt == 'FutOptMarketType.Option':
            return ok([_fill('o1', 'TXO')])
        return NS(is_success=False, data=None, message='查無資料')
    native.futopt.filled_history.side_effect = fills
    view = native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY))
    assert [row['filled_no'] for row in view['rows']] == ['o1']
    assert '查詢失敗' not in view['note']


@pytest.mark.parametrize('failing,kept,label', [('Option', 'f1', '選擇權'), ('Future', 'o1', '期貨')])
def test_futopt_filled_history_marks_one_failed_market_as_partial(native, failing, kept, label):
    def fills(_raw, mkt, _s, _e):
        if mkt == f'FutOptMarketType.{failing}':
            return NS(is_success=False, data=None, message='synthetic-private-detail')
        return ok([_fill(kept, 'X')])
    native.futopt.filled_history.side_effect = fills
    view = native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY, session='regular'))
    assert [row['filled_no'] for row in view['rows']] == [kept]
    assert f'{label}成交查詢失敗' in view['note']
    assert 'synthetic-private-detail' not in str(view)


def test_futopt_filled_history_raises_when_both_markets_fail(native):
    native.futopt.filled_history.return_value = NS(is_success=False, data=None, message='synthetic permission denial')
    with pytest.raises(ValueError, match='synthetic permission denial'):
        native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY))


def test_futopt_filled_history_does_not_duplicate_a_fill_returned_by_both_markets(native):
    native.futopt.filled_history.return_value = ok([_fill('same', 'TXO')])
    view = native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY, session='regular'))
    assert len(view['rows']) == 1


@pytest.mark.parametrize('operation', ['filled_history', 'futopt_matched_pnl'])
@pytest.mark.parametrize('days,expected', [(0, False), (1, False), (2, True)])
def test_futopt_fill_queries_disclose_the_documented_two_day_limit(native, operation, days, expected):
    native.adapter._pacing_seconds = 0
    native.futopt.filled_history.return_value = ok([])
    native.fut_accounting.close_position_record.return_value = ok([])
    view = native.adapter.query(query(operation, FUTURE, start=TODAY-timedelta(days=days), end=TODAY))
    assert ('僅可查最近兩日' in view['note']) is expected


def test_stock_filled_history_has_no_two_day_notice(native):
    view = native.adapter.query(query('filled_history', STOCK, start=TODAY-timedelta(days=10), end=TODAY))
    assert '最近兩日' not in view['note']


def test_futopt_filled_history_without_session_queries_all_four_markets(native):
    rows = {'Future': 'fd', 'Option': 'od', 'FutureNight': 'fn', 'OptionNight': 'on'}
    native.futopt.filled_history.side_effect = lambda _raw, mkt, _s, _e: ok([_fill(rows[mkt.split('.')[-1]], 'X')])
    view = native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY))
    assert [(row['market_session'], row['filled_no']) for row in view['rows']] == [
        ('日盤', 'fd'), ('日盤', 'od'), ('夜盤', 'fn'), ('夜盤', 'on'),
    ]


def test_futopt_filled_history_retries_broker_throttle_once(native):
    native.adapter._pacing_seconds = 0
    calls = []

    def fills(_raw, mkt, _s, _e):
        calls.append(mkt)
        if calls == ['FutOptMarketType.Future', 'FutOptMarketType.Option']:
            return NS(is_success=False, data=None, message='業務系統流量控管')
        return ok([_fill(mkt, 'X')])

    native.futopt.filled_history.side_effect = fills
    view = native.adapter.query(query('filled_history', FUTURE, start=TODAY, end=TODAY, session='regular'))
    assert calls == ['FutOptMarketType.Future', 'FutOptMarketType.Option', 'FutOptMarketType.Option']
    assert len(view['rows']) == 2
    assert '查詢失敗' not in view['note']


@pytest.mark.parametrize('operation', ['conditions', 'trails', 'condition_by_id'])
def test_condition_queries_take_a_slot_of_the_shared_account_quota(native, monkeypatch, operation):
    import fubon_bridge.native_panels as module
    waits = Mock()
    monkeypatch.setattr(module, 'ACCOUNT_READS', NS(wait=waits))
    native.adapter._pacing_seconds = 0.25
    native.adapter.query(query(operation, STOCK, guid='parent-guid'))
    waits.assert_called_once_with()
