"""Tests for Paper read-only trade snapshot aggregation, analytics, privacy, and AI trade review."""
from __future__ import annotations

import asyncio
from datetime import date, datetime
from decimal import Decimal
import importlib
import json
from types import SimpleNamespace as NS
from unittest.mock import Mock

from fastapi.testclient import TestClient
import httpx
import pytest

from fubon_bridge.app import create_app
from fubon_bridge.broker import Broker
from fubon_bridge.chart_analysis import ChartAnalyzer
from fubon_bridge.config import Config
from fubon_bridge.mapping import TAIPEI
from fubon_bridge.passkeys import PasskeyStore
from fubon_bridge.research import ResearchStore
from fubon_bridge.trade_review import (
    DailyTradeSummaryRequest,
    TradeReviewError,
    TradeReviewFollowUpRequest,
    TradeReviewRequest,
    TradeReviewService,
    TradeReviewStore,
    _active_taifex_trading_date,
    _actual_futopt_fill_date,
    _compute_round_trips,
    _convert_futopt_symbol,
    _format_fill_at,
    _futopt_symbol_terms,
    _infer_multiplier,
    _intraday_position_at_fill,
    _fill_datetime,
    _load_future_products,
    _match_bar_index,
    _multi_day_sort_key,
    build_follow_up_prompt,
    build_trade_review_prompt,
    extract_trade_review_response,
    match_futopt_range_pnl,
)


try:
    sdk_constants = importlib.import_module("fubon_neo.constant")
except ImportError:
    sdk_constants = None


TODAY = date(2026, 12, 14)
NOW_AT = datetime(2026, 12, 14, 14, 15, tzinfo=TAIPEI)


def ok(data):
    return NS(is_success=True, data=data, message=None)


def fail(message):
    return NS(is_success=False, data=None, message=message)


class _FakeProcess:
    def __init__(self, returncode: int, stdout: bytes, stderr: bytes = b""):
        self.returncode = returncode
        self._stdout = stdout
        self._stderr = stderr

    async def communicate(self):
        return self._stdout, self._stderr

    def kill(self):
        self.returncode = -9

    async def wait(self):
        return self.returncode


def _sample_5m_kbars(day: date = TODAY) -> dict:
    # 08:50 .. 13:45 in 5-minute steps
    dts, o, h, l, c, v = [], [], [], [], [], []
    base = 23000.0
    start = datetime(day.year, day.month, day.day, 8, 50, tzinfo=TAIPEI)
    for i in range(60):
        at = datetime.fromtimestamp(start.timestamp() + i * 300, tz=TAIPEI)
        price = base + i * 5.0
        dts.append(at.isoformat())
        o.append(price - 2.0)
        h.append(price + 8.0)
        l.append(price - 6.0)
        c.append(price)
        v.append(100 + i)
    return {"datetime": dts, "Open": o, "High": h, "Low": l, "Close": c, "Volume": v, "Amount": [0] * len(dts)}


def test_daily_review_does_not_pair_an_overnight_close_with_a_new_open():
    common = dict(account_key="test", code="TMFL6", security_type="FUT", date="2026-12-14", quantity=1)
    fills = [
        dict(common, time="09:00:00", price=23000, side="Sell", octype="Cover"),
        dict(common, time="09:05:00", price=22950, side="Buy", octype="New"),
    ]
    rows, unmatched = _compute_round_trips(fills, {}, pnl_basis="intraday_fifo_estimate")
    assert rows == []
    assert unmatched == 1


def test_opposite_new_fills_net_like_taifex():
    """Real 2026-12-18 pattern: a reversal sent as New orders still closes the open side first."""
    common = dict(account_key="test", code="TMFA7", security_type="FUT", date="2026-12-18", session="afterhours")
    fills = [
        dict(common, id="1", time="01:15:33", price=39830, side="Sell", quantity=2, octype="New"),
        dict(common, id="2", time="01:40:55", price=39950, side="Buy", quantity=4, octype="New"),
        dict(common, id="3", time="01:44:55", price=39927, side="Sell", quantity=4, octype="New"),
        dict(common, id="4", time="01:50:02", price=39977, side="Buy", quantity=2, octype="New"),
    ]
    rows, unmatched = _compute_round_trips(fills, {}, pnl_basis="intraday_fifo_estimate")
    assert [(r["direction"], r["quantity"], r["entry_price"], r["exit_price"]) for r in rows] == [
        ("short", 2, 39830, 39950),
        ("long", 2, 39950, 39927),
        ("short", 2, 39927, 39977),
    ]
    assert unmatched == 0


def test_option_conversion_and_fallback_preserve_strike_and_right():
    import threading

    convert = Mock(side_effect=ValueError("SDK could not convert this contract"))
    broker = NS(lock=threading.RLock(), sdk=NS(futopt=NS(convert_symbol=convert)))
    call = _futopt_symbol_terms(dict(symbol="TXO", expiry_date="202612", strike_price=23000, call_put="Call"))
    put = _futopt_symbol_terms(dict(symbol="TXO", expiry_date="202612", strike_price=23500, call_put="Put"))
    enum_call, enum_put = object(), object()
    enum = {"Call": enum_call, "Put": enum_put}
    assert _convert_futopt_symbol(broker, call, enum.__getitem__) != _convert_futopt_symbol(broker, put, enum.__getitem__)
    assert convert.call_args_list[0].kwargs == {"strike_price": 23000, "call_put": enum_call}
    assert convert.call_args_list[1].kwargs == {"strike_price": 23500, "call_put": enum_put}


def test_market_context_matches_midnight_fill_on_its_actual_date():
    bars = []
    for day in (14, 15):
        stamp = datetime(2026, 12, day, 0, 5, tzinfo=TAIPEI)
        bars.append({"dt": stamp, "ts": stamp.timestamp()})
    fill = {"date": "2026-12-15", "time": "00:05:00", "session": "afterhours"}
    assert _match_bar_index(bars, fill, date(2026, 12, 14)) == 1
    assert _match_bar_index(bars[:1], fill, date(2026, 12, 14)) is None


def _build_paper_broker_with_readonly_sdk(monkeypatch):
    broker = Broker(
        Config(mode="paper"),
        sdk_factory=Mock(side_effect=AssertionError("Real SDK constructor must not run")),
    )
    raw_f = NS(branch_no="9800", account="SECRET_FUT_991122", person_id="A123456789", api_key="secret-api-key")
    raw_s = NS(branch_no="9800", account="SECRET_STK_884455", person_id="A123456789", cert_password="secret-password")
    broker.accounts_raw = {
        ("F", "9800", "SECRET_FUT_991122"): raw_f,
        ("S", "9800", "SECRET_STK_884455"): raw_s,
    }

    write_guard = Mock(side_effect=AssertionError("Write API forbidden in Paper read-only review"))
    broker.place = write_guard
    broker.mutate = write_guard

    buy_val = sdk_constants.BSAction.Buy if sdk_constants else "Buy"
    sell_val = sdk_constants.BSAction.Sell if sdk_constants else "Sell"
    fut_mkt = sdk_constants.FutOptMarketType.Future if sdk_constants else "Future"
    fut_night_mkt = sdk_constants.FutOptMarketType.FutureNight if sdk_constants else "FutureNight"
    new_type = sdk_constants.FutOptOrderType.New if sdk_constants else "New"
    close_type = sdk_constants.FutOptOrderType.Close if sdk_constants else "Close"
    lmt_type = sdk_constants.FutOptPriceType.Limit if sdk_constants else "Limit"
    ioc_type = sdk_constants.TimeInForce.IOC if sdk_constants else "IOC"
    rod_type = sdk_constants.TimeInForce.ROD if sdk_constants else "ROD"

    fut_orders = [
        NS(
            date="2026/12/14",
            seq_no="0001",
            order_no="fA001",
            symbol="TMF",
            expiry_date="202612",
            buy_sell=buy_val,
            price=Decimal("23050"),
            after_price=Decimal("23050"),
            lot=1,
            after_lot=1,
            filled_lot=1,
            status=50,
            market_type=fut_mkt,
            price_type=lmt_type,
            time_in_force=ioc_type,
            order_type=new_type,
            last_time="09:00:05.000",
            error_message=None,
        ),
        NS(
            date="2026/12/14",
            seq_no="0002",
            order_no="fA002",
            symbol="TMF",
            expiry_date="202612",
            buy_sell=sell_val,
            price=Decimal("23100"),
            after_price=Decimal("23100"),
            lot=1,
            after_lot=1,
            filled_lot=1,
            status=50,
            market_type=fut_mkt,
            price_type=lmt_type,
            time_in_force=ioc_type,
            order_type=close_type,
            last_time="09:20:05.000",
            error_message=None,
        ),
        NS(
            date="2026/12/14",
            seq_no="0003",
            order_no="fA003",
            symbol="TMF",
            expiry_date="202612",
            buy_sell=buy_val,
            price=Decimal("23080"),
            after_price=Decimal("23080"),
            lot=1,
            after_lot=0,
            filled_lot=0,
            status=30,
            market_type=fut_mkt,
            price_type=lmt_type,
            time_in_force=rod_type,
            order_type=new_type,
            last_time="09:25:00.000",
            error_message="",
        ),
    ]

    # One trade uses filled_lots (SDK docs), second uses filled_lot (fixture variant)
    def fut_filled(_raw, mkt, _start, _end):
        if mkt == fut_mkt:
            return ok(
                [
                    NS(
                        date="2026/12/14",
                        symbol="TMF",
                        expiry_date="202612",
                        buy_sell=buy_val,
                        filled_no="fn1",
                        order_no="fA001",
                        filled_lots=1,
                        filled_price=Decimal("23050"),
                        order_type=new_type,
                        filled_time="09:00:05.120",
                    ),
                    NS(
                        date="2026/12/14",
                        symbol="TMF",
                        expiry_date="202612",
                        buy_sell=sell_val,
                        filled_no="fn2",
                        order_no="fA002",
                        filled_lot=1,
                        filled_price=Decimal("23100"),
                        order_type=close_type,
                        filled_time="09:20:05.300",
                    ),
                ]
            )
        if mkt == fut_night_mkt:
            return fail("查無資料")
        return ok([])

    futopt = NS(
        convert_symbol=lambda sym, exp, **_kw: f"{sym}L6" if sym == "TMF" and exp == "202612" else f"{sym}{exp}",
        get_order_results=Mock(return_value=ok(fut_orders)),
        order_history=Mock(return_value=ok(fut_orders)),
        filled_history=Mock(side_effect=fut_filled),
        place_order=write_guard,
        cancel_order=write_guard,
        modify_price=write_guard,
        modify_lot=write_guard,
        batch_place_order=write_guard,
        multi_condition=write_guard,
        trail_profit=write_guard,
    )
    futopt_accounting = NS(
        close_position_record=Mock(
            return_value=ok(
                [
                    NS(
                        date="2026/12/14",
                        symbol="TMF",
                        expiry_date="202612",
                        buy_sell=sell_val,
                        price=Decimal("23100"),
                        orig_lots=1,
                        transaction_fee=20.0,
                        tax=5.0,
                    )
                ]
            )
        ),
        query_single_position=Mock(return_value=ok([])),
        query_margin_equity=Mock(
            return_value=ok(
                [
                    NS(
                        currency="NTD",
                        yesterday_equity=Decimal("500000"),
                        today_equity=Decimal("500475"),
                        available_margin=Decimal("500475"),
                        initial_margin=Decimal("0"),
                        maintenance_margin=Decimal("0"),
                        risk_index=Decimal("0"),
                        fut_realized_pnl=Decimal("500"),
                        fut_unrealized_pnl=Decimal("0"),
                        opt_pnl=Decimal("0"),
                        today_trading_fee=Decimal("20"),
                        today_trading_tax=Decimal("5"),
                        buy_lot=1,
                        sell_lot=1,
                    )
                ]
            )
        ),
    )

    stock = NS(
        get_order_results=Mock(
            return_value=ok(
                [
                    NS(
                        date="2026/12/14",
                        seq_no="s01",
                        order_no="sA01",
                        stock_no="2330",
                        buy_sell=buy_val,
                        price=Decimal("1000"),
                        after_price=Decimal("1000"),
                        quantity=1000,
                        after_qty=1000,
                        filled_qty=1000,
                        status=50,
                        last_time="10:00:00.000",
                    )
                ]
            )
        ),
        order_history=Mock(return_value=ok([])),
        filled_history=Mock(
            return_value=ok(
                [
                    NS(
                        date="2026/12/14",
                        stock_no="2330",
                        buy_sell=buy_val,
                        filled_qty=1000,
                        filled_price=Decimal("1000"),
                        filled_no="sf1",
                        order_no="sA01",
                        filled_time="10:00:01.000",
                    )
                ]
            )
        ),
        place_order=write_guard,
        cancel_order=write_guard,
        modify_price=write_guard,
        modify_quantity=write_guard,
        batch_place_order=write_guard,
        multi_condition=write_guard,
        trail_profit=write_guard,
    )
    accounting = NS(
        realized_gains_and_loses=Mock(return_value=fail("查無資料")),
        unrealized_gains_and_loses=Mock(
            return_value=ok(
                [
                    NS(
                        stock_no="2330",
                        buy_sell=buy_val,
                        cost_price=Decimal("1000"),
                        today_qty=1000,
                        unrealized_profit=Decimal("5000"),
                        unrealized_loss=Decimal("0"),
                    )
                ]
            )
        ),
        bank_remain=Mock(side_effect=ValueError("交割銀行不在支援範圍")),
    )

    broker.sdk = NS(
        stock=stock,
        futopt=futopt,
        accounting=accounting,
        futopt_accounting=futopt_accounting,
        shutdown=Mock(),
    )
    monkeypatch.setattr(broker, "kbars", lambda *a, **kw: _sample_5m_kbars())
    return broker, write_guard


def test_paper_mode_reads_real_broker_readonly_with_sdk_constants_and_partial_warning(monkeypatch, tmp_path):
    broker, write_guard = _build_paper_broker_with_readonly_sdk(monkeypatch)
    analyzer = ChartAnalyzer(binary_finder=lambda _n, _e: None)
    store = TradeReviewStore(ResearchStore(tmp_path / "research.db"))
    service = TradeReviewService(broker, analyzer, store, clock=lambda: NOW_AT)

    # Paper trading accounts must remain LOCAL/PAPER-*
    paper_rows = broker.account_rows()
    assert all(r["broker_id"] == "LOCAL" for r in paper_rows)

    accts = service.accounts()
    assert accts["mode"] == "paper"
    assert accts["can_trade_broker"] is False
    assert accts["default_source"] == "broker"
    assert {a["account_id"] for a in accts["broker_accounts"]} == {"SECRET_FUT_991122", "SECRET_STK_884455"}
    assert all(a["environment"] == "production-readonly" for a in accts["broker_accounts"])

    snap = service.daily_summary(DailyTradeSummaryRequest(source="broker"))
    assert snap["read_only"] is True
    assert snap["date"] == "2026-12-14"
    # Partial failure on bank_remain must become a warning without losing other sections
    assert any("交割銀行不在支援範圍" in w for w in snap["warnings"])
    assert snap["section_status"]["S:9800:SECRET_STK_884455:equity"] == "unavailable"

    # Metrics: 4 orders (3 fut + 1 stk), 1 cancelled, 3 fills (2 TMFL6 + 1 2330), 1 round trip
    m = snap["metrics"]
    assert m["order_count"] == 4
    assert m["cancelled_order_count"] == 1
    assert m["cancel_rate"] == 0.25
    assert m["fill_count"] == 3
    assert m["round_trip_count"] == 1
    assert m["unmatched_fills_count"] == 1  # 2330 buy held
    assert m["win_count"] == 1 and m["win_rate"] == 1.0
    assert m["estimated_intraday_gross_pnl"] == 500.0  # (23100 - 23050) * 1 * 10
    assert m["authoritative_realized_pnl"] is None  # 有期權成交：與帳務配對損益同算法，不用券商權益的數字
    assert m["authoritative_unrealized_pnl"] == 5000.0
    assert m["total_fee"] == 20.0
    assert m["total_tax"] == 5.0

    # Round trip holding time & market context enrichment
    rt = snap["round_trips"][0]
    assert rt["code"] == "TMFL6"
    assert rt["direction"] == "long"
    assert rt["points"] == 50.0
    assert rt["holding_minutes"] == 20.0
    assert any(ctx["code"] == "TMFL6" for ctx in snap["market_context"])
    tmf_fill = next(f for f in snap["fills"] if f["code"] == "TMFL6" and f["side"] == "Buy")
    assert 0.0 <= tmf_fill["range_pct"] <= 100.0
    assert tmf_fill["session_open"] == 22998.0
    assert tmf_fill["after_15m_move"] is not None

    # Privacy check: real broker IDs, account IDs, person IDs, and secrets NEVER enter LLM prompts
    snap_with_leaky_msg = json.loads(json.dumps(snap))
    snap_with_leaky_msg["orders"][2]["message"] = "帳戶 9800-SECRET_FUT_991122 額度檢查"
    snap_with_leaky_msg["warnings"].append("SECRET_STK_884455 警告")
    sys_prompt, user_prompt = build_trade_review_prompt(
        snap_with_leaky_msg,
        focus="comprehensive",
        user_notes="守紀律 SECRET_FUT_991122",
    )
    combined_prompt = f"{sys_prompt}\n{user_prompt}"
    for secret in ("SECRET_FUT_991122", "SECRET_STK_884455", "9800", "A123456789", "secret-api-key", "secret-password"):
        assert secret not in combined_prompt
    assert "期權帳戶 #1" in combined_prompt
    assert "證券帳戶 #1" in combined_prompt
    assert "請勿呼叫任何工具" in combined_prompt
    write_guard.assert_not_called()


def test_broker_review_with_futures_fills_uses_the_matched_estimate_like_the_pnl_panel(monkeypatch, tmp_path):
    """有期權成交時損益與帳務的期權配對損益同一種算法；夜盤開始後券商權益的期貨已實現只算夜盤帳務日。"""
    broker, _ = _build_paper_broker_with_readonly_sdk(monkeypatch)
    analyzer = ChartAnalyzer(binary_finder=lambda _n, _e: None)
    night_at = datetime(2026, 12, 14, 16, 0, tzinfo=TAIPEI)
    service = TradeReviewService(broker, analyzer, TradeReviewStore(ResearchStore(tmp_path / "r.db")), clock=lambda: night_at)

    snap = service.daily_summary(DailyTradeSummaryRequest(source="broker", include_market_context=False))
    m = snap["metrics"]
    assert m["estimated_intraday_gross_pnl"] == 500.0
    assert m["authoritative_realized_pnl"] is None
    _, user_prompt = build_trade_review_prompt(snap, focus="comprehensive", user_notes="")
    assert "僅夜盤帳務日" in user_prompt


def test_broker_date_range_reads_the_whole_period_in_one_query_per_section(monkeypatch, tmp_path):
    broker, _ = _build_paper_broker_with_readonly_sdk(monkeypatch)
    analyzer = ChartAnalyzer(binary_finder=lambda _n, _e: None)
    service = TradeReviewService(broker, analyzer, TradeReviewStore(ResearchStore(tmp_path / "r.db")), clock=lambda: NOW_AT)

    snap = service.daily_summary(
        DailyTradeSummaryRequest(source="broker", start_date=date(2026, 12, 10), include_market_context=False)
    )
    assert (snap["start_date"], snap["date"]) == ("2026-12-10", "2026-12-14")

    sdk = broker.sdk
    fut_ranges = {call.args[2:] for call in sdk.futopt.filled_history.call_args_list}
    assert ("20261210", "20261214") in fut_ranges  # 日盤：整段期間一次查
    assert ("20261209", "20261214") in fut_ranges  # 夜盤：往前多一天，接午夜後的成交
    assert sdk.futopt_accounting.close_position_record.call_args.args[1:] == ("20261210", "20261214")
    assert sdk.stock.filled_history.call_args.args[1:] == ("20261210", "20261214")
    # 當日委託只有今天，前幾天的另外從委託歷史補
    assert sdk.futopt.order_history.call_args.args[1:] == ("20261213", "20261213")
    assert sdk.stock.order_history.call_args.args[1:] == ("20261210", "20261213")
    assert any("2026-12-13 之前僅查詢成交與平倉紀錄" in w for w in snap["warnings"])

    # 12/14 的成交照樣列入；券商權益裡的已實現損益只有今天，不當成整段期間的數字
    m = snap["metrics"]
    assert m["fill_count"] == 3 and m["round_trip_count"] == 1
    assert m["estimated_intraday_gross_pnl"] == 500.0
    single = service.daily_summary(DailyTradeSummaryRequest(source="broker", include_market_context=False))
    assert single["start_date"] == "2026-12-14"
    assert single["metrics"]["authoritative_realized_pnl"] is None
    # 範圍內有期權帳戶：多日不顯示權威已實現損益，並提示改用配對估算
    assert m["authoritative_realized_pnl"] is None
    assert any("多日檢討沒有券商的期間已實現損益" in w for w in snap["warnings"])
    # 當日委託與委託歷史回傳同一批委託：依 id 只留一筆
    assert len({o["id"] for o in snap["orders"]}) == len(snap["orders"]) == single["metrics"]["order_count"]

    prompt = build_trade_review_prompt(snap)[1]
    assert "交易期間：2026-12-10 ~ 2026-12-14" in prompt and "【期間關鍵數據" in prompt
    assert "交易日期：2026-12-14" in build_trade_review_prompt(single)[1]


def test_stock_history_has_no_30_day_cutoff_and_splits_long_ranges(monkeypatch, tmp_path):
    broker, _ = _build_paper_broker_with_readonly_sdk(monkeypatch)
    analyzer = ChartAnalyzer(binary_finder=lambda _n, _e: None)
    service = TradeReviewService(broker, analyzer, TradeReviewStore(ResearchStore(tmp_path / "r.db")), clock=lambda: NOW_AT)
    sdk = broker.sdk

    # 迄日在 30 天以前也照查；31 天的區間拆成 30 天 + 1 天兩次查詢
    snap = service.daily_summary(
        DailyTradeSummaryRequest(
            source="broker", start_date=date(2026, 9, 1), date=date(2026, 10, 1), include_market_context=False
        )
    )
    expected = [("20260901", "20260930"), ("20261001", "20261001")]
    assert [call.args[1:] for call in sdk.stock.filled_history.call_args_list] == expected
    assert [call.args[1:] for call in sdk.stock.order_history.call_args_list] == expected
    assert not any("最多 30 日" in w for w in snap["warnings"])
    assert snap["section_status"]["S:9800:SECRET_STK_884455:fills"] != "unavailable"


def test_multi_day_prompt_lists_the_latest_rows_and_names_the_cutoff():
    fills = [
        {"anonymized_account": "期權帳戶 #1", "date": f"2026-12-{10 + i // 30:02d}", "time": "09:00:00",
         "code": "TMFL6", "security_type": "FUT", "session": "regular", "side": "Buy", "quantity": 1,
         "unit": "口", "price": 23000 + i, "octype": "新倉"}
        for i in range(100)
    ]
    snap = {"date": "2026-12-13", "start_date": "2026-12-10", "source": "broker", "metrics": {}, "fills": fills}
    prompt = build_trade_review_prompt(snap)[1]
    assert "共 100 筆，列示最近 80 筆（2026-12-10 起），更早的 20 筆只計入上方統計" in prompt
    assert "@ 23099 " in prompt and "@ 23019 " not in prompt and "@ 23020 " in prompt
    # 單日仍從頭列起
    single = build_trade_review_prompt({**snap, "start_date": "2026-12-13"})[1]
    assert "共 100 筆，列示前 80 筆" in single and "@ 23000 " in single and "@ 23099 " not in single


@pytest.mark.parametrize(
    ("start", "message"),
    [(date(2026, 12, 15), "起日不可晚於迄日"), (date(2026, 11, 13), "一次最多檢討 31 天")],
)
def test_date_range_bounds_are_rejected(tmp_path, start, message):
    broker = Broker(Config(mode="demo"))
    service = TradeReviewService(
        broker, ChartAnalyzer(binary_finder=lambda _n, _e: None), TradeReviewStore(ResearchStore(tmp_path / "r.db")),
        clock=lambda: NOW_AT,
    )
    with pytest.raises(ValueError, match=message):
        service.daily_summary(DailyTradeSummaryRequest(source="paper", start_date=start))


def test_rate_limit_retry_once_and_past_date_omits_live_positions(monkeypatch, tmp_path):
    broker, _ = _build_paper_broker_with_readonly_sdk(monkeypatch)
    sleeps: list[float] = []
    fake_now = {"t": 100.0}
    monkeypatch.setattr("fubon_bridge.trade_review.time.monotonic", lambda: fake_now["t"])

    def fake_sleep(s: float):
        sleeps.append(s)
        fake_now["t"] += max(float(s), 0.01)

    monkeypatch.setattr("fubon_bridge.trade_review.time.sleep", fake_sleep)

    # Simulate transient Fubon traffic throttle on first get_order_results call
    calls = {"n": 0}
    orig_fut = broker.sdk.futopt.get_order_results.return_value

    def throttled(_raw):
        calls["n"] += 1
        if calls["n"] == 1:
            return fail("業務系統流量控管，請稍候再試")
        return orig_fut

    broker.sdk.futopt.get_order_results = Mock(side_effect=throttled)
    analyzer = ChartAnalyzer(binary_finder=lambda _n, _e: None)
    service = TradeReviewService(broker, analyzer, TradeReviewStore(ResearchStore(tmp_path / "r.db")), clock=lambda: NOW_AT)

    snap_today = service.daily_summary(DailyTradeSummaryRequest(source="broker", include_market_context=False))
    assert calls["n"] == 2
    assert len(sleeps) >= 1
    assert snap_today["metrics"]["order_count"] == 4

    # Past date (> 2 days ago): skips futopt.order_history AND omits live positions/equity
    broker.sdk.futopt_accounting.query_single_position.reset_mock()
    broker.sdk.futopt_accounting.query_margin_equity.reset_mock()
    broker.sdk.accounting.unrealized_gains_and_loses.reset_mock()
    broker.sdk.accounting.bank_remain.reset_mock()

    snap_past = service.daily_summary(
        DailyTradeSummaryRequest(date=date(2026, 12, 10), source="broker", include_market_context=False)
    )
    assert snap_past["is_today"] is False
    assert snap_past["positions"] == []
    assert snap_past["equities"] == []
    assert any("期權委託歷史僅支援最近兩日" in w for w in snap_past["warnings"])
    broker.sdk.futopt_accounting.query_single_position.assert_not_called()
    broker.sdk.futopt_accounting.query_margin_equity.assert_not_called()
    broker.sdk.accounting.unrealized_gains_and_loses.assert_not_called()
    broker.sdk.accounting.bank_remain.assert_not_called()


def test_paper_source_reads_local_paper_book_and_fifo_metrics(tmp_path):
    research = ResearchStore(tmp_path / "paper.db")
    broker = Broker(Config(mode="demo"))
    acct_f = next(a for a in broker.account_rows() if a["account_type"] == "F")
    contract = {"code": "TMFL6", "security_type": "FUT", "multiplier": 10, "currency": "TWD", "reference": 23000}

    # Execute 3 fills in PaperBook: win (+500), loss (-300), overnight open (+0)
    t0 = NOW_AT.replace(hour=9, minute=5).timestamp()
    t1 = NOW_AT.replace(hour=9, minute=15).timestamp()
    t2 = NOW_AT.replace(hour=9, minute=30).timestamp()
    t3 = NOW_AT.replace(hour=9, minute=40).timestamp()

    broker.paper.orders = {
        "p1": {
            "contract": contract,
            "order": {"id": "p1", "ordno": "p1", "seqno": "p1", "account": acct_f, "action": "Buy", "price": 23000, "quantity": 1, "price_type": "LMT", "order_type": "IOC", "octype": "New"},
            "status": {"id": "p1", "status": "Filled", "order_ts": t0, "order_quantity": 1, "deal_quantity": 1, "cancel_quantity": 0, "modified_price": 23000, "msg": "", "deals": [{"seq": "d1", "price": 23000, "quantity": 1, "ts": t0, "fee": 20, "tax": 5}]},
            "paper": {"cost": {"configured": True}, "day": TODAY.isoformat(), "filledDay": TODAY.isoformat(), "fee": 20, "tax": 5, "realizedGross": 0},
        },
        "p2": {
            "contract": contract,
            "order": {"id": "p2", "ordno": "p2", "seqno": "p2", "account": acct_f, "action": "Sell", "price": 23050, "quantity": 1, "price_type": "LMT", "order_type": "IOC", "octype": "Cover"},
            "status": {"id": "p2", "status": "Filled", "order_ts": t1, "order_quantity": 1, "deal_quantity": 1, "cancel_quantity": 0, "modified_price": 23050, "msg": "", "deals": [{"seq": "d2", "price": 23050, "quantity": 1, "ts": t1, "fee": 20, "tax": 5}]},
            "paper": {"cost": {"configured": True}, "day": TODAY.isoformat(), "filledDay": TODAY.isoformat(), "fee": 20, "tax": 5, "realizedGross": 500},
        },
        "p3": {
            "contract": contract,
            "order": {"id": "p3", "ordno": "p3", "seqno": "p3", "account": acct_f, "action": "Sell", "price": 23060, "quantity": 1, "price_type": "LMT", "order_type": "IOC", "octype": "New"},
            "status": {"id": "p3", "status": "Filled", "order_ts": t2, "order_quantity": 1, "deal_quantity": 1, "cancel_quantity": 0, "modified_price": 23060, "msg": "", "deals": [{"seq": "d3", "price": 23060, "quantity": 1, "ts": t2, "fee": 20, "tax": 5}]},
            "paper": {"cost": {"configured": True}, "day": TODAY.isoformat(), "filledDay": TODAY.isoformat(), "fee": 20, "tax": 5, "realizedGross": 0},
        },
        "p4": {
            "contract": contract,
            "order": {"id": "p4", "ordno": "p4", "seqno": "p4", "account": acct_f, "action": "Buy", "price": 23090, "quantity": 1, "price_type": "LMT", "order_type": "IOC", "octype": "Cover"},
            "status": {"id": "p4", "status": "Filled", "order_ts": t3, "order_quantity": 1, "deal_quantity": 1, "cancel_quantity": 0, "modified_price": 23090, "msg": "", "deals": [{"seq": "d4", "price": 23090, "quantity": 1, "ts": t3, "fee": 20, "tax": 5}]},
            "paper": {"cost": {"configured": True}, "day": TODAY.isoformat(), "filledDay": TODAY.isoformat(), "fee": 20, "tax": 5, "realizedGross": -300},
        },
    }

    service = TradeReviewService(broker, ChartAnalyzer(binary_finder=lambda _n, _e: None), TradeReviewStore(research), clock=lambda: NOW_AT)
    snap = service.daily_summary(DailyTradeSummaryRequest(source="paper", include_market_context=False))
    m = snap["metrics"]
    assert snap["source"] == "paper"
    assert m["round_trip_count"] == 2
    assert m["win_count"] == 1 and m["loss_count"] == 1 and m["win_rate"] == 0.5
    assert m["profit_factor"] == round(500.0 / 300.0, 2)
    assert m["max_consecutive_losses"] == 1
    assert m["largest_win_gross"] == 500.0
    assert m["largest_loss_gross"] == -300.0
    assert m["avg_holding_minutes"] == 10.0
    assert m["total_fee"] == 80.0
    assert m["total_tax"] == 20.0
    assert m["authoritative_realized_pnl"] == 100.0  # 200 gross - 80 fee - 20 tax

    # 把第二段來回搬到前一個交易日：單日只剩一段，12/11–12/14 兩段都在
    earlier = datetime(2026, 12, 11, 9, 30, tzinfo=TAIPEI)
    for key, at in (("p3", earlier), ("p4", earlier.replace(minute=40))):
        row = broker.paper.orders[key]
        row["status"]["order_ts"] = row["status"]["deals"][0]["ts"] = at.timestamp()
        row["paper"]["day"] = row["paper"]["filledDay"] = "2026-12-11"
    one_day = service.daily_summary(DailyTradeSummaryRequest(source="paper", include_market_context=False, refresh=True))
    assert one_day["metrics"]["round_trip_count"] == 1 and one_day["metrics"]["fill_count"] == 2
    ranged = service.daily_summary(
        DailyTradeSummaryRequest(source="paper", include_market_context=False, start_date=date(2026, 12, 11))
    )
    rm = ranged["metrics"]
    assert (ranged["start_date"], ranged["date"]) == ("2026-12-11", "2026-12-14")
    assert rm["fill_count"] == 4 and rm["round_trip_count"] == 2 and rm["order_count"] == 4
    assert [f["date"] for f in ranged["fills"]] == ["2026-12-11", "2026-12-11", "2026-12-14", "2026-12-14"]
    assert rm["win_count"] == 1 and rm["loss_count"] == 1


def test_ai_review_execution_persistence_empty_guard_and_http_security(monkeypatch, tmp_path):
    monkeypatch.setenv("GEMINI_API_KEY", "AIzaTestReviewKey0001")
    broker, write_guard = _build_paper_broker_with_readonly_sdk(monkeypatch)
    review_json = {
        "grade": "B",
        "verdict": "早盤 **TMFL6** 順勢抱單獲利 **+500** 元，唯後續撤單略多需留意。",
        "strengths": ["09:00 **23,050** 進場持有 20 分鐘於 **23,100** 獲利出場"],
        "issues": ["09:25 掛單未成撤單，撤單率 **25%**"],
        "trade_notes": [{"symbol": "TMFL6", "time_range": "09:00 ~ 09:20", "tag": "good", "comment": "順勢持有達標"}],
        "action_items": ["進場前先確認委託價位避免反覆撤單"],
    }

    async def fake_agy(*cmd, **_kw):
        if len(cmd) >= 2 and cmd[1] == "models":
            return _FakeProcess(0, b"gemini-4-neon-low\tGemini 4 Neon (Low)\n")
        return _FakeProcess(
            0,
            json.dumps(
                {
                    "status": "SUCCESS",
                    "response": "```json\n" + json.dumps(review_json, ensure_ascii=False) + "\n```\n\n整體表現穩健。",
                    "duration_seconds": 1.25,
                }
            ).encode("utf-8"),
        )

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_agy)
    analyzer = ChartAnalyzer(
        binary_finder=lambda name, _e: "/usr/local/bin/agy" if name == "agy" else None,
        http_client_factory=lambda timeout: httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda _req: httpx.Response(
                    200,
                    json={"candidates": [{"content": {"parts": [{"text": "## 純 Markdown 檢討\n今日表現尚可。"}]}}]},
                )
            ),
            timeout=timeout,
        ),
    )

    research = ResearchStore(tmp_path / "research.db")
    store = TradeReviewStore(research)
    service = TradeReviewService(broker, analyzer, store, clock=lambda: NOW_AT)

    app = create_app(
        Config(mode="demo"),
        research_store=research,
        passkey_store=PasskeyStore(tmp_path / "passkeys.db"),
        chart_analyzer=analyzer,
        trade_reviewer=service,
    )

    with TestClient(app) as client:
        # 1. Security: unauthenticated 401
        assert client.get("/api/v1/trades/accounts").status_code == 401
        assert client.post("/api/v1/trades/daily-summary", json={"source": "broker"}).status_code == 401
        assert client.post("/api/v1/ai/trade-review", json={"source": "broker"}).status_code == 401
        assert client.get("/api/v1/ai/trade-reviews").status_code == 401
        assert client.delete("/api/v1/ai/trade-reviews/missing1234", headers={"Content-Type": "application/json"}).status_code == 401

        auth = {"Authorization": f"Bearer {app.state.session.issue()}"}

        # 2. Origin & Content-Type guards (including DELETE requiring application/json)
        assert client.get("/api/v1/trades/accounts", headers=auth | {"Origin": "http://127.0.0.1:9999"}).status_code == 403
        assert client.post("/api/v1/trades/daily-summary", headers=auth, content="raw").status_code == 415
        assert client.delete("/api/v1/ai/trade-reviews/abc12345", headers=auth).status_code == 415

        # 3. Run AGY review + verify persistence
        res = client.post(
            "/api/v1/ai/trade-review",
            headers=auth,
            json={"source": "broker", "provider": "agy", "model": "gemini-4-neon", "effort": "low", "focus": "comprehensive"},
        )
        assert res.status_code == 200, res.text
        created = res.json()
        assert created["review"]["grade"] == "B"
        assert created["analysis"] == "整體表現穩健。"
        assert created["read_only"] is True

        # 4. Run Gemini API fallback pure markdown (save=False)
        res_api = client.post(
            "/api/v1/ai/trade-review",
            headers=auth,
            json={"source": "broker", "provider": "gemini_api", "save": False},
        )
        assert res_api.status_code == 200
        assert res_api.json()["review"] is None
        assert "純 Markdown 檢討" in res_api.json()["analysis"]

        # 5. History list & delete & 404
        listed = client.get("/api/v1/ai/trade-reviews", headers=auth)
        assert listed.status_code == 200
        items = listed.json()
        assert len(items) == 1 and items[0]["id"] == created["id"]

        deleted = client.delete(f"/api/v1/ai/trade-reviews/{created['id']}", headers=auth | {"Content-Type": "application/json"})
        assert deleted.status_code == 200 and deleted.json()["deleted"] is True

        missing = client.delete(f"/api/v1/ai/trade-reviews/{created['id']}", headers=auth | {"Content-Type": "application/json"})
        assert missing.status_code == 404

        # 6. Empty-day 400 guard (Paper source has no trades on 2026-12-10) -> never invokes AI
        llm_spy = Mock(side_effect=AssertionError("AI should not run on empty day"))
        monkeypatch.setattr(analyzer, "run_text_prompt", llm_spy)
        empty_res = client.post(
            "/api/v1/ai/trade-review",
            headers=auth,
            json={"source": "paper", "date": "2026-12-10"},
        )
        assert empty_res.status_code == 400
        assert "查無任何委託" in empty_res.json()["detail"]
        llm_spy.assert_not_called()

    write_guard.assert_not_called()


def test_extract_trade_review_response_variants():
    structured, rem = extract_trade_review_response('{"grade":"a+","verdict":"良好","strengths":["停損果斷"]}')
    assert structured is not None
    assert structured["grade"] == "A"
    assert structured["strengths"] == ["停損果斷"]
    assert rem == ""

    none_structured, raw_md = extract_trade_review_response("### 無 JSON\n純文字檢討")
    assert none_structured is None
    assert raw_md == "### 無 JSON\n純文字檢討"


def test_stock_future_multiplier_inference_and_trade_review(tmp_path):
    future_products = {
        "QEF": {"symbol": "QEF", "name": "小型長榮期", "contractSize": 100},
        "CDF": {"symbol": "CDF", "name": "台積電期貨", "contractSize": 2000},
    }
    assert _infer_multiplier("QEFL6", "FUT", {}, future_products=future_products) == 100.0
    assert _infer_multiplier("FIQEF202612", "FUT", {}, future_products=future_products) == 100.0
    assert _infer_multiplier("CDFL6", "FUT", {}, future_products=future_products) == 2000.0
    assert _infer_multiplier("FITX202612", "FUT", {}, future_products=future_products) == 200.0

    broker = Broker(
        Config(mode="paper"),
        sdk_factory=Mock(side_effect=AssertionError("Real SDK constructor must not run")),
    )
    raw_f = NS(branch_no="15000", account="611886")
    broker.accounts_raw = {("F", "15000", "611886"): raw_f}
    broker.future_product_catalog = future_products
    broker._future_products = lambda: future_products

    futopt = NS(
        convert_symbol=Mock(side_effect=RuntimeError("offline fallback")),
        get_order_results=Mock(return_value=ok([])),
        order_history=Mock(return_value=ok([])),
        filled_history=Mock(
            side_effect=lambda _r, mkt, _s, _e: ok(
                [
                    NS(
                        date="2026/12/14",
                        symbol="FIQEF",
                        expiry_date="202612",
                        buy_sell="Buy",
                        filled_no="q1",
                        order_no="o1",
                        filled_lots=2,
                        filled_price=Decimal("350"),
                        order_type="New",
                        filled_time="09:05:00",
                    ),
                    NS(
                        date="2026/12/14",
                        symbol="FIQEF",
                        expiry_date="202612",
                        buy_sell="Sell",
                        filled_no="q2",
                        order_no="o2",
                        filled_lots=2,
                        filled_price=Decimal("352"),
                        order_type="Close",
                        filled_time="10:15:00",
                    ),
                ]
            )
            if "Future" in str(mkt) and "Night" not in str(mkt)
            else fail("查無資料")
        ),
    )
    futopt_accounting = NS(
        close_position_record=Mock(
            return_value=ok(
                [
                    NS(
                        date="2026/12/14",
                        symbol="FIQEF",
                        expiry_date="202612",
                        buy_sell="Sell",
                        price=Decimal("352"),
                        orig_lots=2,
                        transaction_fee=40.0,
                        tax=6.0,
                    )
                ]
            )
        ),
        query_single_position=Mock(return_value=ok([])),
        query_margin_equity=Mock(return_value=ok([])),
    )
    broker.sdk = NS(futopt=futopt, futopt_accounting=futopt_accounting)
    broker.kbars = Mock(side_effect=RuntimeError("no market bars in unit test"))

    store = TradeReviewStore(ResearchStore(tmp_path / "research.db"))
    service = TradeReviewService(
        broker,
        ChartAnalyzer(),
        store,
        clock=lambda: NOW_AT,
        dto_loader=lambda _k, g, n: f"{g}.{n}",
    )
    service._wait_rate_slot = lambda: None

    snap = service.daily_summary(
        DailyTradeSummaryRequest(
            source="broker",
            account={"account_type": "F", "broker_id": "15000", "account_id": "611886"},
            include_market_context=False,
        )
    )
    assert len(snap["round_trips"]) == 1
    rt = snap["round_trips"][0]
    assert rt["code"] == "FIQEF202612"
    assert rt["multiplier"] == 100.0
    # (352 - 350) * 2 * 100 = 400
    assert rt["estimated_gross_pnl"] == 400.0
    assert snap["metrics"]["estimated_intraday_gross_pnl"] == 400.0


def test_match_futopt_range_pnl_multi_day_and_unmatched_prior_close_guard():
    future_products = {"QEF": {"symbol": "QEF", "contractSize": 100}}
    matched_fills = [
        {
            "id": "f1",
            "account_key": "F:15000:611886",
            "date": "2026-12-07",
            "code": "QEFL6",
            "security_type": "FUT",
            "side": "Buy",
            "price": 350.0,
            "quantity": 3.0,
            "unit": "口",
            "octype": "New",
            "session": "regular",
            "time": "09:10:00",
        },
        {
            "id": "f2",
            "account_key": "F:15000:611886",
            "date": "2026-12-08",
            "code": "QEFL6",
            "security_type": "FUT",
            "side": "Sell",
            "price": 355.0,
            "quantity": 3.0,
            "unit": "口",
            "octype": "Cover",
            "session": "afterhours",
            "time": "00:30:00",
        },
    ]
    closes = [{"fee": 60.0, "tax": 8.0}]
    summary, rows = match_futopt_range_pnl(matched_fills, closes, {}, future_products=future_products)
    assert summary["round_trip_count"] == 1
    # (355 - 350) * 3 * 100 = 1500
    assert summary["matched_gross_pnl"] == 1500.0
    assert summary["total_fee"] == 60.0
    assert summary["total_tax"] == 8.0
    assert summary["estimated_net_pnl"] == 1432.0
    assert summary["unmatched_close_lots"] == 0
    assert rows[0]["direction"] == "做多"
    assert rows[0]["multiplier"] == 100.0

    # Prior-day overnight short closed on 12/07 must not pollute subsequent 12/07 short open + close
    mixed_fills = [
        {
            "id": "prior-close",
            "account_key": "F:15000:611886",
            "date": "2026-12-07",
            "code": "QEFL6",
            "security_type": "FUT",
            "side": "Buy",
            "price": 351.5,
            "quantity": 3.0,
            "unit": "口",
            "octype": "Cover",
            "session": "regular",
            "time": "08:50:00",
        },
        {
            "id": "open-short",
            "account_key": "F:15000:611886",
            "date": "2026-12-07",
            "code": "QEFL6",
            "security_type": "FUT",
            "side": "Sell",
            "price": 360.0,
            "quantity": 1.0,
            "unit": "口",
            "octype": "New",
            "session": "regular",
            "time": "10:00:00",
        },
        {
            "id": "close-short",
            "account_key": "F:15000:611886",
            "date": "2026-12-07",
            "code": "QEFL6",
            "security_type": "FUT",
            "side": "Buy",
            "price": 358.0,
            "quantity": 1.0,
            "unit": "口",
            "octype": "Cover",
            "session": "regular",
            "time": "11:00:00",
        },
    ]
    mixed_summary, mixed_rows = match_futopt_range_pnl(
        mixed_fills,
        [{"fee": 80.0, "tax": 10.0}],
        {},
        future_products=future_products,
    )
    assert mixed_summary["unmatched_close_lots"] == 3.0
    assert mixed_summary["round_trip_count"] == 1
    assert mixed_summary["matched_gross_pnl"] == 200.0
    # Unmatched prior close prevents misleading net deduction of prior-hold closing fees
    assert mixed_summary["estimated_net_pnl"] is None
    assert mixed_rows[0]["direction"] == "做空"


def test_load_future_products_merges_regular_when_afterhours_and_missing_mult_summary():
    # Night session catalog might omit day-only stock futures like QEF
    fake_client = NS(
        intraday=NS(
            products=Mock(
                return_value={"data": [{"symbol": "QEF", "contractSize": 100}, {"symbol": "TXF", "contractSize": 200}]}
            )
        )
    )
    broker = NS(
        config=NS(mode="paper", session="afterhours"),
        future_product_catalog={"TXF": {"symbol": "TXF", "contractSize": 200}},
        _future_products=lambda: {"TXF": {"symbol": "TXF", "contractSize": 200}},
        _client=lambda _kind: fake_client,
    )
    merged = _load_future_products(broker)
    assert merged["QEF"]["contractSize"] == 100
    assert merged["TXF"]["contractSize"] == 200
    fake_client.intraday.products.assert_called_once_with(type="FUTURE", exchange="TAIFEX", session="REGULAR")

    # Unknown multiplier round trip prevents misleading net calculation and counts open lots
    fills = [
        {"id": "1", "account_key": "F:1", "date": "2026-12-10", "code": "ZZZ99", "security_type": "FUT", "side": "Buy", "price": 10.0, "quantity": 1.0, "octype": "New", "session": "regular", "time": "09:00:00"},
        {"id": "2", "account_key": "F:1", "date": "2026-12-10", "code": "ZZZ99", "security_type": "FUT", "side": "Sell", "price": 12.0, "quantity": 1.0, "octype": "Cover", "session": "regular", "time": "09:30:00"},
        {"id": "3", "account_key": "F:1", "date": "2026-12-10", "code": "ZZZ99", "security_type": "FUT", "side": "Buy", "price": 11.0, "quantity": 2.0, "octype": "New", "session": "regular", "time": "10:00:00"},
    ]
    summary, rows = match_futopt_range_pnl(fills, [{"fee": 20.0, "tax": 2.0}], {}, future_products={})
    assert len(rows) == 1
    assert rows[0]["estimated_gross_pnl"] is None
    assert summary["matched_gross_pnl"] is None
    assert summary["estimated_net_pnl"] is None
    assert summary["unmatched_open_lots"] == 2


def test_active_taifex_trading_date_and_format_fill_at():
    # Daytime vs afterhours across weekdays and weekends
    assert _active_taifex_trading_date(datetime(2026, 12, 14, 14, 15, tzinfo=TAIPEI)) == date(2026, 12, 14)
    assert _active_taifex_trading_date(datetime(2026, 12, 14, 20, 50, tzinfo=TAIPEI)) == date(2026, 12, 15)
    assert _active_taifex_trading_date(datetime(2026, 12, 15, 2, 0, tzinfo=TAIPEI)) == date(2026, 12, 15)
    assert _active_taifex_trading_date(datetime(2026, 12, 11, 20, 0, tzinfo=TAIPEI)) == date(2026, 12, 14)
    assert _active_taifex_trading_date(datetime(2026, 12, 12, 2, 0, tzinfo=TAIPEI)) == date(2026, 12, 14)
    assert _active_taifex_trading_date(datetime(2026, 12, 13, 12, 0, tzinfo=TAIPEI)) == date(2026, 12, 14)

    assert _format_fill_at(
        {"date": "2026-12-11", "session": "afterhours", "time": "15:02:54.430", "security_type": "FUT"}
    ) == "2026-12-11 夜盤 15:02:54.430"
    assert _format_fill_at(
        {"date": "2026-12-14", "session": "regular", "time": "13:13:46.920", "security_type": "FUT"}
    ) == "2026-12-14 日盤 13:13:46.920"
    assert _format_fill_at(
        {"date": "2026-12-14", "session": "regular", "time": "10:00:01", "security_type": "STK"}
    ) == "2026-12-14 10:00:01"


def test_trade_review_service_includes_active_night_session_orders_and_fills(monkeypatch, tmp_path):
    broker, _write_guard = _build_paper_broker_with_readonly_sdk(monkeypatch)
    # Keep only the futures account to focus on afterhours T+1 inclusion & fallback
    broker.accounts_raw = {k: v for k, v in broker.accounts_raw.items() if k[0] == "F"}
    buy_val = sdk_constants.BSAction.Buy if sdk_constants else "Buy"
    sell_val = sdk_constants.BSAction.Sell if sdk_constants else "Sell"
    new_type = sdk_constants.FutOptOrderType.New if sdk_constants else "New"
    close_type = sdk_constants.FutOptOrderType.Close if sdk_constants else "Close"
    fut_mkt = sdk_constants.FutOptMarketType.Future if sdk_constants else "Future"
    fut_night_mkt = sdk_constants.FutOptMarketType.FutureNight if sdk_constants else "FutureNight"

    broker.sdk.futopt.get_order_results.return_value = ok(
        [
            NS(
                date="2026/12/14",
                seq_no="1",
                order_no="dA1",
                symbol="TMF",
                expiry_date="202612",
                buy_sell=buy_val,
                price=Decimal("37142"),
                lot=1,
                after_lot=1,
                filled_lot=1,
                status=50,
                price_type="Limit",
                time_in_force="IOC",
                order_type=new_type,
                market_type=fut_mkt,
                last_time="12:55:50.000",
            ),
            NS(
                date="2026/12/15",
                seq_no="2",
                order_no="nA1",
                symbol="TMF",
                expiry_date="202612",
                buy_sell=sell_val,
                price=Decimal("37200"),
                lot=1,
                after_lot=1,
                filled_lot=1,
                status=50,
                price_type="Limit",
                time_in_force="IOC",
                order_type=close_type,
                market_type=fut_night_mkt,
                last_time="20:30:00.000",
            ),
        ]
    )

    def night_aware_filled(_acct, mkt, _start, end_ymd):
        if mkt == fut_mkt:
            assert end_ymd == "20261214"
            return ok(
                [
                    NS(
                        date="2026/12/14",
                        symbol="TMF",
                        expiry_date="202612",
                        buy_sell=buy_val,
                        filled_no="df1",
                        order_no="dA1",
                        filled_lots=1,
                        filled_price=Decimal("37142"),
                        order_type=new_type,
                        filled_time="12:55:50.000",
                    )
                ]
            )
        if mkt == fut_night_mkt:
            assert end_ymd == "20261215"
            return ok(
                [
                    NS(
                        date="2026/12/15",
                        symbol="TMF",
                        expiry_date="202612",
                        buy_sell=sell_val,
                        filled_no="nf1",
                        order_no="nA1",
                        filled_lots=1,
                        filled_price=Decimal("37200"),
                        order_type=close_type,
                        filled_time="20:30:00.000",
                    )
                ]
            )
        return fail("查無資料")

    broker.sdk.futopt.filled_history.side_effect = night_aware_filled
    broker.sdk.futopt_accounting.close_position_record.return_value = ok(
        [
            NS(
                date="2026/12/15",
                symbol="TMF",
                expiry_date="202612",
                buy_sell=sell_val,
                price=Decimal("37200"),
                orig_lots=1,
                transaction_fee=20.0,
                tax=5.0,
            )
        ]
    )

    service = TradeReviewService(
        broker,
        ChartAnalyzer(binary_finder=lambda _n, _e: None),
        TradeReviewStore(ResearchStore(tmp_path / "r_night.db")),
        clock=lambda: datetime(2026, 12, 14, 20, 50, tzinfo=TAIPEI),
    )
    snap = service.daily_summary(DailyTradeSummaryRequest(source="broker", include_market_context=False))
    assert any("2026-12-15" in w for w in snap["warnings"])
    assert len(snap["orders"]) == 2
    assert [f["date"] for f in snap["fills"]] == ["2026-12-14", "2026-12-15"]
    assert snap["metrics"]["round_trip_count"] == 1
    assert snap["round_trips"][0]["entry_at"] == "2026-12-14 日盤 12:55:50.000"
    assert snap["round_trips"][0]["exit_at"] == "2026-12-15 夜盤 20:30:00.000"
    # (37200 - 37142) * 1 * 10 = 580
    assert snap["round_trips"][0]["estimated_gross_pnl"] == 580.0
    assert snap["metrics"]["total_fee"] == 20.0

    # Graceful fallback if broker rejects 20261215 end date
    def reject_20261215(_acct, mkt, _start, end_ymd):
        if end_ymd == "20261215":
            return fail("查詢日期錯誤")
        if mkt == fut_mkt:
            return ok(
                [
                    NS(
                        date="2026/12/14",
                        symbol="TMF",
                        expiry_date="202612",
                        buy_sell=buy_val,
                        filled_no="df1",
                        order_no="dA1",
                        filled_lots=1,
                        filled_price=Decimal("37142"),
                        order_type=new_type,
                        filled_time="12:55:50.000",
                    )
                ]
            )
        return fail("查無資料")

    broker.sdk.futopt.filled_history.side_effect = reject_20261215
    broker.sdk.futopt_accounting.close_position_record.side_effect = (
        lambda _a, _s, end_ymd: fail("日期錯誤") if end_ymd == "20261215" else ok([])
    )
    snap_fallback = service.daily_summary(
        DailyTradeSummaryRequest(source="broker", include_market_context=False, refresh=True)
    )
    assert snap_fallback["metrics"]["fill_count"] == 1
    assert snap_fallback["fills"][0]["date"] == "2026-12-14"


def test_match_futopt_range_pnl_orders_day_before_night_and_post_midnight_within_same_fubon_date(monkeypatch, tmp_path):
    # _actual_futopt_fill_date converts Mon-Fri Fubon afterhours post-midnight fills (<13:00) to D+1.
    assert _actual_futopt_fill_date(date(2026, 12, 14), "afterhours", "00:46:38.070") == date(2026, 12, 15)
    assert _actual_futopt_fill_date(date(2026, 12, 11), "afterhours", "02:01:36.130") == date(2026, 12, 12)
    assert _actual_futopt_fill_date(date(2026, 12, 14), "afterhours", "20:08:57.280") == date(2026, 12, 14)
    assert _actual_futopt_fill_date(date(2026, 12, 14), "regular", "09:00:00.000") == date(2026, 12, 14)
    assert _actual_futopt_fill_date(date(2026, 12, 12), "afterhours", "02:01:36.130") == date(2026, 12, 12)
    assert _actual_futopt_fill_date(date(2026, 12, 13), "afterhours", "02:00:00.000") == date(2026, 12, 13)
    assert _actual_futopt_fill_date(date(2026, 12, 14), "afterhours", "") == date(2026, 12, 14)
    assert _actual_futopt_fill_date(None, "afterhours", "00:46:38.070") is None

    # After rolling post-midnight night fills to their actual calendar date, fills order as:
    # 2026-12-14 day -> 2026-12-14 night evening -> 2026-12-15 night post-midnight -> 2026-12-15 day.
    fills = [
        {
            "id": "am-open",
            "account_key": "F:15000:611886",
            "date": "2026-12-15",
            "code": "TMFL6",
            "security_type": "FUT",
            "side": "Sell",
            "price": 37040.0,
            "quantity": 2.0,
            "unit": "口",
            "octype": "New",
            "session": "afterhours",
            "time": "00:46:38.070",
        },
        {
            "id": "am-close",
            "account_key": "F:15000:611886",
            "date": "2026-12-15",
            "code": "TMFL6",
            "security_type": "FUT",
            "side": "Buy",
            "price": 36660.0,
            "quantity": 2.0,
            "unit": "口",
            "octype": "Cover",
            "session": "afterhours",
            "time": "01:17:44.950",
        },
        {
            "id": "day-open",
            "account_key": "F:15000:611886",
            "date": "2026-12-14",
            "code": "TMFL6",
            "security_type": "FUT",
            "side": "Buy",
            "price": 37180.0,
            "quantity": 1.0,
            "unit": "口",
            "octype": "New",
            "session": "regular",
            "time": "11:57:21.000",
        },
        {
            "id": "night-close-day",
            "account_key": "F:15000:611886",
            "date": "2026-12-14",
            "code": "TMFL6",
            "security_type": "FUT",
            "side": "Sell",
            "price": 37280.0,
            "quantity": 1.0,
            "unit": "口",
            "octype": "Cover",
            "session": "afterhours",
            "time": "20:30:00.000",
        },
        {
            "id": "pm-open",
            "account_key": "F:15000:611886",
            "date": "2026-12-14",
            "code": "TMFL6",
            "security_type": "FUT",
            "side": "Buy",
            "price": 37550.0,
            "quantity": 2.0,
            "unit": "口",
            "octype": "New",
            "session": "afterhours",
            "time": "22:56:12.830",
        },
        {
            "id": "pm-close-am",
            "account_key": "F:15000:611886",
            "date": "2026-12-15",
            "code": "TMFL6",
            "security_type": "FUT",
            "side": "Sell",
            "price": 37320.0,
            "quantity": 2.0,
            "unit": "口",
            "octype": "Cover",
            "session": "afterhours",
            "time": "00:26:19.260",
        },
        {
            "id": "tue-day-open",
            "account_key": "F:15000:611886",
            "date": "2026-12-15",
            "code": "TMFL6",
            "security_type": "FUT",
            "side": "Buy",
            "price": 36700.0,
            "quantity": 1.0,
            "unit": "口",
            "octype": "New",
            "session": "regular",
            "time": "09:00:00.000",
        },
        {
            "id": "tue-day-close",
            "account_key": "F:15000:611886",
            "date": "2026-12-15",
            "code": "TMFL6",
            "security_type": "FUT",
            "side": "Sell",
            "price": 36750.0,
            "quantity": 1.0,
            "unit": "口",
            "octype": "Cover",
            "session": "regular",
            "time": "09:15:00.000",
        },
    ]
    summary, rows = match_futopt_range_pnl(fills, [], {})
    assert summary["round_trip_count"] == 4
    assert summary["unmatched_close_lots"] == 0
    assert summary["unmatched_open_lots"] == 0
    assert [r["date"] for r in rows] == ["2026-12-14", "2026-12-15", "2026-12-15", "2026-12-15"]
    assert [r["direction"] for r in rows] == ["做多", "做多", "做空", "做多"]
    assert [r["entry_at"] for r in rows] == [
        "2026-12-14 日盤 11:57:21.000",
        "2026-12-14 夜盤 22:56:12.830",
        "2026-12-15 夜盤 00:46:38.070",
        "2026-12-15 日盤 09:00:00.000",
    ]
    assert [r["exit_at"] for r in rows] == [
        "2026-12-14 夜盤 20:30:00.000",
        "2026-12-15 夜盤 00:26:19.260",
        "2026-12-15 夜盤 01:17:44.950",
        "2026-12-15 日盤 09:15:00.000",
    ]
    # Crossing midnight 22:56:12 -> 00:26:19 = 90.1 min; 00:46:38 -> 01:17:44 = 31.1 min
    rts, unmatched = _compute_round_trips(
        fills, {}, pnl_basis="intraday_fifo_estimate", sort_key=_multi_day_sort_key
    )
    assert unmatched == 0
    assert rts[1]["holding_minutes"] == 90.1
    assert rts[2]["holding_minutes"] == 31.1
    # +1000 - 4600 + 7600 + 500 = 4500
    assert [r["estimated_gross_pnl"] for r in rows] == [1000.0, -4600.0, 7600.0, 500.0]
    assert summary["matched_gross_pnl"] == 4500.0

    # Normalization keeps night fills by when they happened, rolling post-midnight rows to D+1.
    broker, _ = _build_paper_broker_with_readonly_sdk(monkeypatch)
    service = TradeReviewService(
        broker,
        ChartAnalyzer(binary_finder=lambda _n, _e: None),
        TradeReviewStore(ResearchStore(tmp_path / "r_norm.db")),
    )
    acct = {"account_type": "F", "account_key": "F:9800:SECRET_FUT_991122", "anonymized_label": "期權帳戶 #1"}
    norm_fills = service._normalize_broker_fills(
        [
            {
                "date": "2026/12/14",
                "symbol": "TMF",
                "expiry_date": "202612",
                "buy_sell": "Buy",
                "filled_no": "f-pm",
                "order_no": "o-pm",
                "filled_lots": 1,
                "filled_price": 37155,
                "order_type": "New",
                "filled_time": "20:08:57.280",
            },
            {
                "date": "2026/12/14",
                "symbol": "TMF",
                "expiry_date": "202612",
                "buy_sell": "Sell",
                "filled_no": "f-am",
                "order_no": "o-am",
                "filled_lots": 2,
                "filled_price": 37040,
                "order_type": "New",
                "filled_time": "00:46:38.070",
            },
        ],
        acct,
        date(2026, 12, 14),
        market_type_name="FutureNight",
        allowed_dates={date(2026, 12, 14)},
    )
    # A day keeps night fills by when they happened: 00:46 on the 12/14-stamped session is 12/15.
    assert [f["date"] for f in norm_fills] == ["2026-12-14"]
    norm_next = service._normalize_broker_fills(
        [
            {
                "date": "2026/12/14",
                "symbol": "TMF",
                "expiry_date": "202612",
                "buy_sell": "Buy",
                "filled_no": "f-pm",
                "order_no": "o-pm",
                "filled_lots": 1,
                "filled_price": 37155,
                "order_type": "New",
                "filled_time": "20:08:57.280",
            },
            {
                "date": "2026/12/14",
                "symbol": "TMF",
                "expiry_date": "202612",
                "buy_sell": "Sell",
                "filled_no": "f-am",
                "order_no": "o-am",
                "filled_lots": 2,
                "filled_price": 37040,
                "order_type": "New",
                "filled_time": "00:46:38.070",
            },
        ],
        acct,
        date(2026, 12, 15),
        market_type_name="FutureNight",
        allowed_dates={date(2026, 12, 15)},
    )
    assert [(f["date"], f["time"]) for f in norm_next] == [("2026-12-15", "00:46:38.070")]

    norm_orders = service._normalize_broker_orders(
        [
            {
                "date": "2026/12/14",
                "seq_no": "s-pm",
                "order_no": "o-pm",
                "symbol": "TMF",
                "expiry_date": "202612",
                "buy_sell": "Buy",
                "price": 37155,
                "lot": 1,
                "filled_lot": 1,
                "status": 50,
                "market_type": "FutureNight",
                "last_time": "20:08:57.280",
            },
            {
                "date": "2026/12/14",
                "seq_no": "s-am",
                "order_no": "o-am",
                "symbol": "TMF",
                "expiry_date": "202612",
                "buy_sell": "Sell",
                "price": 37040,
                "lot": 2,
                "filled_lot": 2,
                "status": 50,
                "market_type": "FutureNight",
                "last_time": "00:46:38.070",
            },
        ],
        acct,
        date(2026, 12, 14),
        allowed_dates={date(2026, 12, 14)},
    )
    assert [o["date"] for o in norm_orders] == ["2026-12-14", "2026-12-15"]


@pytest.mark.parametrize("target,status,warned", [
    (date(2026, 12, 14), "empty", False),
    (date(2026, 12, 13), "empty", False),
    (date(2026, 12, 12), "unavailable", True),
])
def test_empty_futopt_fills_older_than_documented_window_are_not_reported_as_no_trades(
    monkeypatch, tmp_path, target, status, warned
):
    broker, _ = _build_paper_broker_with_readonly_sdk(monkeypatch)
    broker.sdk.futopt.filled_history = Mock(return_value=ok([]))
    service = TradeReviewService(
        broker, ChartAnalyzer(binary_finder=lambda _n, _e: None),
        TradeReviewStore(ResearchStore(tmp_path / "r.db")), clock=lambda: NOW_AT,
    )
    snap = service.daily_summary(
        DailyTradeSummaryRequest(date=target, source="broker", include_market_context=False)
    )
    assert snap["section_status"]["F:9800:SECRET_FUT_991122:fills"] == status
    assert any("期權成交明細僅可查最近兩日" in w for w in snap["warnings"]) is warned


@pytest.mark.parametrize("refresh", [False, True])
def test_broker_summary_with_per_product_fees_is_cacheable(monkeypatch, tmp_path, refresh):
    # 前端每次 broker 檢討都帶 fee_index_per_lot；成本設定是快取鍵的一部分，必須可雜湊
    broker, _ = _build_paper_broker_with_readonly_sdk(monkeypatch)
    analyzer = ChartAnalyzer(binary_finder=lambda _n, _e: None)
    service = TradeReviewService(broker, analyzer, TradeReviewStore(ResearchStore(tmp_path / "r.db")), clock=lambda: NOW_AT)
    req = DailyTradeSummaryRequest(source="broker", include_market_context=False, refresh=refresh,
                                   fee_per_lot=28, fee_micro_per_lot=24, fee_stock_per_lot=40, tax_rate_pct=0.002,
                                   fee_index_per_lot={"TXF": 30, "MXF": 28, "TMF": 24})
    first = service.daily_summary(req)
    again = service.daily_summary(req)
    assert first["metrics"]["total_fee"] == again["metrics"]["total_fee"]
    tmf = [rt for rt in first["round_trips"] if str(rt.get("code", "")).startswith("TMF")]
    assert tmf and all(rt["fee"] == 24 * rt["quantity"] for rt in tmf)


def _bar(at: datetime, o: float, h: float, low: float, c: float) -> dict:
    return {"dt": at, "ts": at.timestamp(), "open": o, "high": h, "low": low, "close": c}


def _at(hh: int, mm: int, day: int = 14) -> datetime:
    return datetime(2026, 12, day, hh, mm, tzinfo=TAIPEI)


def test_intraday_position_ignores_highs_and_lows_after_the_fill():
    # 開 100；09:00 前最高 120；成交後才漲到 200。整天算位階會被 200 拉低，當下位階只看 100–120
    bars = [
        _bar(_at(8, 50), 100, 110, 95, 108),
        _bar(_at(8, 55), 108, 120, 105, 118),
        _bar(_at(9, 0), 118, 119, 112, 115),
        _bar(_at(9, 5), 115, 200, 114, 190),
    ]
    pos = _intraday_position_at_fill(bars, _at(9, 1), 118.0)
    assert pos == {"range_pct": 92.0, "session_open": 100, "vs_open": 18.0}


def test_intraday_position_counts_the_fill_price_as_a_new_extreme():
    bars = [_bar(_at(8, 50), 100, 110, 95, 108), _bar(_at(8, 55), 108, 112, 104, 110)]
    # 成交在 08:52（第二根還沒收完）且創新低 90：位階 0%
    pos = _intraday_position_at_fill(bars, _at(8, 52), 90.0)
    assert pos is not None and pos["range_pct"] == 0.0
    assert pos["vs_open"] == -10.0


def test_intraday_position_uses_only_the_fill_session():
    # 前一天夜盤（含凌晨）價格遠高，不能算進日盤的高低
    night = [_bar(_at(15, 5, 13), 300, 310, 290, 305), _bar(_at(15, 10, 13), 305, 320, 300, 310)]
    day = [_bar(_at(8, 50), 100, 110, 95, 108), _bar(_at(8, 55), 108, 120, 105, 118)]
    pos = _intraday_position_at_fill(night + day, _at(8, 57), 110.0)
    assert pos is not None
    assert pos["session_open"] == 100
    assert pos["range_pct"] == 60.0  # (110-95)/(120-95)
    # 夜盤成交只看夜盤
    night_pos = _intraday_position_at_fill(night + day, _at(15, 7, 13), 305.0)
    assert night_pos is not None and night_pos["session_open"] == 300


def test_intraday_position_none_outside_any_session_or_flat_range():
    bars = [_bar(_at(8, 50), 100, 100, 100, 100)]
    assert _intraday_position_at_fill(bars, _at(8, 50), 100.0) is None
    assert _intraday_position_at_fill(bars, _at(14, 0), 100.0) is None
    # 股票盤後定價時段不算盤中
    stk = [_bar(_at(9, 5), 50, 52, 49, 51)]
    assert _intraday_position_at_fill(stk, _at(14, 10), 51.0, "STK") is None
    assert _intraday_position_at_fill(stk, _at(9, 7), 51.0, "STK") is not None


def test_intraday_position_keeps_the_session_through_long_no_trade_gaps():
    # 冷門商品 09:00–09:40 有成交、之後 40 分鐘沒有：空 K 不在資料裡，仍要算同一盤
    bars = [
        _bar(_at(9, 5), 50.0, 52.0, 49.0, 51.0),
        _bar(_at(9, 40), 51.0, 53.0, 50.5, 52.0),
        _bar(_at(10, 20), 51.0, 51.5, 50.8, 51.2),
    ]
    pos = _intraday_position_at_fill(bars, _at(10, 17), 51.0, "STK")
    assert pos is not None
    assert pos["session_open"] == 50.0
    assert pos["range_pct"] == 50.0  # (51-49)/(53-49)


def test_intraday_position_night_session_spans_midnight():
    night = [
        _bar(_at(15, 5, 13), 300, 310, 290, 305),
        _bar(_at(23, 0, 13), 305, 330, 300, 320),
        _bar(_at(0, 35), 320, 325, 315, 318),
    ]
    pos = _intraday_position_at_fill(night, _at(0, 40), 320.0)
    assert pos is not None
    assert pos["session_open"] == 300
    assert pos["range_pct"] == 75.0  # (320-290)/(330-290)
    assert _intraday_position_at_fill([], _at(9, 0), 100.0) is None


def test_fill_datetime_from_date_and_time():
    at = _fill_datetime({"date": "2026-12-15", "time": "00:30:15"}, date(2026, 12, 14))
    assert at == datetime(2026, 12, 15, 0, 30, 15, tzinfo=TAIPEI)
    assert _fill_datetime({"time": ""}, date(2026, 12, 14)) is None


def test_follow_up_questions_reuse_stored_context_and_persist(monkeypatch, tmp_path):
    broker, write_guard = _build_paper_broker_with_readonly_sdk(monkeypatch)
    analyzer = ChartAnalyzer(binary_finder=lambda _n, _e: None)
    calls: list[dict] = []
    replies = iter([
        "```json\n" + json.dumps({"grade": "B", "verdict": "穩健", "action_items": ["位階過高不追空"]}, ensure_ascii=False) + "\n```",
        "09:00 那筆位階 **85%**，屬於追高。",
        "第二題的答案。",
        "第三題的答案。",
    ])

    async def fake_run(**kwargs):
        calls.append(kwargs)
        return {"provider": "claude", "provider_label": "Claude CLI", "model": "m", "duration_seconds": 1.0,
                "usage": None, "raw_text": next(replies)}

    monkeypatch.setattr(analyzer, "run_text_prompt", fake_run)
    research = ResearchStore(tmp_path / "research.db")
    store = TradeReviewStore(research)
    service = TradeReviewService(broker, analyzer, store, clock=lambda: NOW_AT)
    app = create_app(
        Config(mode="demo"),
        research_store=research,
        passkey_store=PasskeyStore(tmp_path / "passkeys.db"),
        chart_analyzer=analyzer,
        trade_reviewer=service,
    )

    with TestClient(app) as client:
        ask_url = "/api/v1/ai/trade-reviews/{}/ask"
        assert client.post(ask_url.format("abcd12345"), json={"question": "x"}).status_code == 401
        auth = {"Authorization": f"Bearer {app.state.session.issue()}"}

        created = client.post("/api/v1/ai/trade-review", headers=auth, json={"source": "broker", "provider": "claude"}).json()
        # 送給 AI 的交易資料存在紀錄裡，但不回給前端
        assert "context_prompt" not in created
        assert created["can_follow_up"] is True and created["followups"] == []
        review_prompt = calls[0]["user_prompt"]

        res = client.post(ask_url.format(created["id"]), headers=auth, json={"question": "  09:00 那筆算追高嗎？ ", "provider": "claude"})
        assert res.status_code == 200, res.text
        body = res.json()
        assert "context_prompt" not in body
        assert [f["question"] for f in body["followups"]] == ["09:00 那筆算追高嗎？"]
        assert "**85%**" in body["followups"][0]["answer"]
        # 追問沿用同一份交易資料與先前的檢討，且不要求 JSON
        assert review_prompt in calls[1]["user_prompt"]
        assert "位階過高不追空" in calls[1]["user_prompt"]
        assert calls[1]["user_prompt"].endswith("09:00 那筆算追高嗎？")
        assert "不要輸出 JSON" in calls[1]["system_prompt"]

        client.post(ask_url.format(created["id"]), headers=auth, json={"question": "第二題"})
        # 第二輪帶入第一輪問答
        assert "問：09:00 那筆算追高嗎？" in calls[2]["user_prompt"]
        listed = client.get("/api/v1/ai/trade-reviews", headers=auth).json()
        assert [f["question"] for f in listed[0]["followups"]] == ["09:00 那筆算追高嗎？", "第二題"]
        assert "context_prompt" not in listed[0]

        # 問題裡的真實帳號送出前遮掉，存下來的也是遮過的
        client.post(ask_url.format(created["id"]), headers=auth, json={"question": "SECRET_FUT_991122 這個帳戶呢？"})
        assert "SECRET_FUT_991122" not in calls[3]["user_prompt"]
        stored = store.get(created["id"])
        assert stored["followups"][-1]["question"] == "[ACCOUNT] 這個帳戶呢？"

        assert client.post(ask_url.format("missing12345"), headers=auth, json={"question": "x"}).status_code == 404
        assert client.post(ask_url.format(created["id"]), headers=auth, json={"question": "   "}).status_code in (400, 422)

    # 沒存交易資料的舊紀錄不能追問
    store.save({"id": "legacy12345", "date": "2026-12-14", "source": "broker", "account_scope": "all",
                "focus": "comprehensive", "generated_at": NOW_AT.isoformat(), "review": None, "analysis": "舊"})
    with pytest.raises(TradeReviewError) as exc:
        asyncio.run(service.follow_up("legacy12345", TradeReviewFollowUpRequest(question="x")))
    assert exc.value.status_code == 409
    write_guard.assert_not_called()


def test_follow_up_prompt_trims_old_rounds_and_long_answers():
    record = {
        "context_prompt": "資料",
        "review": None,
        "analysis": "檢討",
        "followups": [{"question": f"Q{i}", "answer": "A" * 5000 if i == 9 else f"A{i}"} for i in range(10)],
    }
    _, user = build_follow_up_prompt(record, "新問題")
    assert "問：Q3" not in user and "問：Q4" in user
    assert "…（以下省略）" in user
