from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
import json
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

def _save(store, *, symbol="TMFA7", security_type="FUT", generated_at="2026-12-21T09:00:30+08:00", **extra):
    body = ChartAnalysisRecordCreate(
        symbol=symbol, security_type=security_type, interval="3m", provider="claude",
        provider_label="Claude CLI", summary=summary(), generated_at=generated_at, **extra,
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
    # The grade reads from the analysis on; its baseline then reads the days before, once.
    assert fetch.calls == [("FUT", "TMFA7", "2026-12-21", "2026-12-21"), ("FUT", "TMFA7", "2026-11-21", "2026-12-21")]
    by_id = {item["id"]: item for item in first["items"]}
    assert by_id[done]["status"] == "final" and by_id[done]["long"]["result"] == "target"
    assert by_id[done]["provider_label"] == "Claude CLI"
    assert by_id[later]["status"] == "pending"
    assert first["summary"]["final"] == 1 and first["summary"]["ungraded"] == 1
    assert first["horizon_bars"] == co.HORIZON_BARS and first["errors"] == []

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
QUIET_READ = ("FUT", "TMFA7", "2026-11-21", "2026-12-21")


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
    # A 3m chart reads thirty days back, up to the day of the entry.
    assert fetch.calls == [("FUT", "TMFA7", "2026-12-21", "2026-12-21"), QUIET_READ]
    assert first["baseline_days"] == [co.BASELINE_DAYS, co.BASELINE_MAX_DAYS] == [30, 45]
    assert first["baseline_near"] == co.BASELINE_NEAR == 15
    item = first["items"][0]
    assert (item["status"], item["entry"], item["long"]["result"]) == ("final", 1000, "open")
    assert item["long"]["base"] == item["short"]["base"] == QUIET_BASE
    assert first["summary"]["favored"]["base"] == {
        "n": 1, "target": 0, "expected": 0.0, "avg_r": 0.0, "excess": 0.0, "excess_se": None, "days": 1,
    }
    assert _baselines(first) == (1, 0, 0)
    assert store.scorecard_rows()[0]["outcome"]["base_v"] == co.BASELINE_VERSION

    again = card.build()
    assert len(fetch.calls) == 2
    assert again["items"][0]["long"]["base"] == QUIET_BASE


def test_a_grade_saved_before_baselines_keeps_its_result_and_gains_one(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    record = _save(store, generated_at=QUIET_ENTRY)
    # What METHOD_VERSION 1 stored for this analysis before baselines existed.
    saved = {
        "v": 1, "status": "final", "reason": None, "entry": 1000.0, "entry_time": "2026-12-21T09:09:00+08:00",
        "long": {"reason": None, "target": 1010.0, "stop": 990.0, "result": "open", "exit": 1001.0,
                 "exit_time": "2026-12-21T10:08:00+08:00", "r": 0.1},
        "short": {"reason": None, "target": 990.0, "stop": 1010.0, "result": "open", "exit": 1001.0,
                  "exit_time": "2026-12-21T10:08:00+08:00", "r": -0.1},
    }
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
    assert kept == saved | {side: saved[side] | {"base": QUIET_BASE} for side in co.SIDES} | {
        "base_v": co.BASELINE_VERSION,
    }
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
    assert kept["base_try"] == {"n": 1, "at": "2026-12-21T10:40:00+08:00", "why": "TMFA7：富邦尚未連線"}

    # Asked again at once, the bars that just failed are left alone; why they failed is still said.
    again = card.build()
    assert len(fetch.calls) == 2 and again["errors"] == ["TMFA7：富邦尚未連線"] and _baselines(again) == (0, 0, 1)
    clock.wait(minutes=1)
    later = card.build()
    assert len(fetch.calls) == 3 and later["errors"] == [] and _baselines(later) == (1, 0, 0)
    assert later["items"][0]["long"]["base"] == QUIET_BASE
    assert "base_try" not in store.scorecard_rows()[0]["outcome"]


def test_a_baseline_that_keeps_failing_waits_longer_each_time_and_is_given_up(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    assert (co.BASELINE_RETRY_MINUTES, co.BASELINE_TRIES) == ((1, 10, 60, 360, 1440), 8)
    fetch = FetchSeries(QUIET, *[ValueError("歷史行情查詢失敗；請確認行情權限、連線與日期")] * 8)
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    result = card.build()
    reads = 2
    for minutes in (1, 10, 60, 360, 1440, 1440, 1440):
        assert _baselines(result) == (0, 0, 1)
        # A second short of the wait, nothing is read.
        clock.wait(minutes=minutes, seconds=-1)
        early = card.build()
        assert _baselines(early) == (0, 0, 1) and len(fetch.calls) == reads
        assert early["errors"] == ["TMFA7：歷史行情查詢失敗；請確認行情權限、連線與日期"]
        clock.wait(seconds=1)
        result = card.build()
        reads += 1
        assert len(fetch.calls) == reads
        assert result["errors"] == ["TMFA7：歷史行情查詢失敗；請確認行情權限、連線與日期"]
    # The eighth failure is the last: the grade stays, without a baseline, and is not read for again.
    assert _baselines(result) == (1, 0, 0) and result["items"][0]["long"]["base"] is None
    kept = store.scorecard_rows()[0]["outcome"]
    assert kept["base_v"] == co.BASELINE_VERSION and "base_try" not in kept
    assert (kept["status"], kept["long"]["result"]) == ("final", "open")
    clock.wait(days=30)
    assert card.build()["errors"] == [] and len(fetch.calls) == reads


def test_a_read_that_stops_before_the_analysis_is_not_taken_for_too_little_history(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    # The broker answers the baseline read without Monday, then with nothing at all, then in full.
    fetch = FetchSeries(QUIET, [row for row in QUIET if row["time"] < "2026-12-21"], [], QUIET)
    clock = Clock("2026-12-21T10:40")
    card = co.ChartAnalysisScorecard(store, fetch, clock=clock)
    first = card.build()
    # The grade proves there were bars after the analysis, so the read is tried again
    # instead of leaving the grade without a baseline for good.
    assert first["errors"] == ["TMFA7：讀回的行情不完整"] and _baselines(first) == (0, 0, 1)
    assert "base_v" not in store.scorecard_rows()[0]["outcome"]
    clock.wait(minutes=1)
    assert _baselines(card.build()) == (0, 0, 1)
    assert store.scorecard_rows()[0]["outcome"]["base_try"]["n"] == 2
    clock.wait(minutes=10)
    third = card.build()
    assert _baselines(third) == (1, 0, 0) and third["items"][0]["long"]["base"] == QUIET_BASE
    assert third["errors"] == [] and len(fetch.calls) == 4


def test_a_baseline_that_cannot_be_worked_out_is_put_off_without_failing_the_scorecard(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    monkeypatch.setattr(co, "baseline", lambda *args, **kwargs: 1 / 0)
    card = co.ChartAnalysisScorecard(store, FakeFetch(QUIET), clock=lambda: at("2026-12-21T10:40"))
    result = card.build()
    assert result["items"][0]["status"] == "final" and _baselines(result) == (0, 0, 1)
    assert result["errors"] == ["TMFA7：隨機對照計算失敗"]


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


def test_a_grade_with_too_little_history_is_kept_without_a_baseline_and_not_read_again(tmp_path):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    _save(store, generated_at=QUIET_ENTRY)
    # Only Monday: the analysis is there, but no days before it to enter on.
    fetch = FakeFetch(zigzag("2026-12-21T08:45", 106))
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-21T10:40"))
    first = card.build()
    item = first["items"][0]
    assert item["status"] == "final" and item["long"]["base"] is None and item["short"]["base"] is None
    assert _baselines(first) == (1, 0, 0)
    assert card.build()["summary"]["favored"]["base"] is None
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
    add_baseline = co.add_baseline

    def five_seconds_each(*args):
        watch.seconds += 5
        return add_baseline(*args)

    monkeypatch.setattr(co, "add_baseline", five_seconds_each)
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


def test_the_baseline_read_ends_on_the_entry_day_and_fits_one_request(tmp_path, monkeypatch):
    store = ChartAnalysisStore(ResearchStore(tmp_path / "research.sqlite3"))
    # Made on Saturday after the night session: the entry is Monday's first bar.
    _save(store, generated_at="2026-12-19T06:00:00+08:00")
    fetch = FakeFetch(QUIET)
    card = co.ChartAnalysisScorecard(store, fetch, clock=lambda: at("2026-12-22T09:00"))
    item = card.build()["items"][0]
    assert (item["status"], item["entry_time"]) == ("final", "2026-12-21T08:45:00+08:00")
    assert fetch.calls[-1] == ("FUT", "TMFA7", "2026-11-19", "2026-12-21")
    # The first quarter of an hour of six earlier sessions: nothing comes before a session's open.
    assert item["long"]["base"] == {"n": 2 * 6 * 16, "target": 0, "stop": 0, "open": 2 * 6 * 16, "avg_r": 0.0}

    # However far back an interval asks for, one read stays within what the broker serves.
    monkeypatch.setattr(co, "BASELINE_VERSION", co.BASELINE_VERSION + 1)
    monkeypatch.setattr(co, "baseline_days", lambda minutes, per_day: 90)
    card.build()
    assert fetch.calls[-1] == ("FUT", "TMFA7", "2026-10-20", "2026-12-21")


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
