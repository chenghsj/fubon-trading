from bisect import bisect_left
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
import json
import math
import threading
from time import sleep
from types import SimpleNamespace as NS

from fastapi.testclient import TestClient
import pytest

from fubon_bridge import chart_analysis_outcomes as co
from fubon_bridge.app import create_app
from fubon_bridge.broker import Broker
from fubon_bridge.chart_analysis_store import ChartAnalysisRecordCreate, ChartAnalysisStore
from fubon_bridge.config import Config
from fubon_bridge.mapping import TAIPEI
from fubon_bridge.passkeys import PasskeyStore
from fubon_bridge.research import ResearchStore


def at(text: str) -> datetime:
    return datetime.fromisoformat(text).replace(tzinfo=TAIPEI)


def rows_from(start: str, prices, session: str = "regular") -> list[dict]:
    """Consecutive one-minute rows; a price is a flat bar, a tuple is (open, high, low, close)."""
    begin = at(start)
    rows = []
    for index, price in enumerate(prices):
        o, h, l, c = price if isinstance(price, tuple) else (price,) * 4
        rows.append(dict(time=(begin + timedelta(minutes=index)).isoformat(),
                         open=o, high=h, low=l, close=c, session=session))
    return rows


def summary(*, long_target="上看 1,010", short_target="下看 990", levels=None):
    return {
        "bias": "bullish",
        "direction": "偏多",
        "long_plan": "- 等待：回測",
        "short_plan": "- 觀望：無",
        "long_target": long_target,
        "short_target": short_target,
        "levels": levels if levels is not None else [
            {"kind": "invalidation", "price": 990, "side": "long", "label": "收盤跌破"},
            {"kind": "invalidation", "price": 1010, "side": "short", "label": "收盤站上"},
        ],
    }


def job(start="2026-12-21T09:00:30", minutes=3, kind="FUT", day_only=False, **summary_kwargs):
    begin = at(start)
    return {
        "id": "a1",
        "kind": kind,
        "code": "TMFA7",
        "minutes": minutes,
        "start": begin,
        "day_only": day_only,
        "summary": summary(**summary_kwargs),
        "first": begin.date(),
        "last": begin.date() + timedelta(days=13),
    }


LATER = at("2026-12-22T12:00")


# --- target and stop parsing -------------------------------------------------

@pytest.mark.parametrize(("text", "side", "entry", "expected"), [
    ("站穩 21,240 後先看 21,310，再看 21,385。", "long", 21220, 21310),
    ("站穩 21,480 才看 21,905.25。", "long", 21150, 21905.25),
    ("守穩 **22,615** 之上，挑戰前高 **22,790**。", "long", 22680, 22790),
    ("確認受阻 22,560 之下，下看 22,470。", "short", 22530, 22470),
    ("破 20,860 下看 20,770 至 20,655。", "short", 20880, 20770),
    ("收破 20,940 後看 20,815，量縮則觀望", "short", 21010, 20815),
    ("站穩 21,075 上看 21,160 至 21,230。", "long", 21010, 21160),
    ("**22,105–22,140** 多方 OB，若 **22,230** 收盤壓回才成立", "short", 22190, 22140),
    ("若 4h 收回 22,480 下方，先看 22,395", "short", 22440, 22395),
    ("先看 21,618.5（0.618），站穩後看 21,700；前提是收破 21,540 以上。", "long", 21500, 21618.5),
    ("15m 收盤站上 1,020 後，以 1.5 ATR 估上看 1,040", "long", 1000, 1040),
    ("10:30 前站穩 1,005，上看 1,012", "long", 1000, 1012),
    # The level to clear can also come before its verb.
    ("21,240 站穩後上看 21,310", "long", 21220, 21310),
    ("36,000 失守後下看 35,800", "short", 36100, 35800),
    ("36,000 跌破後看 35,800", "short", 36100, 35800),
    ("上看 21,310 突破再看 21,385", "long", 21220, 21310),  # a target word leads it
    ("22,105〜22,140 多方 OB", "short", 22190, 22140),
    ("22,105−22,140", "short", 22190, 22140),
    ("目標:21,310", "long", 21220, 21310),
    ("TP:21,310", "long", 21220, 21310),
    ("13：45 前下看 13.9", "short", 14.5, 13.9),
    # 分批、分水嶺 and 根據 are words after a price; 分鐘 and 根 after a count are units.
    ("上看 21,310 分批停利，21,385 出清", "long", 21220, 21310),
    ("下看 20,800 分批回補", "short", 20900, 20800),
    ("上看 21,310 分水嶺，再看 21,385", "long", 21220, 21310),
    ("21,310 根據前高估算", "long", 21220, 21310),
    ("20 分鐘內上看 19.5", "long", 18, 19.5),
    ("20 根內上看 19.5", "long", 18, 19.5),
])
def test_parse_target_skips_premises_units_and_wrong_side(text, side, entry, expected):
    assert co.parse_target(text, side, entry) == expected


@pytest.mark.parametrize(("text", "side", "entry"), [
    ("21,830（空方 OB 下緣），多方 FVG 守住才有效", "long", 21900),  # already below the entry
    ("跌破 20,950 才看續跌；下方沒有明確支撐。", "short", 20990),  # only a premise
    ("站穩並收上 21,560 後，看 21,700–21,745 壓力區", "long", 21720),  # entry inside the zone
    ("", "long", 1000),
    (None, "short", 1000),
    ("上看 1,400", "long", 1000),  # more than 25% away is not a price on this chart
    ("21,480 突破後，以 21,410 回踩不破視為轉強", "long", 21420),  # a trigger, then support
    ("20 日均線附近再看", "long", 18),
    ("站上 MA20 後續強", "long", 18),
])
def test_parse_target_returns_none_without_a_usable_price(text, side, entry):
    assert co.parse_target(text, side, entry) is None


def test_pick_stop_takes_the_nearest_invalidation_on_the_right_side():
    levels = [
        {"kind": "invalidation", "price": 980, "side": "long"},
        {"kind": "invalidation", "price": 990, "side": "long"},
        {"kind": "invalidation", "price": 1020, "side": "short"},
        {"kind": "support", "price": 995, "upper": 998},
        {"kind": "invalidation", "price": True, "side": "short"},
    ]
    assert co.pick_stop(levels, "long", 1000) == (990, None)
    assert co.pick_stop(levels, "short", 1000) == (1020, None)
    assert co.pick_stop(levels, "short", 1030) == (None, "進場時已越過失效價")
    assert co.pick_stop([], "long", 1000) == (None, "缺失效價")
    # A stop right at the entry is kept, then refused as too close when grading.
    assert co.pick_stop([{"kind": "invalidation", "price": 1000, "side": "long"}], "long", 1000) == (1000, None)
    assert co.pick_stop(None, "long", 1000) == (None, "缺失效價")


# --- grading -------------------------------------------------------------------

def test_long_target_touch_fills_at_target_and_entry_is_the_next_bar_open():
    rows = rows_from("2026-12-21T09:00", [1003, (1000, 1004, 999, 1003), (1003, 1012, 1002, 1008)])
    out = co.grade(job(), co.parse_bars(rows, day_only=False), now=LATER, data_complete=False)
    assert out["entry"] == 1000 and out["entry_time"].startswith("2026-12-21T09:01")
    assert (out["long"]["result"], out["long"]["exit"], out["long"]["r"]) == ("target", 1010, 1.0)
    assert out["long"]["exit_time"].startswith("2026-12-21T09:02")


def test_a_gap_through_the_target_fills_at_the_open():
    rows = rows_from("2026-12-21T09:01", [1000, (1015, 1016, 1014, 1015)])
    out = co.grade(job(), co.parse_bars(rows, day_only=False), now=LATER, data_complete=False)
    assert (out["long"]["result"], out["long"]["exit"], out["long"]["r"]) == ("target", 1015, 1.5)


def test_a_wick_past_the_stop_is_not_a_stop_only_an_interval_close_is():
    # 3m bars count from 08:45: 09:00–09:02 closes at the 09:02 bar, 09:03–09:05 at 09:05.
    rows = rows_from("2026-12-21T09:01", [
        1000, (1000, 1001, 985, 995),  # wick below 990, closes above
        996, 994, (994, 995, 987, 988),  # the 09:05 close is below 990
    ])
    out = co.grade(job(), co.parse_bars(rows, day_only=False), now=LATER, data_complete=False)
    assert (out["long"]["result"], out["long"]["exit"], out["long"]["r"]) == ("stop", 988, -1.2)
    assert out["long"]["exit_time"].startswith("2026-12-21T09:05")
    # The short side's stop is 1010; nothing closed above it and 990 was touched by the wick.
    assert out["short"]["result"] == "target" and out["short"]["exit"] == 990


def test_an_open_trade_is_marked_to_market_at_the_twentieth_interval_close():
    rows = rows_from("2026-12-21T09:01", [(1000, 1001, 1000, 1001)] + [1001] * 119)
    out = co.grade(job(), co.parse_bars(rows, day_only=False), now=LATER, data_complete=False)
    assert out["status"] == "final"
    assert (out["long"]["result"], out["long"]["exit"], out["long"]["r"]) == ("open", 1001, 0.1)
    # The entry's own 3m bar counts as the first; the twentieth closes at 09:59.
    assert out["long"]["exit_time"].startswith("2026-12-21T09:59")
    assert (out["short"]["result"], out["short"]["r"]) == ("open", -0.1)


def test_the_closing_print_joins_the_last_bar_of_the_session():
    # 15m: 13:30–13:44 plus the 13:45 print form the session's last bar.
    rows = rows_from("2026-12-21T13:31", [1000] + [1000] * 12 + [(1000, 1000, 985, 985), (985, 996, 985, 995)])
    out = co.grade(job("2026-12-21T13:30:30", minutes=15, short_target="下看 970"),
                   co.parse_bars(rows, day_only=False), now=LATER, data_complete=False)
    # The 13:44 close (985) is not a bar close; the 13:45 print (995) is, and it holds 990.
    assert out["long"]["result"] == "pending"
    assert out["status"] == "pending"


def test_pending_until_no_more_data_then_closed_at_the_last_bar():
    rows = rows_from("2026-12-21T09:01", [1000, 1002, 1003])
    bars = co.parse_bars(rows, day_only=False)
    now = at("2026-12-21T09:04")
    pending = co.grade(job(), bars, now=now, data_complete=False)
    assert pending["status"] == "pending"
    assert pending["long"]["result"] == "pending" and pending["long"]["r"] == 0.3
    final = co.grade(job(), bars, now=now, data_complete=True)
    assert final["status"] == "final"
    assert final["reason"] == "資料不足 20 根，以最後一根收盤計"
    assert (final["long"]["result"], final["long"]["exit"]) == ("open", 1003)


def test_no_bars_after_the_analysis():
    rows = rows_from("2026-12-21T08:50", [1000, 1001])
    bars = co.parse_bars(rows, day_only=False)
    assert co.grade(job(), bars, now=LATER, data_complete=False)["status"] == "pending"
    done = co.grade(job(), bars, now=LATER, data_complete=True)
    assert (done["status"], done["reason"]) == ("ungraded", "分析之後沒有行情資料")


def test_sides_without_usable_prices_are_skipped():
    rows = rows_from("2026-12-21T09:01", [1000] * 5)
    bars = co.parse_bars(rows, day_only=False)
    out = co.grade(job(long_target="", short_target="下看 990"), bars, now=LATER, data_complete=False)
    assert out["long"] == {"result": "skip", "reason": "缺目標價", "target": None, "stop": 990,
                           "exit": None, "exit_time": None, "r": None}
    close = [{"kind": "invalidation", "price": 999.9, "side": "long", "label": "x"}]
    tight = co.grade(job(levels=close), bars, now=LATER, data_complete=False)
    assert tight["long"]["reason"] == "停損距離太近"
    assert tight["short"]["reason"] == "缺失效價"
    assert (tight["status"], tight["reason"]) == ("ungraded", "多空兩邊都缺可用的目標價或失效價")
    at_entry = [{"kind": "invalidation", "price": 1000, "side": "long", "label": "x"}]
    assert co.grade(job(levels=at_entry), bars, now=LATER, data_complete=False)["long"]["reason"] == "停損距離太近"


def test_day_only_charts_ignore_the_night_session():
    day = rows_from("2026-12-21T13:40", [1000] * 6)
    night = rows_from("2026-12-21T15:00", [(1000, 1020, 1000, 1020)], session="afterhours")
    assert len(co.parse_bars(day + night, day_only=True)) == 6
    assert len(co.parse_bars(day + night, day_only=False)) == 7
    full = co.grade(job("2026-12-21T13:40:30"), co.parse_bars(day + night, day_only=False), now=LATER, data_complete=False)
    assert full["long"]["result"] == "target"


def test_parse_bars_drops_malformed_rows():
    rows = rows_from("2026-12-21T09:00", [1000, 1001]) + [
        dict(time="2026-12-21T09:05:00", open=1, high=1, low=1, close=1),  # no timezone
        dict(time="2026-12-21T09:06:00+08:00", open=1000, high=999, low=998, close=1000),  # high below open
        dict(time="2026-12-21T09:07:00+08:00", open=None, high=1, low=1, close=1),
        dict(open=1, high=1, low=1, close=1),
    ]
    assert [bar["close"] for bar in co.parse_bars(rows, day_only=False)] == [1000, 1001]


def test_closing_flags_wait_for_the_interval_to_end():
    bars = co.parse_bars(rows_from("2026-12-21T09:00", [1000, 1000]), day_only=False)
    # 09:00–09:02 is one 3m bar: over at 09:03, plus the grace for its last minute to arrive.
    assert co.closing_flags(bars, "FUT", 3, at("2026-12-21T09:04:59"), 0, 10) == [False, False]
    assert co.closing_flags(bars, "FUT", 3, at("2026-12-21T09:05"), 0, 10) == [False, True]
    # A quiet market does not end the bar: 08:45–09:45 is still open at 09:40.
    assert co.closing_flags(bars, "FUT", 60, at("2026-12-21T09:40"), 0, 10) == [False, False]


def test_a_thin_stock_going_quiet_does_not_close_the_bar_early():
    # Trades 10:00–10:05 and then none: the 10:00–11:00 bar is still open at 10:40.
    rows = rows_from("2026-12-21T10:00", [1000, 998, 995, 992, 991, (991, 991, 985, 985)])
    bars = co.parse_bars(rows, day_only=True)
    stock = job("2026-12-21T09:59:30", minutes=60, kind="STK", day_only=True)
    assert co.grade(stock, bars, now=at("2026-12-21T10:40"), data_complete=False)["long"]["result"] == "pending"
    late = co.grade(stock, bars, now=at("2026-12-21T11:02"), data_complete=False)
    assert (late["long"]["result"], late["long"]["exit"]) == ("stop", 985)


def test_the_last_bar_of_a_session_ends_with_the_session():
    # 60m stock bars: 13:00–13:30 with its 13:30 print is over at 13:31, not 14:00.
    bars = co.parse_bars(rows_from("2026-12-21T13:20", [1000] * 5) + rows_from("2026-12-21T13:30", [1000]),
                         day_only=True)
    assert co.closing_flags(bars, "STK", 60, at("2026-12-21T13:32:59"), 0, 10)[-1] is False
    assert co.closing_flags(bars, "STK", 60, at("2026-12-21T13:33"), 0, 10)[-1] is True


@pytest.mark.parametrize(("row", "reason"), [
    ({"security_type": "OPT", "interval": "5m"}, "只評期貨與股票"),
    ({"security_type": "FUT", "interval": "1D"}, "日 K 以上不評分"),
    ({"security_type": "FUT", "interval": "5m", "historical_view": True}, "歷史區段的分析不評分"),
    ({"security_type": "STK", "interval": "5m", "summary": None}, "沒有摘要"),
    ({"security_type": "STK", "interval": "5m", "generated_at": "昨天"}, "分析時間格式錯誤"),
    ({"security_type": "STK", "interval": "5m", "generated_at": "9999-12-31T23:59:59+08:00"}, "分析時間格式錯誤"),
    ({"security_type": "FUT", "interval": "0m"}, "週期格式錯誤"),
])
def test_prepare_rejects_what_cannot_be_graded(row, reason):
    base = {"id": "r1", "symbol": "2330", "summary": summary(), "generated_at": "2026-12-21T09:00:00+08:00"}
    job_, outcome = co.prepare(base | row)
    assert job_ is None and (outcome["status"], outcome["reason"]) == ("ungraded", reason)


def test_prepare_sizes_the_window_by_interval_and_session():
    base = {"id": "r1", "symbol": "TMFA7", "summary": summary(), "generated_at": "2026-12-21T09:00:00+08:00"}
    fut, _ = co.prepare(base | {"security_type": "FUT", "interval": "3m"})
    assert (fut["first"], fut["last"], fut["day_only"]) == (date(2026, 12, 21), date(2027, 1, 3), False)
    day, _ = co.prepare(base | {"security_type": "FUT", "interval": "4h", "session_mode": "day"})
    assert day["day_only"] and (day["last"] - day["first"]).days == 34
    stock, _ = co.prepare(base | {"security_type": "STK", "interval": "4h"})
    assert (stock["last"] - stock["first"]).days == 37
    assert (fut["per_day"], day["per_day"], stock["per_day"]) == (1140, 300, 270)


# --- totals ----------------------------------------------------------------------

def _item(bias, long_, short_, *, status="final", focus="overview", provider="claude", interval="3m"):
    def side(result, r):
        return {"result": result, "r": r}
    return {"status": status, "bias": bias, "focus": focus, "provider": provider, "provider_label": "",
            "interval": interval, "long": side(*long_), "short": side(*short_)}


def test_summarize_splits_the_favoured_side_from_the_other():
    items = [
        _item("bullish", ("target", 2.0), ("stop", -1.0)),
        _item("bearish", ("open", 0.5), ("stop", -1.2), focus="entry_exit"),
        _item("neutral", ("stop", -1.0), ("skip", None)),
        _item("bullish", ("pending", 0.3), ("pending", -0.3), status="pending"),
        _item("bullish", ("skip", None), ("skip", None), status="ungraded"),
    ]
    totals = co.summarize(items)
    assert (totals["records"], totals["final"], totals["pending"], totals["ungraded"]) == (5, 3, 1, 1)
    assert totals["favored"] == {"n": 2, "target": 1, "stop": 1, "open": 0, "avg_r": 0.4, "sum_r": 0.8, "base": None}
    assert totals["opposite"] == {"n": 2, "target": 0, "stop": 1, "open": 1, "avg_r": -0.25, "sum_r": -0.5,
                                  "base": None}
    assert totals["long"]["n"] == 3 and totals["short"]["n"] == 2
    assert [(row["key"], row["n"]) for row in totals["by_focus"]] == [("entry_exit", 1), ("overview", 1)]
    assert totals["by_provider"] == [{"key": "claude", "n": 2, "target": 1, "stop": 1, "open": 0, "avg_r": 0.4,
                                      "sum_r": 0.8, "base": None}]
    empty = co.summarize([])
    assert empty["favored"] == {"n": 0, "target": 0, "stop": 0, "open": 0, "avg_r": None, "sum_r": 0, "base": None}


# --- scorecard over the store ---------------------------------------------------------

def _save(store, *, symbol="TMFA7", security_type="FUT", generated_at="2026-12-21T09:00:30+08:00", plan=None,
          **extra):
    body = ChartAnalysisRecordCreate(
        symbol=symbol, security_type=security_type, interval="3m", provider="claude",
        provider_label="Claude CLI", summary=plan or summary(), generated_at=generated_at, **extra,
    )
    return store.save_manual(body)["id"]


class FakeFetch:
    def __init__(self, rows=None, error=None):
        self.rows, self.error, self.calls = rows or [], error, []

    def __call__(self, kind, code, start, end):
        self.calls.append((kind, code, start, end))
        if self.error:
            raise self.error
        return self.rows


def test_scorecard_grades_once_and_keeps_final_grades(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    done = _save(store)
    later = _save(store, generated_at="2026-12-21T09:30:30+08:00")
    _save(store, symbol="TXO", security_type="OPT")
    # 09:02 reaches the long target and closes above the short stop; then back to 1000.
    rows = rows_from("2026-12-21T09:01", [1000, (1003, 1012, 1002, 1011)] + [1000] * 30)
    fetch = FakeFetch(rows)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T09:40"))
    first = card.build()
    # The grade reads from the analysis on; its baseline then reads the weeks before, once.
    assert fetch.calls == [("FUT", "TMFA7", "2026-12-21", "2026-12-21"), ("FUT", "TMFA7", "2026-11-16", "2026-12-21")]
    by_id = {item["id"]: item for item in first["items"]}
    assert by_id[done]["status"] == "final" and by_id[done]["long"]["result"] == "target"
    assert by_id[done]["provider_label"] == "Claude CLI"
    assert by_id[later]["status"] == "pending"
    assert first["summary"]["final"] == 1 and first["summary"]["ungraded"] == 1
    # Half an hour of Monday is too little to set the grade against; its baseline waits and says so.
    assert first["horizon_bars"] == co.HORIZON_BARS
    assert first["errors"] == ["TMFA7：分析之前的行情不夠，隨機對照還算不出來"] and _baselines(first) == (0, 0, 1)

    again = card.build()
    # The finished grade comes from the store; only the pending one reads bars again.
    assert len(fetch.calls) == 3 and fetch.calls[-1][2] == "2026-12-21"
    assert {item["id"]: item["status"] for item in again["items"]}[done] == "final"
    assert card.build(symbol="TXO")["items"][0]["reason"] == "只評期貨與股票"


def test_scorecard_regrades_when_the_method_changes(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store)
    fetch = FakeFetch(rows_from("2026-12-21T09:01", [1000, (1003, 1012, 1002, 1011)]))
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:00"))
    card.build()
    card.build()
    # One read to grade and one for the baseline; the second build reads nothing.
    assert len(fetch.calls) == 2
    monkeypatch.setattr(co, "METHOD_VERSION", co.METHOD_VERSION + 1)
    card.build()
    assert len(fetch.calls) == 4


@pytest.mark.parametrize(("error", "message"), [
    (ValueError("富邦尚未連線"), "TMFA7：富邦尚未連線"),
    (RuntimeError("sdk secret path"), "TMFA7：行情讀取失敗"),
    (json.JSONDecodeError("Expecting value", "<html>upstream</html>", 0), "TMFA7：行情讀取失敗"),
])
def test_scorecard_reports_fetch_errors_without_failing(tmp_path, error, message):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store)
    card = co.ChartAnalysisScorecard(store, FakeFetch(error=error), clock=lambda: at("2026-12-21T10:00"))
    result = card.build()
    assert result["errors"] == [message]
    assert result["items"][0]["status"] == "pending"
    assert result["items"][0]["reason"] == "行情讀取失敗，稍後再評"


def test_one_odd_record_does_not_fail_the_scorecard(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    odd = _save(store)
    real_prepare = co.prepare

    def prepare(row):
        if row["id"] == odd:
            raise RuntimeError("unexpected")
        return real_prepare(row)

    monkeypatch.setattr(co, "prepare", prepare)
    fine = _save(store, generated_at="2026-12-21T09:30:30+08:00")
    card = co.ChartAnalysisScorecard(store, FakeFetch(rows_from("2026-12-21T09:31", [1000])),
                                      clock=lambda: at("2026-12-21T09:40"))
    by_id = {item["id"]: item for item in card.build()["items"]}
    assert (by_id[odd]["status"], by_id[odd]["reason"]) == ("ungraded", "紀錄格式異常，無法評分")
    assert by_id[fine]["status"] == "pending"
    # Nothing is kept for it, so a fixed version grades it again.
    assert {row["id"]: row["outcome"] for row in store.scorecard_rows()}[odd] is None

    monkeypatch.setattr(co, "prepare", real_prepare)
    monkeypatch.setattr(co, "grade", lambda *args, **kwargs: 1 / 0)
    broken = {item["id"]: item for item in card.build()["items"]}
    assert (broken[odd]["status"], broken[odd]["reason"]) == ("pending", "評分時發生錯誤，稍後再評")


def test_a_manually_saved_analysis_of_an_older_stretch_is_not_graded(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, historical_view=True)
    fetch = FakeFetch(rows_from("2026-12-21T09:01", [1000]))
    result = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:00")).build()
    assert (result["items"][0]["status"], result["items"][0]["reason"]) == ("ungraded", "歷史區段的分析不評分")
    assert fetch.calls == []


def test_store_adds_the_outcome_column_to_an_existing_table(tmp_path):
    research = ResearchStore(tmp_path / "research.sqlite3")
    with research.connect() as db:
        db.execute("""CREATE TABLE chart_analysis_records (
            id TEXT PRIMARY KEY, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, symbol TEXT NOT NULL,
            name TEXT NOT NULL, interval TEXT NOT NULL, session_mode TEXT NOT NULL, context_key TEXT NOT NULL,
            provider TEXT NOT NULL, model TEXT NOT NULL, focus TEXT NOT NULL, bias TEXT NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '',
            has_screenshot INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL, screenshot_png BLOB)""")
        db.execute("""INSERT INTO chart_analysis_records VALUES
            ('abcdef12', '2026-12-20T09:00:00+08:00', '2026-12-20T09:00:00+08:00', 'TMFA7', '', '3m', 'all',
             'TMFA7|3m|all', 'claude', '', 'overview', 'bullish', 0, '', 0, '{"security_type": "FUT"}', NULL)""")
    store = ChartAnalysisStore(research)
    rows = store.scorecard_rows()
    assert rows[0]["id"] == "abcdef12" and rows[0]["outcome"] is None and rows[0]["historical_view"] is False
    store.save_outcomes({"abcdef12": {"v": 1, "status": "ungraded"}})
    assert store.scorecard_rows()[0]["outcome"] == {"v": 1, "status": "ungraded"}


# --- broker reads ------------------------------------------------------------------------

@pytest.fixture
def broker(monkeypatch):
    clock = [at("2026-12-21T10:00")]
    monkeypatch.setattr("fubon_bridge.broker.now", lambda: clock[0])
    calls = []

    def candles(source):
        def read(**params):
            calls.append((source, params))
            session = params.get("session", "regular")
            minute = "15:00" if session == "afterhours" else "09:00"
            return {"data": [{"date": f"2026-12-16T{minute}:00.000+08:00", "open": 1, "high": 2, "low": 1,
                              "close": 2, "volume": 3}]}
        return read

    futopt = NS(historical=NS(candles=candles("history")), intraday=NS(candles=candles("intraday")))
    stock = NS(historical=NS(candles=candles("stock-history")), intraday=NS(candles=candles("stock-intraday")))
    instance = Broker(Config(mode="paper", session="auto"), lambda *args: None)
    instance.sdk = NS(marketdata=NS(rest_client=NS(futopt=futopt, stock=stock)))
    return NS(broker=instance, calls=calls, clock=clock)


def test_outcome_candles_read_an_expired_month_without_a_ticker(broker):
    rows = broker.broker.outcome_candles("FUT", "TMFL6", "2026-12-15", "2026-12-17")
    assert [call[0] for call in broker.calls] == ["history", "history"]
    assert broker.calls[0][1] == {"product": "TMF", "contractMonth": "202612", "sort": "asc",
                                  "from": "2026-12-15", "to": "2026-12-17", "timeframe": "1"}
    assert broker.calls[1][1]["session"] == "afterhours"
    assert rows == [
        {"time": "2026-12-16T09:00:00+08:00", "open": 1, "high": 2, "low": 1, "close": 2, "session": "regular"},
        {"time": "2026-12-16T15:00:00+08:00", "open": 1, "high": 2, "low": 1, "close": 2, "session": "afterhours"},
    ]


def test_outcome_candles_add_today_from_intraday(broker):
    broker.broker.outcome_candles("FUT", "TMFA7", "2026-12-20", "2026-12-25")
    sources = [(source, params.get("symbol"), params.get("to")) for source, params in broker.calls]
    assert sources == [("history", None, "2026-12-21"), ("intraday", "TMFA7", None),
                       ("history", None, "2026-12-21"), ("intraday", "TMFA7", None)]
    assert broker.calls[0][1]["contractMonth"] == "202701"


def test_outcome_candles_for_stocks_stop_history_yesterday(broker):
    broker.broker.outcome_candles("STK", "2330", "2026-12-18", "2026-12-21")
    assert [(source, params["symbol"], params.get("to")) for source, params in broker.calls] == [
        ("stock-history", "2330", "2026-12-20"), ("stock-intraday", "2330", None)]


def test_outcome_candles_read_a_near_month_alias_as_the_continuous_month(broker, monkeypatch):
    resolved = []
    monkeypatch.setattr(broker.broker, "contract", lambda key: resolved.append(key) or {"target_code": "TMFA7"})
    broker.broker.outcome_candles("FUT", "TMFR1", "2026-12-15", "2026-12-17")
    # A past window reads the continuous month alone; no live ticker is needed.
    assert resolved == [] and {params["contractMonth"] for _, params in broker.calls} == {"1!"}
    assert {params["product"] for _, params in broker.calls} == {"TMF"}

    broker.calls.clear()
    broker.broker.outcome_candles("FUT", "TMFR1", "2026-12-18", "2026-12-23")
    assert resolved == [{"code": "TMFR1", "security_type": "FUT"}]
    assert [(source, params.get("symbol")) for source, params in broker.calls] == [
        ("history", None), ("intraday", "TMFA7"), ("history", None), ("intraday", "TMFA7")]


def test_outcome_candles_read_history_a_month_at_a_time(broker):
    broker.broker.outcome_candles("FUT", "TMFA7", "2026-11-10", "2026-12-20")
    ranges = [(params["from"], params["to"], params.get("session", "regular")) for _, params in broker.calls]
    assert ranges == [("2026-11-10", "2026-12-10", "regular"), ("2026-12-11", "2026-12-20", "regular"),
                      ("2026-11-10", "2026-12-10", "afterhours"), ("2026-12-11", "2026-12-20", "afterhours")]


def test_outcome_candles_skip_intraday_for_a_settled_month(broker):
    # TMFL6 settled on 2026-12-16, the third Wednesday; its window still runs past today.
    broker.broker.outcome_candles("FUT", "TMFL6", "2026-12-15", "2026-12-28")
    assert [source for source, _ in broker.calls] == ["history", "history"]


@pytest.mark.parametrize("error", [RuntimeError("vendor detail"), ValueError("Invalid isoformat string: 'x'")])
def test_outcome_candles_hide_vendor_errors(broker, error):
    def fail(**params):
        raise error
    broker.broker.sdk.marketdata.rest_client.futopt.historical.candles = fail
    with pytest.raises(ValueError) as caught:
        broker.broker.outcome_candles("FUT", "TMFA7", "2026-12-15", "2026-12-17")
    assert str(caught.value) == "歷史行情查詢失敗；請確認行情權限、連線與日期"


def test_outcome_candles_refuse_demo_mode():
    demo = Broker(Config(mode="demo", session="auto"), lambda *args: None)
    with pytest.raises(ValueError, match="示範模式沒有真實行情"):
        demo.outcome_candles("FUT", "TMFA7", "2026-12-15", "2026-12-17")


def test_outcome_candles_take_the_decade_from_the_analysis_date(broker):
    broker.clock[0] = at("2030-02-01T10:00")
    broker.broker.outcome_candles("FUT", "TXFA0", "2029-12-30", "2030-01-02")
    assert broker.calls[0][1]["contractMonth"] == "203001"


@pytest.mark.parametrize(("kind", "code", "start", "end", "message"), [
    ("OPT", "TXO20000L6", "2026-12-01", "2026-12-02", "無效商品代碼"),
    ("FUT", "bad code", "2026-12-01", "2026-12-02", "無效商品代碼"),
    ("FUT", "TMFA7", "2026-10-01", "2026-12-21", "驗證區間須為 0–62 天"),
    ("FUT", "TMF", "2026-12-01", "2026-12-02", "此商品尚未支援歷史分 K 轉換"),
])
def test_outcome_candles_reject_bad_requests(broker, kind, code, start, end, message):
    with pytest.raises(ValueError, match=message):
        broker.broker.outcome_candles(kind, code, start, end)


# --- random-entry baseline ------------------------------------------------------------

# Seven weekdays before Monday the 21st.
EARLIER = ("2026-12-10", "2026-12-11", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18")
MONDAY = 7 * 300  # index of Monday's first bar when every day holds one day session


def climb(start: str, count: int, base: int = 1000, session: str = "regular") -> list[dict]:
    """One-minute bars that open where the last one closed and rise a point."""
    return rows_from(start, [(base + i, base + i + 1, base + i, base + i + 1) for i in range(count)], session)


def zigzag(start: str, count: int, session: str = "regular") -> list[dict]:
    """Flat one-minute bars walking 1,000 up to 1,006 and back every twelve minutes."""
    return rows_from(start, [1000 + min(i % 12, 12 - i % 12) for i in range(count)], session)


def climbing_frame():
    """Eight day sessions, Monday's the last, one point up a minute throughout, on a day-only 3m chart."""
    rows = [row for number, day in enumerate(EARLIER + ("2026-12-21",))
            for row in climb(f"{day}T08:45", 300, 1000 + 300 * number)]
    bars = co.parse_bars(rows, day_only=True)
    return bars, co.baseline_frame(bars, "FUT", 3, LATER)


def test_interval_atr_knows_only_the_interval_bars_that_have_closed():
    bars = co.parse_bars(climb("2026-12-21T08:45", 60), day_only=False)
    atr = co.interval_atr(bars, "FUT", 3)
    # Fourteen 3m bars close in 42 minutes; each spans three points.
    assert atr[:42] == [None] * 42
    assert atr[42:] == [3.0] * 18
    # A wild minute moves the ATR only once its own 3m bar has closed.
    wild = [dict(bar) for bar in bars]
    wild[45]["high"] += 28  # its 3m bar now spans 29 points
    after = co.interval_atr(wild, "FUT", 3)
    assert after[45:48] == [3.0] * 3 and after[48] == pytest.approx((13 * 3 + 29) / 14)


@pytest.mark.parametrize(("minutes", "per_day", "days"), [
    (3, 1140, 30), (15, 1140, 30), (60, 1140, 30), (120, 1140, 38), (240, 1140, 45),
    (3, 300, 30), (15, 300, 30), (30, 300, 35), (60, 300, 45),
    (5, 270, 30), (60, 270, 45),
])
def test_long_intervals_read_further_back_for_their_baseline(minutes, per_day, days):
    assert co.baseline_days(minutes, per_day) == days


def test_the_baseline_enters_the_same_distances_both_ways_at_the_same_time_of_day():
    bars, frame = climbing_frame()
    start, since = MONDAY + 45, bars[0]["time"]
    entry = bars[start]["open"]
    # The analysis came at 09:30. Entries are 09:15 to 09:45 on the seven days before; the
    # first has no ATR until its 42nd minute, 09:27.
    minutes = 19 + 6 * 31
    # One ATR (3 points) of risk, two of reward. On a steady climb every long entry reaches its
    # target and every short one is stopped, so entering both ways gives half and half.
    base = co.baseline(frame, start, entry, entry - 3, entry + 6, since=since, seed="a1")
    assert base == {"n": 2 * minutes, "target": minutes, "stop": minutes, "open": 0, "avg_r": 0.16}
    # The short side of the same analysis, with the same distances, gets the same baseline.
    assert co.baseline(frame, start, entry, entry + 3, entry - 6, since=since, seed="a1") == base
    # Minutes before `since` are left out,
    assert co.baseline(frame, start, entry, entry - 3, entry + 6, since=bars[2 * 300]["time"], seed="a1")["n"] == 2 * 5 * 31
    # the minute that opens exactly at `since` is the first one in,
    third_day = bars[2 * 300 + 40]["time"]  # 09:25, ten minutes into the 09:15 to 09:45 band
    assert co.baseline(frame, start, entry, entry - 3, entry + 6, since=third_day, seed="a1")["n"] == 2 * (21 + 4 * 31)
    late = third_day + timedelta(seconds=30)
    assert co.baseline(frame, start, entry, entry - 3, entry + 6, since=late, seed="a1")["n"] == 2 * (20 + 4 * 31)
    # and fewer than BASELINE_MIN_SESSIONS days to enter on are too few.
    assert co.BASELINE_MIN_SESSIONS == 5
    assert co.baseline(frame, start, entry, entry - 3, entry + 6, since=bars[3 * 300]["time"], seed="a1") is None


def test_the_baseline_enters_only_where_the_walk_is_over_before_the_analysis(monkeypatch):
    bars, frame = climbing_frame()
    # With every minute of the session let in, what is left out is what the walk rules out.
    monkeypatch.setattr(co, "BASELINE_NEAR", 300)
    monkeypatch.setattr(co, "BASELINE_ENTRIES", 10_000)
    start = MONDAY + 45
    entry = bars[start]["open"]
    base = co.baseline(frame, start, entry, entry - 3, entry + 6, since=bars[0]["time"], seed="a1")
    # Entries need an ATR (from minute 42) and a walk that is over before the analysis: a 3m walk
    # is at most 64 one-minute bars, so the 64th minute before it is the last. Each goes long and short.
    assert base["n"] == 2 * (start - 64 - 42 + 1)


def test_the_baseline_is_entered_at_the_analysis_time_of_day():
    # Every session climbs a point a minute for its first hour and then stands still.
    rows = []
    for number, day in enumerate(EARLIER + ("2026-12-21",)):
        base = 1000 + 60 * number
        rows += climb(f"{day}T08:45", 60, base) + rows_from(f"{day}T09:45", [base + 60] * 240)
    bars = co.parse_bars(rows, day_only=True)
    frame = co.baseline_frame(bars, "FUT", 3, LATER)

    def run(minute):
        start = MONDAY + minute
        entry, own = bars[start]["open"], frame["atr"][start]
        return co.baseline(frame, start, entry, entry - own, entry + 2 * own, since=bars[0]["time"], seed="a1")

    # At 09:05 it is set against 08:50 to 09:20 of the days before, when the market was climbing:
    # every long entry reaches its target and every short one is stopped.
    opening = run(20)
    assert opening == {"n": 2 * 6 * 31, "target": 6 * 31, "stop": 6 * 31, "open": 0, "avg_r": opening["avg_r"]}
    # At 12:05 it is set against 11:50 to 12:20, when nothing moved; the climbing hour does not count.
    assert run(200) == {"n": 2 * 7 * 31, "target": 0, "stop": 0, "open": 2 * 7 * 31, "avg_r": 0.0}


def test_the_baseline_keeps_the_day_and_night_sessions_apart():
    # The day session climbs a point a minute; the night session after it stands still.
    rows = []
    for number, day in enumerate(EARLIER + ("2026-12-21",)):
        base = 1000 + 300 * number
        rows += climb(f"{day}T08:45", 300, base) + rows_from(f"{day}T15:00", [base + 300] * 840, "afterhours")
    bars = co.parse_bars(rows, day_only=False)
    frame = co.baseline_frame(bars, "FUT", 3, LATER)

    def run(clock):
        start = next(index for index, bar in enumerate(bars) if bar["time"] == at(f"2026-12-21T{clock}"))
        entry, own = bars[start]["open"], frame["atr"][start]
        return co.baseline(frame, start, entry, entry - own, entry + 2 * own, since=bars[0]["time"], seed="a1")

    # Twenty minutes into the day session: only day sessions are entered, where everything is reached.
    day = run("09:05")
    assert (day["n"], day["target"], day["stop"], day["open"]) == (2 * 6 * 31, 6 * 31, 6 * 31, 0)
    # Twenty minutes into the night session: only night sessions, where nothing is.
    assert run("15:20") == {"n": 2 * 7 * 31, "target": 0, "stop": 0, "open": 2 * 7 * 31, "avg_r": 0.0}


def test_the_baseline_scales_the_distances_to_the_atr_at_each_entry():
    bars, frame = climbing_frame()
    start = MONDAY + 45
    # The analysis came at a wild moment, 60 points an ATR, so its target is 120 points away.
    frame["atr"][start] = 60.0
    entry = bars[start]["open"]
    base = co.baseline(frame, start, entry, entry - 60, entry + 120, since=bars[0]["time"], seed="a1")
    # At the calm earlier minutes two ATRs are six points, which every long entry reaches within
    # six minutes; 120 points would not be reached in twenty 3m bars.
    assert (base["n"], base["target"], base["open"]) == (2 * (19 + 6 * 31), 19 + 6 * 31, 0)


def test_the_baseline_needs_enough_entries(monkeypatch):
    bars, frame = climbing_frame()
    start = MONDAY + 45
    entry = bars[start]["open"]
    # A minute either side of 09:30 on seven days: 42 results.
    monkeypatch.setattr(co, "BASELINE_NEAR", 1)

    def run():
        return co.baseline(frame, start, entry, entry - 3, entry + 6, since=bars[0]["time"], seed="a1")

    monkeypatch.setattr(co, "BASELINE_MIN_ENTRIES", 42)
    assert run()["n"] == 42
    monkeypatch.setattr(co, "BASELINE_MIN_ENTRIES", 43)
    assert run() is None


def test_the_baseline_skips_entries_whose_stop_or_target_would_not_be_a_price():
    # A point up a minute from 3: the first two days trade below 600.
    rows = [row for number, day in enumerate(EARLIER + ("2026-12-21",))
            for row in climb(f"{day}T08:45", 300, 3 + 300 * number)]
    bars = co.parse_bars(rows, day_only=True)
    frame = co.baseline_frame(bars, "FUT", 3, LATER)
    start = MONDAY + 45
    entry = bars[start]["open"]
    # A stop 600 points off, 200 ATRs: entered long below 600 it would sit at or under zero.
    base = co.baseline(frame, start, entry, entry - 600, entry + 3, since=bars[0]["time"], seed="a1")
    # Every short entry counts and ends open; long ones only from the third day on, each at its target.
    shorts, longs = 19 + 6 * 31, 5 * 31
    assert (base["n"], base["target"], base["stop"], base["open"]) == (shorts + longs, longs, 0, shorts)


def test_no_baseline_without_an_atr():
    bars, frame = climbing_frame()
    entry = bars[30]["open"]
    # No ATR before fourteen 3m bars have closed.
    assert co.baseline(frame, 30, entry, entry - 3, entry + 6, since=bars[0]["time"], seed="a1") is None


# Seven quiet day sessions and Monday up to 10:30. Price stays within 1,000–1,006, so an
# analysis entered at 1,000 with its target and stop ten points away ends open, as every random
# entry does.
QUIET = [row for day in EARLIER for row in zigzag(f"{day}T08:45", 300)] + zigzag("2026-12-21T08:45", 106)
QUIET_ENTRY = "2026-12-21T09:08:30+08:00"
# Entered at 09:09: 08:54 to 09:24 on six of the days before; the first has no ATR that early.
QUIET_BASE = {"n": 372, "target": 0, "stop": 0, "open": 372, "avg_r": 0.0}
# Thirty days of entries and five more before them for the ATR; today is as far as a read goes.
QUIET_READ = ("FUT", "TMFA7", "2026-11-16", "2026-12-21")
# What METHOD_VERSION 1 stored for that analysis before baselines existed.
QUIET_GRADE = {
    "v": 1, "status": "final", "reason": None, "entry": 1000.0, "entry_time": "2026-12-21T09:09:00+08:00",
    "long": {"reason": None, "target": 1010.0, "stop": 990.0, "result": "open", "exit": 1001.0,
             "exit_time": "2026-12-21T10:08:00+08:00", "r": 0.1},
    "short": {"reason": None, "target": 990.0, "stop": 1010.0, "result": "open", "exit": 1001.0,
              "exit_time": "2026-12-21T10:08:00+08:00", "r": -0.1},
}


def test_the_baseline_takes_a_repeatable_sample_and_fewer_entries_on_long_walks(monkeypatch):
    bars = co.parse_bars(QUIET, day_only=False)
    frame = co.baseline_frame(bars, "FUT", 3, LATER)
    start = len(bars) - 60
    entry = bars[start]["open"]

    def run(seed):
        # About one ATR each way: whether the target or the stop comes first depends on the entry minute.
        return co.baseline(frame, start, entry, entry - 2.5, entry + 2.5, since=bars[0]["time"], seed=seed)

    # 09:16 to 09:46 on seven days, the first from its 42nd minute: fewer than BASELINE_ENTRIES, so all of them.
    everything = run("a1")
    assert everything["n"] == 2 * (20 + 6 * 31) and 0 < everything["target"] < everything["n"]
    monkeypatch.setattr(co, "BASELINE_ENTRIES", 40)
    assert run("a1")["n"] == 80 and run("a1") == run("a1")
    assert run("a1") != run("b2")
    # A 3m walk is at most 64 one-minute bars, each minute walked twice: a budget of 35 takes 35 minutes.
    monkeypatch.setattr(co, "BASELINE_STEPS", 2 * 64 * 35)
    assert run("a1")["n"] == 70


class FetchSeries(FakeFetch):
    """Answers each call in turn; an exception is raised instead of returned."""

    def __init__(self, *answers):
        super().__init__()
        self.answers = list(answers)

    def __call__(self, kind, code, start, end):
        self.calls.append((kind, code, start, end))
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


class Clock:
    """A time that moves only when a test says so."""

    def __init__(self, text):
        self.now = at(text)

    def __call__(self):
        return self.now

    def wait(self, **passed):
        self.now += timedelta(**passed)


def _baselines(result):
    """Records with a baseline, then those the next request takes up and those put off."""
    return (sum("base" in item["long"] for item in result["items"]),
            result["baseline_pending"], result["baseline_waiting"])


def test_scorecard_adds_a_baseline_once_from_the_days_before(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:40"))
    first = card.build()
    assert fetch.calls == [("FUT", "TMFA7", "2026-12-21", "2026-12-21"), QUIET_READ]
    assert first["baseline_days"] == [co.BASELINE_DAYS, co.BASELINE_MAX_DAYS] == [30, 45]
    assert first["baseline_near"] == co.BASELINE_NEAR == 15
    assert first["min_risk_atr"] == co.MIN_RISK_ATR
    item = first["items"][0]
    assert (item["status"], item["entry"], item["long"]["result"]) == ("final", 1000, "open")
    assert item["long"]["base"] == item["short"]["base"] == QUIET_BASE
    # An hour of a 3m chart ends on the day it began.
    assert item["walk_days"] == 1
    assert first["summary"]["favored"]["base"] == {
        "n": 1, "target": 0, "expected": 0.0, "avg_r": 0.0, "excess": 0.0, "excess_se": None, "days": 1, "span": 1.0,
    }
    assert _baselines(first) == (1, 0, 0)
    assert store.scorecard_rows()[0]["outcome"]["base_v"] == co.BASELINE_VERSION

    again = card.build()
    assert len(fetch.calls) == 2
    assert again["items"][0]["long"]["base"] == QUIET_BASE


# Half a point from an entry at 1,000 passes grade()'s own floor (0.2 points). The true
# ranges of that zigzag's 3m bars go 3, 2, 3, 2, and its ATR at the entry is 68/27 points,
# so the stop is a fifth of an ATR away: an interval close beyond it would lose several R.
TIGHT = {"kind": "invalidation", "price": 999.5, "side": "long", "label": "收盤跌破"}
SHORT_STOP = {"kind": "invalidation", "price": 1010, "side": "short", "label": "收盤站上"}
REFUSED = co._skip("停損距離太近", target=1010.0, stop=999.5) | {"base": None}
# Entered at random with that stop, three in four are stopped and lose 2R on average, in a
# market going nowhere: what such a distance does by itself.
TIGHT_BASE = {"n": 372, "target": 0, "stop": 282, "open": 90, "avg_r": -2.08}
# Thursday on: the entry has its ATR, and there are too few days before it to enter on.
TWO_DAYS_BACK = QUIET[5 * 300:]
TOO_LITTLE = "TMFA7：分析之前的行情不夠，隨機對照還算不出來"
# What a grade settled by today's code carries.
SETTLED = {"base_v": co.BASELINE_VERSION, "risk_v": co.RISK_VERSION}
# What one settled before stops were measured kept for that analysis: baselines, and no distances.
BEFORE_RISKS = QUIET_GRADE | {
    "long": QUIET_GRADE["long"] | {"stop": 999.5, "base": TIGHT_BASE},
    "short": QUIET_GRADE["short"] | {"base": QUIET_BASE},
    "base_v": co.BASELINE_VERSION,
}


def test_stop_risks_are_the_graded_stops_distances_in_atrs_at_the_entry():
    bars, frame = climbing_frame()
    start = MONDAY + 45
    entry = bars[start]["open"]
    placed = {"id": "a1", "start": bars[start]["time"], "entered": bars[start]["time"], "since": bars[0]["time"]}
    outcome = {"entry": entry, "long": {"result": "target", "stop": entry - 0.74, "target": entry + 6},
               "short": {"result": "stop", "stop": entry + 6, "target": entry - 6}}
    # The 3m ATR on that climb is 3 points.
    assert co.stop_risks(placed, frame, outcome) == {"long": 0.2467, "short": 2.0}
    # A side that was not graded has no stop to measure.
    assert co.stop_risks(placed, frame, outcome | {"short": co._skip("缺失效價")}) == {"long": 0.2467}
    # Ten minutes into the first day no ATR is known, and there is nothing to hold a stop against.
    assert frame["atr"][10] is None
    assert co.stop_risks(placed | {"start": bars[10]["time"], "entered": bars[10]["time"]}, frame, outcome) == {}
    # Nor when the read does not hold the minute of the entry.
    assert co.stop_risks(placed | {"start": LATER, "entered": LATER}, frame, outcome) == {}


def test_stop_risks_take_the_atr_of_the_minute_the_analysis_was_entered_in():
    bars = co.parse_bars(QUIET, day_only=False)
    frame = co.baseline_frame(bars, "FUT", 3, LATER)
    # 09:08 is the last minute of a 3m bar: the bar that closes with it is not yet in its ATR.
    start = MONDAY + 23
    assert frame["atr"][start] == pytest.approx(67 / 27) and frame["atr"][start + 1] == pytest.approx(68 / 27)
    entry = bars[start]["open"]
    placed = {"id": "a1", "start": bars[start]["time"], "entered": bars[start]["time"], "since": bars[0]["time"]}
    # A side that was not graded is not measured, though it has a stop.
    outcome = {"entry": entry, "long": {"result": "open", "stop": entry - 0.5, "target": entry + 10},
               "short": co._skip("缺目標價", stop=entry + 0.5)}
    assert co.stop_risks(placed, frame, outcome) == {"long": 0.2015}
    # A read that lacks the minutes of the entry says nothing, though it holds later ones.
    holed = co.baseline_frame(bars[:start] + bars[start + 30:], "FUT", 3, LATER)
    assert co.stop_risks(placed, holed, outcome) == {} and co.side_baselines(placed, holed, outcome) is None


@pytest.mark.parametrize("risk, refused", [
    (0.2499, True), (0.0, True), (0.25, False), (4.0, False),
    # Not a distance: nothing was measured, and nothing is refused.
    (None, False), (-0.1, False), (True, False), ("0.1", False), (float("nan"), False), (float("inf"), False),
])
def test_a_side_reads_as_refused_when_its_stop_was_under_a_quarter_of_an_atr(risk, refused):
    assert co.MIN_RISK_ATR == 0.25
    graded = {"reason": None, "target": 1010.0, "stop": 999.5, "result": "stop", "exit": 990.0,
              "exit_time": "2026-12-21T09:30:00+08:00", "r": -10.0, "base": QUIET_BASE}
    shown = co._side(graded | {"risk_atr": risk}, True)
    assert shown == (REFUSED if refused else graded)
    # A side that was not graded is never measured, whatever is kept with it.
    skipped = co._skip("缺目標價", stop=999.5) | {"base": None}
    assert co._side(skipped | {"risk_atr": 0.1}, True) == skipped


def test_a_stop_a_small_part_of_an_atr_away_reads_as_refused_and_its_grade_is_kept(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:40"))
    first = card.build()
    item = first["items"][0]
    # It reads as a side grade() refused, with its prices; the other side is untouched.
    assert item["status"] == "final" and item["long"] == REFUSED
    assert item["short"]["result"] == "open" and item["short"]["base"] == QUIET_BASE
    # The analysis leaned long, so nothing of it is left on its own side of the scorecard.
    assert first["summary"]["favored"]["n"] == 0 and first["summary"]["short"]["n"] == 1
    saved = store.scorecard_rows()[0]["outcome"]
    assert (saved["long"]["result"], saved["long"]["r"], saved["long"]["risk_atr"]) == ("open", 2.0, 0.1985)
    assert saved["long"]["base"] == TIGHT_BASE and saved["short"]["risk_atr"] == 3.9706
    assert {key: saved[key] for key in SETTLED} == SETTLED
    assert _baselines(card.build()) == (1, 0, 0) and len(fetch.calls) == 2  # settled: nothing is read again
    # The line is drawn when the scorecard is put together, so moving it takes no read.
    monkeypatch.setattr(co, "MIN_RISK_ATR", 0.15)
    moved = card.build()
    assert moved["items"][0]["long"] == {key: value for key, value in saved["long"].items() if key != "risk_atr"}
    assert moved["summary"]["favored"]["n"] == 1 and moved["min_risk_atr"] == 0.15 and len(fetch.calls) == 2


def test_a_record_with_no_graded_side_left_reads_as_ungraded(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT]))
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:40"))
    first = card.build()
    item = first["items"][0]
    assert (item["status"], item["reason"]) == ("ungraded", "多空兩邊都缺可用的目標價或失效價")
    assert (item["long"]["result"], item["long"]["reason"]) == ("skip", "停損距離太近")
    assert (item["short"]["result"], item["short"]["reason"]) == ("skip", "缺失效價")
    assert first["summary"]["ungraded"] == 1 and first["summary"]["final"] == 0
    # Nothing is left to wait for, so nothing is put off or said about it.
    assert _baselines(first)[1:] == (0, 0) and first["errors"] == []
    assert store.scorecard_rows()[0]["outcome"]["status"] == "final"
    card.build()
    assert len(fetch.calls) == 2


def test_a_stop_is_not_measured_from_bars_too_few_to_enter_on(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    # The broker skips a month it cannot find: such bars may be a part of the history, and
    # an ATR from a part of it is not one to refuse a side by.
    fetch = FetchSeries(QUIET, TWO_DAYS_BACK, QUIET)
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    first = card.build()
    item = first["items"][0]
    assert item["long"]["result"] == "open" and first["summary"]["favored"]["n"] == 1
    assert _baselines(first) == (0, 0, 1) and first["errors"] == [TOO_LITTLE]
    saved = store.scorecard_rows()[0]["outcome"]
    assert "risk_atr" not in saved["long"] and "risk_v" not in saved and saved["base_try"]["n"] == 1

    clock.wait(minutes=1)
    last = card.build()
    item = last["items"][0]
    assert item["long"] == REFUSED and item["short"]["base"] == QUIET_BASE
    assert _baselines(last) == (1, 0, 0) and last["errors"] == [] and len(fetch.calls) == 3


def test_when_the_trying_ends_the_last_bars_are_all_there_is_for_the_stops_too(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, FakeFetch(TWO_DAYS_BACK), clock=clock)
    result = card.build()
    for _ in range(co.BASELINE_TRIES - 1):
        assert _baselines(result) == (0, 0, 1) and result["items"][0]["long"]["result"] == "open"
        clock.wait(days=1)
        result = card.build()
    item = result["items"][0]
    assert _baselines(result) == (1, 0, 0) and item["status"] == "final"
    assert item["long"] == REFUSED
    assert item["short"]["result"] == "open" and item["short"]["base"] is None
    assert store.scorecard_rows()[0]["outcome"]["long"]["risk_atr"] == 0.1985


def test_a_baseline_that_fails_does_not_take_the_measured_stops_along(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    monkeypatch.setattr(co, "baseline", lambda *args, **kwargs: 1 / 0)
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, FakeFetch(QUIET), clock=clock)
    result = card.build()
    for _ in range(co.BASELINE_TRIES - 1):
        assert result["errors"] == ["TMFA7：隨機對照計算失敗"] and result["items"][0]["long"]["result"] == "open"
        clock.wait(days=1)
        result = card.build()
    assert result["items"][0]["long"] == REFUSED and result["errors"] == []


def test_a_grade_settled_before_stops_were_measured_goes_through_once_more(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    # Its short baseline came from a read that held more than this one will; its long one is
    # no baseline at all.
    fuller = QUIET_BASE | {"n": 434, "open": 434}
    before = BEFORE_RISKS | {
        "long": BEFORE_RISKS["long"] | {"base": {"n": 600}}, "short": BEFORE_RISKS["short"] | {"base": fuller},
    }
    store.save_outcomes({record: before})
    monkeypatch.setattr(co, "grade", lambda *args, **kwargs: 1 / 0)  # the grade itself stays
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"))
    result = card.build()
    item = result["items"][0]
    assert fetch.calls == [QUIET_READ] and _baselines(result) == (1, 0, 0)
    assert item["long"] == REFUSED and item["short"]["base"] == fuller
    kept = store.scorecard_rows()[0]["outcome"]
    # The baseline it had stays, the one it lacked is worked out, and both stops are measured.
    assert kept == before | {
        "long": before["long"] | {"base": TIGHT_BASE, "risk_atr": 0.1985},
        "short": before["short"] | {"risk_atr": 3.9706},
    } | SETTLED
    card.build()
    assert len(fetch.calls) == 1


def test_a_new_baseline_version_drops_the_old_baseline_and_keeps_the_measured_stops(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    store.save_outcomes({record: BEFORE_RISKS | SETTLED | {
        "long": BEFORE_RISKS["long"] | {"risk_atr": 0.1985}, "short": BEFORE_RISKS["short"] | {"risk_atr": 3.9706},
    }})
    monkeypatch.setattr(co, "BASELINE_VERSION", co.BASELINE_VERSION + 1)
    clock = Clock("2026-12-22T09:00")
    # Every read comes back without Monday: nothing to enter on, and no ATR at the entry.
    card = co.ChartAnalysisScorecard(store, FakeFetch(QUIET[:MONDAY]), clock=clock)
    waiting = {key: value for key, value in REFUSED.items() if key != "base"}
    result = card.build()
    for _ in range(co.BASELINE_TRIES - 1):
        assert _baselines(result) == (0, 0, 1) and result["items"][0]["long"] == waiting
        clock.wait(days=1)
        result = card.build()
    item = result["items"][0]
    assert _baselines(result) == (1, 0, 0) and item["long"] == REFUSED and item["short"]["base"] is None
    kept = store.scorecard_rows()[0]["outcome"]
    assert (kept["long"]["base"], kept["long"]["risk_atr"], kept["short"]["risk_atr"]) == (None, 0.1985, 3.9706)
    assert kept["base_v"] == co.BASELINE_VERSION == 4


@pytest.mark.parametrize("version, stored, risks, refused", [
    # A new risk version measures the stops again,
    ("RISK_VERSION", (0.9, 0.1), (0.1985, 3.9706), "long"),
    # and a new baseline version leaves them as they were measured,
    ("BASELINE_VERSION", (0.9, 0.1), (0.9, 0.1), "short"),
    # unless what is stored is no distance at all.
    ("BASELINE_VERSION", ("0.9", -1), (0.1985, 3.9706), "long"),
])
def test_only_a_new_risk_version_measures_the_stops_again(tmp_path, monkeypatch, version, stored, risks, refused):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    # A read with a hole in it once gave these stops the wrong ATR.
    store.save_outcomes({record: BEFORE_RISKS | SETTLED | {
        "long": BEFORE_RISKS["long"] | {"risk_atr": stored[0]}, "short": BEFORE_RISKS["short"] | {"risk_atr": stored[1]},
    }})
    monkeypatch.setattr(co, version, getattr(co, version) + 1)
    fetch = FakeFetch(QUIET)
    item = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00")).build()["items"][0]
    other = "short" if refused == "long" else "long"
    assert fetch.calls == [QUIET_READ]
    assert (item[refused]["result"], item[refused]["reason"], item[other]["result"]) == ("skip", "停損距離太近", "open")
    kept = store.scorecard_rows()[0]["outcome"]
    assert (kept["long"]["risk_atr"], kept["short"]["risk_atr"]) == risks
    assert (kept["base_v"], kept["risk_v"]) == (co.BASELINE_VERSION, co.RISK_VERSION)


def test_a_baseline_already_worked_out_stays_on_show_and_is_never_lost_to_a_short_read(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    store.save_outcomes({record: BEFORE_RISKS})
    clock = Clock("2026-12-22T09:00")
    card = co.ChartAnalysisScorecard(store, FakeFetch(TWO_DAYS_BACK), clock=clock)
    result = card.build()
    for _ in range(co.BASELINE_TRIES - 1):
        item = result["items"][0]
        # Its stops still wait to be measured, and it says so; what it has is shown meanwhile.
        assert _baselines(result) == (1, 0, 1) and result["errors"] == ["TMFA7：分析之前的行情不夠，停損距離還量不出來"]
        assert item["long"]["result"] == "open" and item["long"]["base"] == TIGHT_BASE
        assert item["short"]["base"] == QUIET_BASE and result["summary"]["favored"]["base"]["n"] == 1
        clock.wait(days=1)
        result = card.build()
    item = result["items"][0]
    assert _baselines(result) == (1, 0, 0) and result["errors"] == []
    assert item["long"] == REFUSED and item["short"]["base"] == QUIET_BASE
    kept = store.scorecard_rows()[0]["outcome"]
    assert (kept["long"]["base"], kept["short"]["base"]) == (TIGHT_BASE, QUIET_BASE) and "base_try" not in kept


def test_a_grade_whose_baseline_is_of_an_earlier_version_still_waits_for_its_baseline(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    store.save_outcomes({record: BEFORE_RISKS | {"base_v": co.BASELINE_VERSION - 1}})
    card = co.ChartAnalysisScorecard(store, FakeFetch(TWO_DAYS_BACK), clock=lambda: at("2026-12-22T09:00"))
    result = card.build()
    # The baseline it has is of no use, so that is what it says it waits for.
    assert _baselines(result) == (0, 0, 1) and result["errors"] == [TOO_LITTLE]


@pytest.mark.parametrize("short_result, reason", [("target", None), ("open", "資料不足 20 根，以最後一根收盤計")])
def test_what_is_said_of_the_last_bar_goes_with_the_side_it_was_said_of(tmp_path, short_result, reason):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY, plan=summary(levels=[TIGHT, SHORT_STOP]))
    store.save_outcomes({record: BEFORE_RISKS | SETTLED | {
        "reason": "資料不足 20 根，以最後一根收盤計",
        "long": BEFORE_RISKS["long"] | {"risk_atr": 0.2},
        "short": BEFORE_RISKS["short"] | {"result": short_result, "risk_atr": 4.0},
    }})
    fetch = FakeFetch(QUIET)
    item = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00")).build()["items"][0]
    assert fetch.calls == [] and item["long"] == REFUSED
    assert (item["status"], item["reason"], item["short"]["result"]) == ("final", reason, short_result)


def test_a_grade_saved_before_baselines_keeps_its_result_and_gains_one(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY)
    saved = QUIET_GRADE
    store.save_outcomes({record: saved})
    monkeypatch.setattr(co, "grade", lambda *args, **kwargs: 1 / 0)  # it is not graded again
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"))
    item = card.build()["items"][0]
    assert fetch.calls == [QUIET_READ]
    for side in co.SIDES:
        assert {key: item[side][key] for key in saved[side]} == saved[side]
        assert item[side]["base"] == QUIET_BASE
    kept = store.scorecard_rows()[0]["outcome"]
    # Ten points of risk on either side, with a 3m ATR of 68/27 points.
    assert kept == saved | {side: saved[side] | {"base": QUIET_BASE, "risk_atr": 3.9706} for side in co.SIDES} | SETTLED
    card.build()
    assert len(fetch.calls) == 1


def test_a_baseline_that_cannot_be_read_leaves_the_grade_and_is_tried_again_later(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    fetch = FetchSeries(QUIET, ValueError("富邦尚未連線"), QUIET)
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    first = card.build()
    assert first["errors"] == ["TMFA7：富邦尚未連線"] and _baselines(first) == (0, 0, 1)
    assert first["items"][0]["status"] == "final"
    assert first["summary"]["favored"] == {"n": 1, "target": 0, "stop": 0, "open": 1, "avg_r": 0.1, "sum_r": 0.1,
                                           "base": None}
    kept = store.scorecard_rows()[0]["outcome"]
    assert "base_v" not in kept
    assert kept["base_try"] == {"n": 1, "got": 0, "at": "2026-12-21T10:40:00+08:00", "why": "TMFA7：富邦尚未連線"}

    # Asked again at once, the bars that just failed are left alone; why they failed is still said.
    again = card.build()
    assert len(fetch.calls) == 2 and again["errors"] == ["TMFA7：富邦尚未連線"] and _baselines(again) == (0, 0, 1)
    clock.wait(minutes=1)
    later = card.build()
    assert len(fetch.calls) == 3 and later["errors"] == [] and _baselines(later) == (1, 0, 0)
    assert later["items"][0]["long"]["base"] == QUIET_BASE
    assert "base_try" not in store.scorecard_rows()[0]["outcome"]


def test_bars_that_cannot_be_read_are_tried_a_little_later_each_time_and_never_given_up(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    assert (co.BASELINE_RETRY_MINUTES, co.BASELINE_TRIES) == ((1, 10, 60, 360, 1440), 20)
    refused = "TMFA7：歷史行情查詢失敗；請確認行情權限、連線與日期"
    waits = (1, 10, 60, 360) + (1440,) * 18
    fetch = FetchSeries(QUIET, *[ValueError(refused.partition("：")[2])] * len(waits), QUIET)
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    result = card.build()
    reads = 2
    for minutes in waits[:-1]:
        assert _baselines(result) == (0, 0, 1) and result["errors"] == [refused]
        # A second short of the wait, nothing is read; why the last read failed is still said.
        clock.wait(minutes=minutes, seconds=-1)
        early = card.build()
        assert _baselines(early) == (0, 0, 1) and early["errors"] == [refused] and len(fetch.calls) == reads
        clock.wait(seconds=1)
        result = card.build()
        reads += 1
        assert len(fetch.calls) == reads
    # More reads have failed than BASELINE_TRIES and the record is still tried: a broker that
    # is away says nothing about it.
    tried = store.scorecard_rows()[0]["outcome"]["base_try"]
    assert (tried["n"], tried["got"]) == (len(waits), 0) and len(waits) > co.BASELINE_TRIES
    assert _baselines(result) == (0, 0, 1)
    # The first read that works gives it its baseline.
    clock.wait(minutes=waits[-1])
    result = card.build()
    assert _baselines(result) == (1, 0, 0) and result["items"][0]["long"]["base"] == QUIET_BASE
    assert result["errors"] == [] and len(fetch.calls) == reads + 1


def test_bars_that_keep_coming_back_without_the_entry_end_the_trying(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    cut = [row for row in QUIET if row["time"] < "2026-12-21"]
    # Twenty reads come back without Monday; the one that is refused in between does not count.
    fetch = FetchSeries(QUIET, *[cut] * 5, ValueError("富邦尚未連線"), *[cut] * 15)
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    result = card.build()
    for minutes in (1, 10, 60, 360) + (1440,) * 16:
        assert _baselines(result) == (0, 0, 1)
        clock.wait(minutes=minutes)
        result = card.build()
    # Twenty-one tries in all, over more than two weeks: longer than the exchange ever stays closed.
    # The grade stays, without a baseline, and is not read for again.
    assert len(fetch.calls) == 1 + 21 and clock.now - at("2026-12-21T10:40") > timedelta(days=14)
    assert _baselines(result) == (1, 0, 0) and result["items"][0]["long"]["base"] is None
    assert result["errors"] == []
    kept = store.scorecard_rows()[0]["outcome"]
    assert kept["base_v"] == co.BASELINE_VERSION and "base_try" not in kept
    assert (kept["status"], kept["long"]["result"]) == ("final", "open")
    clock.wait(days=30)
    assert card.build()["errors"] == [] and len(fetch.calls) == 1 + 21


def test_a_read_that_does_not_hold_the_entry_is_not_taken_for_too_little_history(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    # The broker answers the baseline read with a hole where Monday's open should be, then
    # without Monday, then with nothing at all, then in full.
    assert co.BASELINE_NEAR == 15
    hole = [row for row in QUIET if not "2026-12-21T08:45" <= row["time"] < "2026-12-21T09:25"]
    fetch = FetchSeries(QUIET, hole, [row for row in QUIET if row["time"] < "2026-12-21"], [], QUIET)
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    first = card.build()
    # The grade proves there was a bar to enter on, so each of these is tried again instead of
    # leaving the grade without a baseline for good.
    assert first["errors"] == ["TMFA7：讀回的行情不完整"] and _baselines(first) == (0, 0, 1)
    assert "base_v" not in store.scorecard_rows()[0]["outcome"]
    for minutes, tries in ((1, 2), (10, 3)):
        clock.wait(minutes=minutes)
        again = card.build()
        # A read that ends before the entry, or holds nothing, is short in the same way.
        assert _baselines(again) == (0, 0, 1) and again["errors"] == ["TMFA7：讀回的行情不完整"]
        tried = store.scorecard_rows()[0]["outcome"]["base_try"]
        assert (tried["n"], tried["got"]) == (tries, tries)
    clock.wait(minutes=60)
    last = card.build()
    assert _baselines(last) == (1, 0, 0) and last["items"][0]["long"]["base"] == QUIET_BASE
    assert last["errors"] == [] and len(fetch.calls) == 5


def test_a_read_without_the_entry_minute_itself_still_gives_a_baseline(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    # Entered at 09:09. The later read has no bar until 09:24, a quarter of an hour on: near enough.
    gap = [row for row in QUIET if not "2026-12-21T09:09" <= row["time"] < "2026-12-21T09:24"]
    fetch = FetchSeries(QUIET, gap)
    result = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:40")).build()
    assert result["items"][0]["entry_time"] == "2026-12-21T09:09:00+08:00"
    assert _baselines(result) == (1, 0, 0) and result["errors"] == []
    # It is set against the minutes around 09:24, the nearest bar there is: 09:09 to 09:39, where the
    # first day has an ATR from 09:27 on and so counts for thirteen minutes.
    entries = 2 * (6 * 31 + 13)
    assert result["items"][0]["long"]["base"] == {"n": entries, "target": 0, "stop": 0, "open": entries, "avg_r": 0.0}


def test_a_baseline_that_cannot_be_worked_out_is_put_off_without_failing_the_scorecard(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    monkeypatch.setattr(co, "baseline", lambda *args, **kwargs: 1 / 0)
    card = co.ChartAnalysisScorecard(store, FakeFetch(QUIET), clock=lambda: at("2026-12-21T10:40"))
    result = card.build()
    assert result["items"][0]["status"] == "final" and _baselines(result) == (0, 0, 1)
    assert result["errors"] == ["TMFA7：隨機對照計算失敗"]
    tried = store.scorecard_rows()[0]["outcome"]["base_try"]
    assert (tried["n"], tried["got"]) == (1, 1)


def test_a_graded_record_that_no_longer_prepares_gets_no_baseline_and_no_read(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:40"))
    prepare = co.prepare
    # It prepares for its grade and not again for its baseline.
    answers = [prepare, lambda row: (None, None)]
    monkeypatch.setattr(co, "prepare", lambda row: answers.pop(0)(row))
    result = card.build()
    assert len(fetch.calls) == 1 and _baselines(result) == (1, 0, 0)
    assert result["items"][0]["status"] == "final" and result["items"][0]["long"]["base"] is None
    assert store.scorecard_rows()[0]["outcome"]["base_v"] == co.BASELINE_VERSION


def test_a_read_that_lost_the_weeks_before_the_analysis_is_tried_again(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    # The broker skips a month of history it cannot find. With only Monday back, then only the
    # last three sessions, the entry is there but too little before it to enter on.
    monday = zigzag("2026-12-21T08:45", 106)
    fetch = FetchSeries(QUIET, monday, [row for row in QUIET if row["time"] >= "2026-12-17"], QUIET)
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    for minutes, tries in ((1, 1), (10, 2)):
        result = card.build()
        # Taken for all there is, it would be left without a baseline for good.
        assert _baselines(result) == (0, 0, 1) and result["errors"] == [TOO_LITTLE]
        tried = store.scorecard_rows()[0]["outcome"]["base_try"]
        assert (tried["n"], tried["got"]) == (tries, tries)
        clock.wait(minutes=minutes)
    last = card.build()
    assert _baselines(last) == (1, 0, 0) and last["items"][0]["long"]["base"] == QUIET_BASE
    assert last["errors"] == [] and len(fetch.calls) == 4


def test_a_grade_with_too_little_history_ends_without_a_baseline_and_is_not_read_again(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    # Only Monday, every time: the analysis is there, but no days before it to enter on.
    fetch = FakeFetch(zigzag("2026-12-21T08:45", 106))
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    result = card.build()
    for _ in range(co.BASELINE_TRIES - 1):
        assert _baselines(result) == (0, 0, 1) and result["errors"] == [TOO_LITTLE]
        clock.wait(days=1)
        result = card.build()
    item = result["items"][0]
    assert item["status"] == "final" and item["long"]["base"] is None and item["short"]["base"] is None
    # Nothing is left to wait for, so nothing is said about it any more.
    assert _baselines(result) == (1, 0, 0) and result["errors"] == []
    assert len(fetch.calls) == 1 + co.BASELINE_TRIES
    clock.wait(days=30)
    again = card.build()
    assert again["summary"]["favored"]["base"] is None and again["errors"] == []
    assert len(fetch.calls) == 1 + co.BASELINE_TRIES


def test_a_side_without_a_baseline_does_not_hold_back_the_side_that_has_one(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    baseline = co.baseline
    # The short side (its stop above the entry) has distances that are no price on the days before.
    monkeypatch.setattr(co, "baseline", lambda frame, start, entry, stop, target, **more: (
        None if stop > entry else baseline(frame, start, entry, stop, target, **more)))
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:40"))
    result = card.build()
    item = result["items"][0]
    # Kept at once and not read for again: the long side shows there was enough to enter on.
    assert _baselines(result) == (1, 0, 0) and result["errors"] == []
    assert item["long"]["base"] == QUIET_BASE and item["short"]["base"] is None
    card.build()
    assert len(fetch.calls) == 2


class Stopwatch:
    """Seconds that pass only when a test says so."""

    def __init__(self):
        self.seconds = 0.0

    def __call__(self):
        return self.seconds


def test_working_baselines_out_stops_when_it_has_taken_its_seconds(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    for minute in ("09:08", "09:20", "09:32"):
        _save(store, generated_at=f"2026-12-21T{minute}:30+08:00")
    watch = Stopwatch()
    side_baselines = co.side_baselines

    def five_seconds_each(*args):
        watch.seconds += 5
        return side_baselines(*args)

    monkeypatch.setattr(co, "side_baselines", five_seconds_each)
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"), timer=watch)
    assert co.BASELINE_SECONDS == 8
    # Two records take ten seconds, past the limit; the third waits for the next request,
    # which takes it up at once: nothing failed.
    assert [_baselines(card.build()) for _ in range(2)] == [(2, 1, 0), (3, 0, 0)]
    # One read graded them; each request that had baselines to add read the days before once.
    assert len(fetch.calls) == 3


def test_a_slow_read_is_still_used_but_no_other_read_starts_after_it(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    for symbol in ("TMFA7", "TXFA7"):
        _save(store, symbol=symbol, generated_at=QUIET_ENTRY)
    watch = Stopwatch()

    class SlowFetch(FakeFetch):
        def __call__(self, kind, code, start, end):
            watch.seconds += 9
            return super().__call__(kind, code, start, end)

    fetch = SlowFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"), timer=watch)
    assert co.BASELINE_SECONDS < 9
    # Both are graded, whatever the reads took. The first baseline read comes back after the
    # limit and is used all the same; dropping it would read it again on every request.
    first = card.build()
    assert [item["status"] for item in first["items"]] == ["final", "final"]
    assert _baselines(first) == (1, 1, 0) and len(fetch.calls) == 3
    assert _baselines(card.build()) == (2, 0, 0) and len(fetch.calls) == 4
    card.build()
    assert len(fetch.calls) == 4


def test_a_second_request_waits_for_the_first_and_reads_nothing_again(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    reading, go_on, second_started = threading.Event(), threading.Event(), threading.Event()

    class HeldFetch(FakeFetch):
        def __call__(self, kind, code, start, end):
            reading.set()
            assert go_on.wait(10)
            return super().__call__(kind, code, start, end)

    fetch = HeldFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"))

    def second_build():
        second_started.set()
        return card.build()

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(card.build)
        assert reading.wait(10)
        second = pool.submit(second_build)
        assert second_started.wait(10)
        # Long enough for the second to reach the bars if nothing held it back.
        sleep(0.1)
        go_on.set()
        results = [first.result(10), second.result(10)]
    # The grade and its baseline were each read once, by the first request.
    assert len(fetch.calls) == 2
    assert [_baselines(result) for result in results] == [(1, 0, 0), (1, 0, 0)]


@pytest.mark.parametrize(("start", "minutes", "per_day", "entered", "today", "window"), [
    # A 3m chart enters on thirty days and reads five more before them. A bar of the day session is
    # filed under its own day, so the read ends there: today,
    ("2026-12-21T09:00:30", 3, 1140, "2026-12-21T09:01", "2026-12-21", ("2026-11-21", "2026-11-16", "2026-12-21")),
    # or weeks later.
    ("2026-12-21T09:00:30", 3, 1140, "2026-12-21T09:01", "2027-02-01", ("2026-11-21", "2026-11-16", "2026-12-21")),
    # Monday evening belongs to Tuesday's trading day: the read goes on past Monday, as far as today,
    ("2026-12-14T21:00:30", 3, 1140, "2026-12-14T21:01", "2026-12-16", ("2026-11-14", "2026-11-09", "2026-12-16")),
    # and two weeks at the most, further than the Lunar New Year puts the next trading day off.
    ("2026-12-14T21:00:30", 3, 1140, "2026-12-14T21:01", "2027-02-01", ("2026-11-14", "2026-11-09", "2026-12-28")),
    # An analysis made between the two sessions enters on the night's first bar, at 15:00.
    ("2026-12-14T14:00:00", 3, 1140, "2026-12-14T15:00", "2027-02-01", ("2026-11-14", "2026-11-09", "2026-12-28")),
    # The rest of that night session, after midnight, is filed the same way.
    ("2026-12-15T02:00:30", 3, 1140, "2026-12-15T02:01", "2027-02-01", ("2026-11-15", "2026-11-10", "2026-12-29")),
    # A 4h chart asks for 45 days and eight before them,
    ("2026-12-21T09:00:30", 240, 1140, "2026-12-21T09:01", "2027-02-01", ("2026-11-06", "2026-10-29", "2026-12-21")),
    # which with two weeks after an evening entry is more than one read holds: three of the eight are left.
    ("2026-12-21T21:00:30", 240, 1140, "2026-12-21T21:01", "2027-02-01", ("2026-11-06", "2026-11-03", "2027-01-04")),
    # Without the night session every bar is filed under its own day, so the read ends on the entry day:
    # here on the Monday after an analysis made once Friday had closed,
    ("2026-12-18T14:00:00", 15, 300, "2026-12-21T08:45", "2026-12-22", ("2026-11-18", "2026-11-13", "2026-12-21")),
    # and a day-only 4h chart keeps seventeen of the three weeks it asks for before its entries.
    ("2026-12-21T09:00:30", 240, 300, "2026-12-21T09:01", "2027-02-01", ("2026-11-06", "2026-10-20", "2026-12-21")),
])
def test_the_baseline_read_starts_before_its_entries_and_runs_past_the_entry_day(
        start, minutes, per_day, entered, today, window):
    record = {"kind": "FUT", "start": at(start), "minutes": minutes, "per_day": per_day, "day_only": per_day != 1140}
    since, first, last = co.baseline_window(record, at(entered), date.fromisoformat(today))
    assert since == at(start) - timedelta(days=co.baseline_days(minutes, per_day))
    assert (since.date().isoformat(), first.isoformat(), last.isoformat()) == window
    assert (last - first).days <= co.MAX_FETCH_DAYS


def test_the_baseline_read_fits_one_request_however_far_back_it_asks(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    # Made on Saturday after the night session: the entry is Monday's first bar.
    _save(store, generated_at="2026-12-19T06:00:00+08:00")
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"))
    item = card.build()["items"][0]
    assert (item["status"], item["entry_time"]) == ("final", "2026-12-21T08:45:00+08:00")
    assert fetch.calls[-1] == ("FUT", "TMFA7", "2026-11-14", "2026-12-21")
    # The first quarter of an hour of six earlier sessions: nothing comes before a session's open.
    assert item["long"]["base"] == {"n": 2 * 6 * 16, "target": 0, "stop": 0, "open": 2 * 6 * 16, "avg_r": 0.0}

    # However far back an interval asks for, one read stays within what the broker serves.
    monkeypatch.setattr(co, "BASELINE_VERSION", co.BASELINE_VERSION + 1)
    monkeypatch.setattr(co, "baseline_days", lambda minutes, per_day: 90)
    card.build()
    assert fetch.calls[-1] == ("FUT", "TMFA7", "2026-10-20", "2026-12-21")


def trading_date(row: dict, closed=()) -> date:
    """The exchange day the broker files a bar under: a night session belongs to the next trading day."""
    opened = datetime.fromisoformat(row["time"])
    day = opened.date()
    if row["session"] == "afterhours" and opened.hour >= 15:
        day += timedelta(days=1)
    while day.weekday() >= 5 or day in closed:
        day += timedelta(days=1)
    return day


class DatedFetch(FakeFetch):
    """Answers as the broker's history does: only the trading days asked for."""

    def __init__(self, rows, closed=()):
        super().__init__(rows)
        self.closed = closed

    def __call__(self, kind, code, start, end):
        self.calls.append((kind, code, start, end))
        return [row for row in self.rows if start <= trading_date(row, self.closed).isoformat() <= end]


@pytest.mark.parametrize(("opens", "nights", "generated_at", "entry_time", "read"), [
    # Monday evening is filed under Tuesday,
    ("20:00", EARLIER + ("2026-12-21",), "2026-12-21T20:59:30+08:00", "2026-12-21T21:00:00+08:00",
     ("2026-11-16", "2026-12-23")),
    # Friday evening under Monday,
    ("20:00", EARLIER, "2026-12-18T20:59:30+08:00", "2026-12-18T21:00:00+08:00", ("2026-11-13", "2026-12-23")),
    # and so is the rest of that night session, after midnight on Saturday.
    ("23:40", EARLIER, "2026-12-19T00:39:30+08:00", "2026-12-19T00:40:00+08:00", ("2026-11-14", "2026-12-23")),
])
def test_an_entry_in_the_night_session_gets_its_baseline_on_a_later_day(
        tmp_path, opens, nights, generated_at, entry_time, read):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=generated_at)
    # Two and a half quiet hours of each night session; the analysis is an hour into the last.
    fetch = DatedFetch([row for day in nights for row in zigzag(f"{day}T{opens}", 150, "afterhours")])
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-23T10:00"))
    result = card.build()
    item = result["items"][0]
    assert (item["status"], item["entry_time"], item["entry"]) == ("final", entry_time, 1000)
    # A read that ended on the entry's own date would stop at that afternoon's close.
    assert fetch.calls[-1] == ("FUT", "TMFA7", *read)
    assert result["errors"] == [] and _baselines(result) == (1, 0, 0)
    # A quarter of an hour either side of the same minute, on every night before.
    entries = 2 * 31 * (len(nights) - 1)
    assert item["long"]["base"] == {"n": entries, "target": 0, "stop": 0, "open": entries, "avg_r": 0.0}


def test_the_night_before_a_long_closure_gets_its_baseline_when_the_exchange_is_open_again(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    # Friday evening still trades, and the exchange then stays closed for eleven days, as it does over
    # the Lunar New Year: that night is filed under the Wednesday it opens again, twelve days on.
    _save(store, generated_at="2026-12-18T20:59:30+08:00")
    closed = {date(2026, 12, day) for day in range(19, 30)}
    rows = [row for day in EARLIER for row in zigzag(f"{day}T20:00", 150, "afterhours")]
    assert trading_date(rows[-1], closed) == date(2026, 12, 30)
    fetch = DatedFetch(rows, closed)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-31T10:00"))
    result = card.build()
    item = result["items"][0]
    assert (item["status"], item["entry_time"]) == ("final", "2026-12-18T21:00:00+08:00")
    # A read that went on ten days past the entry would stop two short of that Wednesday.
    assert fetch.calls[-1] == ("FUT", "TMFA7", "2026-11-13", "2026-12-31")
    assert result["errors"] == [] and _baselines(result) == (1, 0, 0)
    assert item["long"]["base"] == {"n": 372, "target": 0, "stop": 0, "open": 372, "avg_r": 0.0}


def test_the_first_entries_of_the_window_have_an_atr_whatever_else_is_read_with_them(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    # Entries from Saturday the 12th on: the five sessions of the week before, and no more.
    monkeypatch.setattr(co, "baseline_days", lambda minutes, per_day: 9)
    fetch = DatedFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:40"))
    item = card.build()["items"][0]
    # The read starts five days before them, so Monday the 14th has an ATR from its first minute
    # and counts: read from the 12th, its first 42 minutes would have none and four sessions are too few.
    assert fetch.calls[-1] == ("FUT", "TMFA7", "2026-12-07", "2026-12-21")
    assert item["long"]["base"] == {"n": 2 * 5 * 31, "target": 0, "stop": 0, "open": 2 * 5 * 31, "avg_r": 0.0}


@pytest.mark.parametrize("version", [1, 2])
def test_a_baseline_of_an_earlier_version_is_worked_out_again(tmp_path, monkeypatch, version):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY)
    # What the first version of baselines kept: entries from any hour of the two weeks before,
    # and none at all for a side whose read came back short. The second kept none either when
    # the read had lost the weeks before the analysis.
    any_hour = {"n": 600, "target": 212, "stop": 371, "open": 17, "avg_r": -0.03}
    store.save_outcomes({record: QUIET_GRADE | {
        "long": QUIET_GRADE["long"] | {"base": any_hour}, "short": QUIET_GRADE["short"] | {"base": None},
        "base_v": version,
    }})
    monkeypatch.setattr(co, "grade", lambda *args, **kwargs: 1 / 0)  # the grade itself stays
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"))
    item = card.build()["items"][0]
    assert len(fetch.calls) == 1 and co.BASELINE_VERSION == 3
    assert item["long"]["base"] == item["short"]["base"] == QUIET_BASE
    assert {key: item["long"][key] for key in QUIET_GRADE["long"]} == QUIET_GRADE["long"]
    assert store.scorecard_rows()[0]["outcome"]["base_v"] == co.BASELINE_VERSION
    card.build()
    assert len(fetch.calls) == 1


def test_a_baseline_of_an_earlier_version_is_not_shown_while_it_waits_to_be_worked_out_again(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY)
    old = {"n": 600, "target": 212, "stop": 371, "open": 17, "avg_r": -0.03}
    store.save_outcomes({record: QUIET_GRADE | {
        "long": QUIET_GRADE["long"] | {"base": old}, "short": QUIET_GRADE["short"] | {"base": old},
        "base_v": co.BASELINE_VERSION - 1,
    }})
    fetch = FetchSeries(ValueError("富邦尚未連線"), QUIET)
    clock = Clock("2026-12-22T09:00")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    waiting = card.build()
    # The bars could not be read: the record waits, and what the earlier method worked out is not
    # counted as its baseline in the meantime.
    assert _baselines(waiting) == (0, 0, 1) and waiting["errors"] == ["TMFA7：富邦尚未連線"]
    assert "base" not in waiting["items"][0]["short"] and waiting["summary"]["long"]["base"] is None
    clock.wait(minutes=1)
    done = card.build()
    assert _baselines(done) == (1, 0, 0) and done["items"][0]["long"]["base"] == QUIET_BASE


def test_a_side_that_was_not_graded_gets_no_baseline(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY, plan=summary(short_target=""))
    worked = []
    baseline = co.baseline
    monkeypatch.setattr(co, "baseline", lambda *args, **kwargs: worked.append(args[2:5]) or baseline(*args, **kwargs))
    card = co.ChartAnalysisScorecard(store, FakeFetch(QUIET), clock=lambda: at("2026-12-21T10:40"))
    item = card.build()["items"][0]
    assert (item["status"], item["short"]["result"], item["short"]["reason"]) == ("final", "skip", "缺目標價")
    assert item["long"]["base"] == QUIET_BASE and item["short"]["base"] is None
    # Only the graded side was worked out: entry, stop, target.
    assert worked == [(1000, 990, 1010)]


@pytest.mark.parametrize("when", ["2026-12-22T08:59:30", "soon", None])
def test_a_retry_time_that_cannot_be_read_does_not_hold_the_baseline_back(tmp_path, when):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY)
    # No time zone, or no time at all: taken as Taipei time the first would wait six hours more.
    store.save_outcomes({record: QUIET_GRADE | {
        "base_try": {"n": 4, "got": 1, "at": when, "why": "TMFA7：讀回的行情不完整"},
    }})
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"))
    result = card.build()
    assert len(fetch.calls) == 1 and _baselines(result) == (1, 0, 0) and result["errors"] == []


@pytest.mark.parametrize("odd", [
    {"n": 0, "target": 0, "stop": 0, "open": 0, "avg_r": 0.0},
    {"n": 600},
    {"n": 600, "target": 700, "stop": 0, "open": 0, "avg_r": 0.0},
    {"n": 600, "target": 300, "stop": 300, "open": 0, "avg_r": "x"},
    {"n": True, "target": 1, "stop": 0, "open": 0, "avg_r": 0.0},
    "odd",
])
def test_an_odd_stored_baseline_reads_as_none_and_does_not_fail_the_scorecard(tmp_path, odd):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY)
    store.save_outcomes({record: QUIET_GRADE | {
        "long": QUIET_GRADE["long"] | {"base": odd}, "short": QUIET_GRADE["short"] | {"base": QUIET_BASE},
    } | SETTLED})
    fetch = FakeFetch(QUIET)
    result = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00")).build()
    item = result["items"][0]
    assert item["long"]["base"] is None and item["short"]["base"] == QUIET_BASE
    # The analysis favoured the long side; the short side still has its comparison.
    assert result["summary"]["favored"]["base"] is None and result["summary"]["short"]["base"]["n"] == 1
    assert fetch.calls == [] and result["errors"] == []


def test_baselines_share_the_request_s_limit_on_reads(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    for symbol in ("TMFA7", "TXFA7"):
        _save(store, symbol=symbol, generated_at=QUIET_ENTRY)
    monkeypatch.setattr(co, "MAX_FETCHES", 2)
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"))
    # Grading took both reads, so the baselines wait for the next request, which has them to spare.
    assert _baselines(card.build()) == (0, 2, 0) and len(fetch.calls) == 2
    assert _baselines(card.build()) == (2, 0, 0) and len(fetch.calls) == 4


def test_a_baseline_whose_wait_is_over_but_was_not_reached_is_taken_up_next(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    for symbol in ("TMFA7", "TXFA7"):
        _save(store, symbol=symbol, generated_at=QUIET_ENTRY)
    watch = Stopwatch()

    class SlowSeries(FetchSeries):
        seconds = 0

        def __call__(self, kind, code, start, end):
            watch.seconds += self.seconds
            return super().__call__(kind, code, start, end)

    refused = ValueError("富邦尚未連線")
    fetch = SlowSeries(QUIET, QUIET, refused, refused, QUIET, QUIET)
    clock = Clock("2026-12-22T09:00")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock, timer=watch)
    assert _baselines(card.build()) == (0, 0, 2)
    clock.wait(minutes=1)
    fetch.seconds = 9
    # Both waits are over, but the first read takes all the request's seconds. The other record
    # was not tried, so it failed nothing: the next request takes it up, it is not put off again.
    assert _baselines(card.build()) == (1, 1, 0) and len(fetch.calls) == 5
    assert _baselines(card.build()) == (2, 0, 0) and len(fetch.calls) == 6


def _based(day, result, r, target, n=100, avg=0.0, bias="bullish", clock="09:01"):
    item = _item(bias, (result, r), ("skip", None))
    item["entry_time"] = f"{day}T{clock}:00+08:00"
    item["long"]["base"] = {"n": n, "target": target, "stop": n - target, "open": 0, "avg_r": avg}
    return item


def test_summarize_sets_the_graded_sides_against_random_entries():
    items = [
        _based("2026-12-18", "target", 0.5, 80, avg=0.02),
        _based("2026-12-21", "stop", -1.0, 60, avg=-0.04),
        _based("2026-12-21", "target", 0.5, 30, n=50),
        _item("bullish", ("target", 0.5), ("skip", None)),  # no baseline: left out of the comparison
    ]
    base = co.summarize(items)["favored"]["base"]
    # Random entries would reach 0.8 + 0.6 + 0.6 targets; these three reached two.
    assert (base["n"], base["target"], base["expected"], base["excess"]) == (3, 2, 2.0, 0.0)
    assert base["avg_r"] == -0.01
    # Gaps by entry day are +0.2 and -0.6 + 0.4: sqrt(2 * (0.04 + 0.04)) / 3.
    assert base["excess_se"] == pytest.approx(0.1333, abs=1e-4) and base["days"] == 2
    # One entry day cannot say how much days differ.
    one_day = co.summarize(items[1:3])["favored"]["base"]
    assert (one_day["n"], one_day["excess"], one_day["excess_se"], one_day["days"]) == (2, -0.1, None, 1)
    assert co.summarize(items[3:])["favored"]["base"] is None


def test_one_night_session_counts_as_one_entry_day():
    # Monday's day session, then the night session that opens that afternoon and runs past midnight.
    night = [
        _based("2026-12-21", "target", 0.5, 80, clock="13:30"),
        _based("2026-12-21", "stop", -1.0, 60, clock="23:50"),
        _based("2026-12-22", "target", 0.5, 30, n=50, clock="00:10"),
    ]
    assert co.summarize(night)["favored"]["base"]["days"] == 1
    # Tuesday's day session is another day.
    assert co.summarize(night + [_based("2026-12-22", "stop", -1.0, 50)])["favored"]["base"]["days"] == 2


@pytest.mark.parametrize(("kind", "interval", "session_mode", "days"), [
    # An hour, or five, of a chart that trades nineteen hours a day mostly ends on the day it began;
    ("FUT", "3m", "all", 1),
    ("FUT", "15m", "all", 1),
    # ten hours end on the next one as often as not, which counts as reaching it.
    ("FUT", "30m", "all", 2),
    ("FUT", "60m", "all", 2),
    # Six 4h bars a day: the twentieth closes three days on, from all but the last of them.
    ("FUT", "4h", "all", 4),
    # Without the night session there are five hours a day: twenty 15m bars are a whole day, so a
    # walk entered after the first of them ends on the next one.
    ("FUT", "5m", "day", 1),
    ("FUT", "15m", "day", 2),
    ("FUT", "30m", "day", 3),
    ("FUT", "60m", "day", 5),
    # Bars start again at the open, so those five hours hold three 2h bars and two 4h bars, not 2.5 and 1.25.
    ("FUT", "120m", "day", 7),
    ("FUT", "4h", "day", 10),
    # Two hundred minutes of a stock's 270 more often than not; an hour and forty less often.
    ("STK", "10m", "all", 2),
    ("STK", "5m", "all", 1),
    ("STK", "60m", "all", 5),
    ("STK", "4h", "all", 10),
    # Records that are not graded have no walk to speak of.
    ("FUT", "1d", "all", 1),
    ("OPT", "5m", "all", 1),
])
def test_how_many_days_a_walk_reaches(kind, interval, session_mode, days):
    row = {"security_type": kind, "interval": interval, "session_mode": session_mode}
    assert co._walk_days(row) == days


SESSIONS = {"FUT": (("08:45", 300, "regular"), ("15:00", 840, "afterhours")), "STK": (("09:00", 270, "regular"),)}


def _days_reached(kind: str, interval: str, session_mode: str) -> float:
    """Days a walk reaches, its entry day included, counted on the bars and averaged over a day's minutes."""
    day, days = date(2026, 11, 2), []
    while len(days) < 14:
        days += [day.isoformat()] if day.weekday() < 5 else []
        day += timedelta(days=1)
    rows = [row for day in days for opens, count, session in SESSIONS[kind]
            for row in zigzag(f"{day}T{opens}", count, session)]
    bars = co.parse_bars(rows, day_only=kind == "STK" or session_mode == "day")
    flags = co.closing_flags(bars, kind, co._interval_minutes(interval), LATER, 0, len(bars) - 1)
    closes = [index for index, closing in enumerate(flags) if closing]
    entered = [co._entry_day(bar["time"].isoformat()) for bar in bars]
    # The walk is over at the twentieth interval bar to close, as in grade_side.
    reached = [days.index(entered[closes[bisect_left(closes, start) + co.HORIZON_BARS - 1]]) + 1
               for start, on in enumerate(entered) if on == days[0]]
    return sum(reached) / len(reached)


# No chart has 32m bars, but only there does it show that a day's bars are counted from the day
# session on, the way an entry's day is.
@pytest.mark.parametrize("interval", [
    "1m", "2m", "3m", "5m", "10m", "15m", "20m", "30m", "32m", "45m", "60m", "90m", "120m", "4h"])
@pytest.mark.parametrize(("kind", "session_mode"), [("FUT", "all"), ("FUT", "day"), ("STK", "all")])
def test_the_days_a_walk_reaches_are_those_its_bars_take_to_close(kind, session_mode, interval):
    row = {"security_type": kind, "interval": interval, "session_mode": session_mode}
    assert co._walk_days(row) == math.floor(_days_reached(kind, interval, session_mode) + 0.5)


WEEK = ("2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18", "2026-12-21")


def _error(walks, days=WEEK):
    """The baseline gap's error for one side a day: the first half reach the target, the rest do not."""
    half = len(days) // 2
    items = [_based(day, "target" if number < half else "stop", 0.5 if number < half else -1.0, 50)
             | {"walk_days": walks.get(number)} for number, day in enumerate(days)]
    base = co.summarize(items)["favored"]["base"]
    assert (base["n"], base["excess"], base["days"]) == (len(days), 0.0, len(days))
    return base["excess_se"], base["span"]


def test_a_walk_that_lasts_past_its_entry_day_shares_its_error_with_the_days_it_runs_into():
    # Random entries reach half; each day is half a side over or under: sqrt(6 * 0.25 * 6 / 5) / 6.
    assert _error({}) == (0.2236, 1.0)
    # Monday's walk lasts into Tuesday, which went the same way: twice a quarter more.
    assert _error({0: 2}) == (0.2582, 1.17)
    # Lasting into Wednesday as well, another quarter twice. A walk of three days stops short of Thursday,
    assert _error({0: 3}) == (0.2887, 1.33)
    # which went the other way and takes a quarter back.
    assert _error({0: 4}) == (0.2582, 1.5)
    # Friday's walk runs into the Monday after the weekend.
    assert _error({4: 2}) == (0.2582, 1.17)
    # A walk says nothing about the days before it: Tuesday's lasting two days adds Wednesday, not Monday.
    assert _error({1: 2}) == (0.2582, 1.17)
    # Two walks of the same length entered on one day both run on. With two sides on the first two
    # and the last two days, those days are a whole side over or under and the middle two half a side:
    # 4 * 1 + 2 * 0.25 on their own, and twice Monday's 1 times Tuesday's 1 more.
    pairs = [_based(day, "target" if number < 3 else "stop", 0.5, 50) | {"walk_days": 2 if number == 0 else 1}
             for number, day in enumerate(WEEK) for _ in range(2 if number in (0, 1, 4, 5) else 1)]
    assert co.summarize(pairs)["favored"]["base"]["excess_se"] == round(math.sqrt((4.5 + 2) * 6 / 5) / 10, 4)
    # Walks of different lengths entered on one day each reach as far as they last.
    two = [_based("2026-12-14", "target", 0.5, 50) | {"walk_days": 3}]
    items = two + [_based(day, "target" if number < 3 else "stop", 0.5, 50) | {"walk_days": 2 if number == 0 else 1}
                   for number, day in enumerate(WEEK)]
    base = co.summarize(items)["favored"]["base"]
    # Gaps are +0.5 four times and -0.5 three times, 1/14 each off the mean; Monday holds two of them.
    mean = 0.5 / 7
    monday, up, down = 2 * (0.5 - mean), 0.5 - mean, -0.5 - mean
    spread = monday ** 2 + 2 * up ** 2 + 3 * down ** 2 + 2 * (monday * up + up * up)
    assert base["excess_se"] == pytest.approx(math.sqrt(spread * 6 / 5) / 7, abs=1e-4)
    assert base["span"] == round((3 + 2 + 5) / 7, 2)


def test_days_a_walk_runs_into_never_make_the_error_smaller():
    # Wednesday's walk lasts into Thursday and Friday, which went the other way.
    assert _error({2: 3}) == (0.2236, 1.33)
    # A day nobody entered on is not there to share with: without Tuesday, Monday's two days end
    # alone, and Wednesday is not taken for the day after. sqrt(4 * 0.25 * 4 / 3) / 4.
    assert _error({0: 2}, WEEK[:1] + WEEK[2:5]) == (0.2887, 1.25)
    # An entry day that cannot be read is a day of its own and shares nothing.
    odd = [_based("2026-12-14", "target", 0.5, 50) | {"walk_days": 9, "entry_time": "soon"},
           _based("2026-12-15", "stop", -1.0, 50)]
    assert co.summarize(odd)["favored"]["base"]["excess_se"] == round(math.sqrt(2 * 0.25 * 2) / 2, 4)


# --- route ------------------------------------------------------------------------------

def test_scorecard_route_requires_a_session_and_returns_totals(tmp_path):
    research = ResearchStore(tmp_path / "research.sqlite3")
    app = create_app(Config(), launch_token="launch", passkey_store=PasskeyStore(tmp_path / "passkeys.db"),
                     research_store=research)
    with TestClient(app) as client:
        assert client.get("/api/v1/ai/chart-analysis-scorecard").status_code == 401
        token = app.state.session.issue()
        headers = {"Authorization": f"Bearer {token}"}
        _save(app.state.chart_analysis_store, symbol="TXO", security_type="OPT")
        response = client.get("/api/v1/ai/chart-analysis-scorecard?limit=10", headers=headers)
        assert response.status_code == 200
        body = response.json()
        assert body["summary"]["ungraded"] == 1
        assert body["items"][0]["reason"] == "只評期貨與股票"
        assert (body["baseline_days"], body["baseline_near"]) == ([30, 45], 15)
        assert (body["baseline_pending"], body["baseline_waiting"]) == (0, 0)
        assert body["summary"]["favored"]["base"] is None


# --- plans graded as written -------------------------------------------------------

def plan_job(long=None, short=None, **kwargs):
    """A job whose summary names its own prices; a side given as (entry, stop, target)."""
    def prices(plan):
        return None if plan is None else dict(zip(("entry", "stop", "target"), plan))
    planned = job(**kwargs)
    planned["summary"] = planned["summary"] | {"trade_plans": {"long": prices(long), "short": prices(short)}}
    return planned


def graded(planned, rows, *, now=LATER, complete=False):
    return co.grade(planned, co.parse_bars(rows, day_only=False), now=now, data_complete=complete)


def test_a_planned_side_waits_for_its_entry_price_and_uses_its_own_stop_and_target():
    # Entered at 995 on the pullback, not at the 1,000 the analysis was made at.
    rows = rows_from("2026-12-21T09:01", [1000, (1000, 1001, 994, 996), (996, 1006, 996, 1005)])
    out = graded(plan_job(long=(995, 985, 1005)), rows)
    assert out["entry"] == 1000
    long = out["long"]
    assert (long["how"], long["entry"], long["stop"], long["target"]) == ("plan", 995, 985, 1005)
    assert long["entry_time"].startswith("2026-12-21T09:02")
    assert (long["result"], long["exit"], long["r"]) == ("target", 1005, 1.0)
    # The summary's invalidation levels and target text are not read for a record with plans.
    assert out["short"] == co._skip("這一邊沒有計畫")


def test_the_bar_a_plan_is_entered_on_does_not_reach_its_target():
    # 09:02 trades at the entry and at the target; which came first is not known.
    rows = rows_from("2026-12-21T09:01", [1000, (1000, 1006, 994, 996), 996, 996])
    assert graded(plan_job(long=(995, 985, 1005)), rows)["long"]["result"] == "pending"


def test_an_entry_above_the_market_is_entered_on_the_way_up():
    rows = rows_from("2026-12-21T09:01", [1000, (1000, 1004, 1000, 1003), (1003, 1012, 1003, 1010)])
    long = graded(plan_job(long=(1003, 995, 1011)), rows)["long"]
    assert (long["entry"], long["result"], long["exit"], long["r"]) == (1003, "target", 1011, 1.0)
    short = graded(plan_job(short=(1003, 1011, 995)), rows)["short"]
    assert (short["entry"], short["entry_time"][:16]) == (1003, "2026-12-21T09:02")


def test_a_gap_across_the_entry_is_entered_at_the_open():
    rows = rows_from("2026-12-21T09:01", [1000, (992, 993, 991, 992), 992, 992])
    long = graded(plan_job(long=(995, 985, 1005)), rows)["long"]
    assert (long["entry"], long["result"]) == (992, "pending")
    # A gap that lands beyond the stop leaves no trade to take.
    beyond = graded(plan_job(long=(995, 993, 1005)), rows)["long"]
    assert (beyond["result"], beyond["reason"], beyond["entry_time"]) == ("no_fill", "開盤就跳過計畫的停損或目標", None)


@pytest.mark.parametrize(("plan", "prices", "reason"), [
    # A breakout entry whose stop is closed beyond first: 09:05 closes its 3m bar at 994.
    ({"long": (1003, 995, 1011)}, [1000, 999, 998, 997, 994], "還沒到進場價就先失效"),
    ({"short": (997, 1005, 989)}, [1000, 1001, 1002, 1003, 1006], "還沒到進場價就先失效"),
    ({"long": (995, 985, 1005)}, [1000] * 61, "20 根內沒到進場價"),
])
def test_a_plan_whose_entry_never_trades_is_not_entered(plan, prices, reason):
    out = graded(plan_job(**plan), rows_from("2026-12-21T09:01", prices))
    side = out["long" if "long" in plan else "short"]
    assert (side["result"], side["reason"], side["r"], side["exit"]) == ("no_fill", reason, None, None)
    assert out["status"] == "final"


def test_price_reaching_the_target_first_does_not_cancel_a_plan():
    # The target is touched at 09:02, before the pullback; the order still rests at 995.
    rows = rows_from("2026-12-21T09:01", [1000, (1000, 1006, 999, 1005), (1005, 1005, 994, 996), (996, 1006, 996, 1004)])
    long = graded(plan_job(long=(995, 985, 1005)), rows)["long"]
    assert (long["entry_time"][:16], long["result"], long["r"]) == ("2026-12-21T09:03", "target", 1.0)
    # So does a plan whose target price is already behind the market when it is made.
    late = graded(plan_job(long=(995, 985, 999)), rows)["long"]
    assert (late["entry"], late["result"], late["exit"]) == (995, "target", 999)


def test_a_plan_still_waiting_is_pending_until_no_more_bars_can_come():
    rows = rows_from("2026-12-21T09:01", [1000, 1001, 1002])
    now = at("2026-12-21T09:04")
    waiting = graded(plan_job(long=(995, 985, 1005)), rows, now=now)
    assert (waiting["status"], waiting["long"]["result"], waiting["long"]["r"]) == ("pending", "pending", None)
    done = graded(plan_job(long=(995, 985, 1005)), rows, now=now, complete=True)
    assert (done["status"], done["long"]["result"], done["long"]["reason"]) == ("final", "no_fill", "行情結束前沒到進場價")
    # One entered before the bars ran out is closed at the last of them.
    held = graded(plan_job(long=(1001, 991, 1011)), rows, now=now, complete=True)
    assert (held["long"]["result"], held["long"]["exit"], held["long"]["r"]) == ("open", 1002, 0.1)


def test_a_plan_can_be_entered_late_in_the_wait_and_still_gets_its_whole_walk():
    # 3m bars: the wait's twentieth close is the 09:59 bar. Entered at 09:58, inside that bar,
    # whose close counts as the walk's first as an entry's own bar always does; the twentieth is 10:56.
    prices = [1000] * 57 + [(1000, 1000, 995, 996)] + [996] * 70
    out = graded(plan_job(long=(995, 985, 1005)), rows_from("2026-12-21T09:01", prices))
    assert out["long"]["entry_time"].startswith("2026-12-21T09:58")
    assert (out["long"]["result"], out["long"]["exit_time"][:16]) == ("open", "2026-12-21T10:56")


def test_plans_with_no_usable_side_are_not_graded():
    rows = rows_from("2026-12-21T09:01", [1000] * 5)
    out = graded(plan_job(), rows)
    assert (out["status"], out["reason"]) == ("ungraded", "多空都沒有計畫可評")
    # Stored prices out of trade order, or a stop on top of the entry, are refused again here.
    odd = plan_job(long=(995, 985, 1005))
    odd["summary"]["trade_plans"]["long"]["stop"] = 999
    assert graded(odd, rows)["long"]["reason"] == "這一邊沒有計畫"
    assert graded(plan_job(long=(995, 994.9, 1005)), rows)["long"]["reason"] == "停損距離太近"


def test_a_planned_record_reads_bars_for_the_wait_and_the_walk():
    base = {"id": "r1", "symbol": "TMFA7", "security_type": "FUT", "interval": "4h", "session_mode": "day",
            "generated_at": "2026-12-21T09:00:00+08:00"}
    plain, _ = co.prepare(base | {"summary": summary()})
    planned, _ = co.prepare(base | {"summary": summary() | {"trade_plans": {"long": None, "short": None}}})
    assert (planned["last"] - planned["first"]).days > (plain["last"] - plain["first"]).days
    assert co._walk_days(base | {"summary": planned["summary"]}) > co._walk_days(base | {"summary": summary()})


def test_the_stop_distance_and_baseline_of_a_planned_side_are_taken_from_its_own_entry():
    frame = {"bars": [{"time": at("2026-12-21T09:01")}], "atr": [4.0]}
    entered = {"start": at("2026-12-21T09:00:30"), "entered": at("2026-12-21T09:01")}
    outcome = {"entry": 1000.0,
               "long": {"result": "target", "entry": 995.0, "stop": 985.0, "target": 1005.0, "how": "plan"},
               "short": {"result": "no_fill", "entry": 1004.0, "stop": 1012.0, "target": 990.0, "how": "plan"}}
    assert co.stop_risks(entered, frame, outcome) == {"long": 2.5}


def test_totals_count_planned_sides_and_those_entered():
    def item(long_, short_):
        return _item("bullish", (long_, 1.0 if long_ == "target" else None), (short_, None)) | {}
    items = [item("target", "no_fill"), item("no_fill", "skip")]
    for entry in items:
        for side in ("long", "short"):
            if entry[side]["result"] != "skip":
                entry[side]["how"] = "plan"
    totals = co.summarize(items + [_item("bullish", ("target", 2.0), ("stop", -1.0))])
    assert totals["plans"] == {"sides": 3, "filled": 1}
    # A side that was never entered is in no total.
    assert totals["favored"]["n"] == 2 and totals["short"]["n"] == 1


def test_scorecard_settles_a_planned_record_no_side_of_which_was_entered(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    plan = summary() | {"trade_plans": {"long": {"entry": 995, "stop": 985, "target": 1005}, "short": None}}
    _save(store, plan=plan)
    fetch = FakeFetch(rows_from("2026-12-21T09:01", [1000] * 70))
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:40"))
    result = card.build()
    item = result["items"][0]
    assert (item["status"], item["long"]["result"], item["long"]["reason"]) == ("final", "no_fill", "20 根內沒到進場價")
    # Nothing was entered, so no weeks are read for a baseline and nothing waits for one.
    assert len(fetch.calls) == 1 and result["errors"] == [] and _baselines(result)[1:] == (0, 0)
    assert result["summary"]["plans"] == {"sides": 1, "filled": 0}
    assert store.scorecard_rows()[0]["summary"]["trade_plans"] == plan["trade_plans"]
    card.build()
    assert len(fetch.calls) == 1


def test_the_bar_that_enters_a_plan_can_close_its_interval_beyond_the_stop():
    # 09:02 is the last minute of its 3m bar: it trades through the entry and closes below the stop.
    rows = rows_from("2026-12-21T09:01", [1000, (1000, 1000, 980, 983), 990, 990, 990, (990, 1006, 990, 1005)])
    long = graded(plan_job(long=(995, 985, 1005)), rows)["long"]
    assert (long["result"], long["exit"], long["r"]) == ("stop", 983, -1.2)
    assert long["entry_time"][:16] == long["exit_time"][:16] == "2026-12-21T09:02"
    # A minute earlier it is not a close of the interval, and the side is walked on.
    early = rows_from("2026-12-21T09:00", [1000, (1000, 1000, 980, 983), 990, 990])
    assert graded(plan_job(long=(995, 985, 1005), start="2026-12-21T08:59:30"), early)["long"]["result"] == "pending"


def test_a_plan_record_graded_at_the_analysis_by_another_server_is_graded_again(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    plan = summary() | {"trade_plans": {"long": {"entry": 995, "stop": 985, "target": 1005}, "short": None}}
    record = _save(store, plan=plan)
    plain = _save(store, generated_at="2026-12-21T09:00:40+08:00")
    rows = rows_from("2026-12-21T09:01", [1000, (1000, 1012, 1000, 1011)] + [1000] * 70)
    # What a server that knows nothing of plan prices keeps: both entered at 1,000.
    old = co.grade(job(), co.parse_bars(rows, day_only=False), now=LATER, data_complete=False)
    assert old["status"] == "final" and "plans" not in old
    store.save_outcomes({record: old, plain: old})
    card = co.ChartAnalysisScorecard(store, FakeFetch(rows), clock=lambda: at("2026-12-21T11:40"))
    by_id = {item["id"]: item for item in card.build()["items"]}
    assert (by_id[record]["long"]["how"], by_id[record]["long"]["result"]) == ("plan", "no_fill")
    assert by_id[record]["short"]["reason"] == "這一邊沒有計畫"
    # A record without plan prices keeps the grade it has.
    assert by_id[plain]["long"]["result"] == "target" and "how" not in by_id[plain]["long"]
    saved = {row["id"]: row["outcome"] for row in store.scorecard_rows()}
    assert saved[record]["plans"] is True and "plans" not in saved[plain]
