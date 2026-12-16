"""期貨費稅依使用者設定估算；數字取自富邦 App 歷史平倉損益。"""
from datetime import date

import pytest

from fubon_bridge import trade_review as tr


COST = tr._FutoptCost(28, 0.002)


def fill(i, side, price, octype, time, sec='FUT'):
    return dict(id=i, account_key='a', code='TMFK6', security_type=sec, date='2026-11-06', session='regular',
                time=time, side=side, price=price, quantity=1, unit='口', octype=octype)


@pytest.fixture(autouse=True)
def multiplier(monkeypatch):
    monkeypatch.setattr(tr, '_infer_multiplier', lambda *a, **k: 10)


@pytest.mark.parametrize('entry,exit_,tax,net', [
    (38801, 38945, 16, -1484),
    (39433, 39291, 16, 1376),
    (39288, 39282, 16, 16),
    (39360, 39342, 16, 136),
])
def test_short_round_trip_matches_broker_app(entry, exit_, tax, net):
    summary, rows = tr.match_futopt_range_pnl(
        [fill('1', 'Sell', entry, 'New', '09:00:00'), fill('2', 'Buy', exit_, 'Cover', '09:52:17')],
        [dict(fee=999, tax=999)], {}, cost=COST)
    assert (summary['total_fee'], summary['total_tax'], summary['estimated_net_pnl']) == (28, tax, net)
    assert rows[0]['estimated_net_pnl'] == net


def test_unmatched_close_still_reports_net_of_matched_segments():
    summary, _ = tr.match_futopt_range_pnl([
        fill('1', 'Sell', 38801, 'New', '09:00:00'), fill('2', 'Buy', 38945, 'Cover', '09:52:17'),
        fill('3', 'Buy', 38900, 'Cover', '10:00:00'),
    ], [], {}, cost=COST)
    assert summary['unmatched_close_lots'] == 1
    assert summary['estimated_net_pnl'] == -1484


def test_options_leave_totals_unknown():
    summary, _ = tr.match_futopt_range_pnl(
        [fill('1', 'Sell', 100, 'New', '09:00:00', 'OPT'), fill('2', 'Buy', 90, 'Cover', '09:52:17', 'OPT')],
        [], {}, cost=COST)
    assert summary['total_fee'] is None and summary['estimated_net_pnl'] is None


def test_daily_metrics_ignore_close_record_sums_when_cost_is_set():
    trips, unmatched = tr._compute_round_trips(
        [fill('1', 'Sell', 38801, 'New', '09:00:00'), fill('2', 'Buy', 38945, 'Cover', '09:52:17')],
        {}, pnl_basis='intraday_fifo_estimate')
    m = tr._build_metrics(source='broker', target_date=date(2026, 11, 6), is_today=False, orders=[], fills=[], round_trips=trips,
        unmatched_fills_count=unmatched, close_records=[dict(fee=2128, tax=1064)], realized_rows=[], positions=[],
        equities=[], paper_overviews=[], cost=COST)
    assert (m['total_fee'], m['total_tax']) == (28, 16)


def test_daily_metrics_cost_is_not_blocked_by_stock_round_trips():
    trips, unmatched = tr._compute_round_trips(
        [fill('1', 'Sell', 38801, 'New', '09:00:00'), fill('2', 'Buy', 38945, 'Cover', '09:52:17')],
        {}, pnl_basis='intraday_fifo_estimate')
    stock = {**trips[0], 'code': '2330', 'security_type': 'STK'}
    m = tr._build_metrics(source='broker', target_date=date(2026, 11, 6), is_today=False, orders=[], fills=[],
        round_trips=[*trips, stock], unmatched_fills_count=unmatched, close_records=[], realized_rows=[], positions=[],
        equities=[], paper_overviews=[], cost=COST)
    assert (m['total_fee'], m['total_tax']) == (28, 16)


@pytest.mark.parametrize('code,entry,exit_,qty,products,fee,tax', [
    ('TMFL6', 38801, 38945, 1, {}, 28, 16),
    ('QEFL6', 450.5, 449, 4, {'QEF': {'contractType': 'S'}}, 160, 8),
    ('QFFL6', 347, 345.5, 3, {'QFF': {'contractType': 'S'}}, 120, 6),
    ('MXFL6', 38801, 38945, 1, {'MXF': {'contractType': 'I'}}, 50, 78),
])
def test_fee_follows_product(monkeypatch, code, entry, exit_, qty, products, fee, tax):
    monkeypatch.setattr(tr, '_infer_multiplier', lambda c, *a, **k: {'TMF': 10, 'MXF': 50}.get(c[:3], 100))
    fills = [{**fill('1', 'Buy', entry, 'New', '09:00:00'), 'code': code, 'quantity': qty},
             {**fill('2', 'Sell', exit_, 'Cover', '09:52:17'), 'code': code, 'quantity': qty}]
    summary, _ = tr.match_futopt_range_pnl(fills, [], {}, future_products=products,
                                           cost=tr._FutoptCost(50, 0.002, 28, 40))
    assert (summary['total_fee'], summary['total_tax']) == (fee, tax)


def stamped(i, side, price, octype, day, time, session='regular', qty=1):
    return {**fill(i, side, price, octype, time), 'date': day, 'session': session, 'quantity': qty}


def test_same_day_opens_are_matched_before_older_ones():
    """2026-12-16 實例：富邦 App 這兩口的新倉價都是 35,175，不是前一夜盤的 36,131。"""
    _, rows = tr.match_futopt_range_pnl([
        stamped('1', 'Sell', 36131, 'New', '2026-12-16', '00:55:49', 'afterhours'),
        stamped('2', 'Sell', 35175, 'New', '2026-12-16', '10:01:38', qty=2),
        stamped('3', 'Buy', 35738, 'Cover', '2026-12-16', '10:19:46', qty=2),
    ], [], {}, cost=COST)
    assert [(r['entry_price'], r['quantity'], r['estimated_gross_pnl']) for r in rows] == [(35175, 2, -11260)]


def test_older_opens_are_used_once_same_day_opens_run_out():
    _, rows = tr.match_futopt_range_pnl([
        stamped('1', 'Sell', 36131, 'New', '2026-12-16', '00:55:49', 'afterhours'),
        stamped('2', 'Sell', 35175, 'New', '2026-12-16', '10:01:38'),
        stamped('3', 'Buy', 35738, 'Cover', '2026-12-16', '10:19:46', qty=2),
    ], [], {}, cost=COST)
    assert [r['entry_price'] for r in rows] == [35175, 36131]


def test_evening_and_post_midnight_fills_are_the_same_day():
    _, rows = tr.match_futopt_range_pnl([
        stamped('1', 'Sell', 36500, 'New', '2026-12-15', '10:00:00'),
        stamped('2', 'Sell', 36131, 'New', '2026-12-15', '23:50:00', 'afterhours'),
        stamped('3', 'Buy', 36000, 'Cover', '2026-12-16', '00:30:00', 'afterhours'),
    ], [], {}, cost=COST)
    assert [r['entry_price'] for r in rows] == [36500]


@pytest.mark.parametrize('code,fee', [('TXFL6', 30), ('MXFL6', 24), ('TMFL6', 26), ('QFFL6', 50)])
def test_index_futures_use_their_own_fee(monkeypatch, code, fee):
    # 臺指／小台／微台各自的來回費率優先於微台／其他期貨分類
    monkeypatch.setattr(tr, '_infer_multiplier', lambda *a, **k: 10)
    fills = [{**fill('1', 'Buy', 100, 'New', '09:00:00'), 'code': code},
             {**fill('2', 'Sell', 101, 'Cover', '09:52:17'), 'code': code}]
    cost = tr._FutoptCost(50, 0.002, 28, 40, (('MXF', 24), ('TMF', 26), ('TXF', 30)))
    hash(cost)  # 放進 daily_summary 快取鍵
    summary, _ = tr.match_futopt_range_pnl(fills, [], {}, future_products={}, cost=cost)
    assert summary['total_fee'] == fee


def test_request_models_accept_index_fees_and_reject_unknown_products():
    from pydantic import ValidationError
    from fubon_bridge.native_models import NativeQuery
    req = tr.DailyTradeSummaryRequest(fee_per_lot=28, tax_rate_pct=0.002, fee_index_per_lot={'TXF': 30})
    assert tr._futopt_cost(req).fee_for('other', 'TXF') == 30
    with pytest.raises(ValidationError):
        tr.DailyTradeSummaryRequest(fee_index_per_lot={'QFF': 30})
    with pytest.raises(ValidationError):
        NativeQuery(operation='futopt_matched_pnl', fee_index_per_lot={'TXF': -1})
