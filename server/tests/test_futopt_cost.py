"""期貨費稅依使用者設定估算；數字取自富邦 App 歷史平倉損益。"""
from datetime import date

import pytest

from fubon_bridge import trade_review as tr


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
        [dict(fee=999, tax=999)], {}, cost=(28, 0.002))
    assert (summary['total_fee'], summary['total_tax'], summary['estimated_net_pnl']) == (28, tax, net)
    assert rows[0]['estimated_net_pnl'] == net


def test_unmatched_close_still_reports_net_of_matched_segments():
    summary, _ = tr.match_futopt_range_pnl([
        fill('1', 'Sell', 38801, 'New', '09:00:00'), fill('2', 'Buy', 38945, 'Cover', '09:52:17'),
        fill('3', 'Buy', 38900, 'Cover', '10:00:00'),
    ], [], {}, cost=(28, 0.002))
    assert summary['unmatched_close_lots'] == 1
    assert summary['estimated_net_pnl'] == -1484


def test_options_leave_totals_unknown():
    summary, _ = tr.match_futopt_range_pnl(
        [fill('1', 'Sell', 100, 'New', '09:00:00', 'OPT'), fill('2', 'Buy', 90, 'Cover', '09:52:17', 'OPT')],
        [], {}, cost=(28, 0.002))
    assert summary['total_fee'] is None and summary['estimated_net_pnl'] is None


def test_daily_metrics_ignore_close_record_sums_when_cost_is_set():
    trips, unmatched = tr._compute_round_trips(
        [fill('1', 'Sell', 38801, 'New', '09:00:00'), fill('2', 'Buy', 38945, 'Cover', '09:52:17')],
        {}, pnl_basis='intraday_fifo_estimate')
    m = tr._build_metrics(source='broker', target_date=date(2026, 11, 6), is_today=False, orders=[], fills=[], round_trips=trips,
        unmatched_fills_count=unmatched, close_records=[dict(fee=2128, tax=1064)], realized_rows=[], positions=[],
        equities=[], paper_overviews=[], cost=(28, 0.002))
    assert (m['total_fee'], m['total_tax']) == (28, 16)


def test_daily_metrics_cost_is_not_blocked_by_stock_round_trips():
    trips, unmatched = tr._compute_round_trips(
        [fill('1', 'Sell', 38801, 'New', '09:00:00'), fill('2', 'Buy', 38945, 'Cover', '09:52:17')],
        {}, pnl_basis='intraday_fifo_estimate')
    stock = {**trips[0], 'code': '2330', 'security_type': 'STK'}
    m = tr._build_metrics(source='broker', target_date=date(2026, 11, 6), is_today=False, orders=[], fills=[],
        round_trips=[*trips, stock], unmatched_fills_count=unmatched, close_records=[], realized_rows=[], positions=[],
        equities=[], paper_overviews=[], cost=(28, 0.002))
    assert (m['total_fee'], m['total_tax']) == (28, 16)
