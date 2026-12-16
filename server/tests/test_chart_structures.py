from types import SimpleNamespace

import pytest

from fubon_bridge.chart_analysis import ChartAnalysisRequest, build_chart_prompt
from fubon_bridge.chart_structures import (
    Zone,
    detect_fvgs,
    detect_order_blocks,
    nearest_zones,
)


def bars(*ohlc):
    return [SimpleNamespace(open=o, high=h, low=l, close=c) for o, h, l, c in ohlc]


def mirror(items):
    return [
        SimpleNamespace(open=200 - b.open, high=200 - b.low, low=200 - b.high, close=200 - b.close)
        for b in items
    ]


GAP = bars((99, 100, 98, 99), (100, 110, 99, 109), (109, 112, 105, 111))


def test_bullish_and_bearish_fvg():
    assert detect_fvgs(GAP, atr=4) == [Zone("bull", 100, 105, 1, False)]
    assert detect_fvgs(mirror(GAP), atr=4) == [Zone("bear", 95, 100, 1, False)]


def test_partial_fill_trims_the_zone():
    later = bars((111, 112, 103, 108))
    assert detect_fvgs(GAP + later, atr=4) == [Zone("bull", 100, 103, 1, True)]
    assert detect_fvgs(mirror(GAP + later), atr=4) == [Zone("bear", 97, 100, 1, True)]


def test_filled_fvg_is_dropped():
    assert detect_fvgs(GAP + bars((111, 112, 100, 101)), atr=4) == []


def test_small_gap_and_missing_volatility_are_ignored():
    assert detect_fvgs(GAP, atr=40) == []
    assert detect_fvgs(GAP, atr=0) == []


# Swing high 110 at index 2, a bearish candle at 5, then a close through 110 at 6.
BREAK = bars(
    (100, 102, 99, 101), (101, 105, 100, 104), (104, 110, 103, 106), (106, 107, 101, 102),
    (102, 104, 99, 103), (103, 104, 97, 98), (98, 116, 98, 115),
)


def test_bullish_and_bearish_order_block():
    assert detect_order_blocks(BREAK, atr=4) == [Zone("bull", 97, 104, 5, False)]
    assert detect_order_blocks(mirror(BREAK), atr=4) == [Zone("bear", 96, 103, 5, False)]


def test_retested_order_block_is_marked():
    assert detect_order_blocks(BREAK + bars((115, 116, 103, 112)), atr=4) == [
        Zone("bull", 97, 104, 5, True)
    ]


def test_order_block_is_dropped_after_close_through_it():
    assert detect_order_blocks(BREAK + bars((115, 116, 90, 95)), atr=4) == []


def test_order_block_needs_displacement_and_a_break():
    assert detect_order_blocks(BREAK, atr=20) == []
    no_break = BREAK[:-1] + bars((98, 109, 98, 108))
    assert detect_order_blocks(no_break, atr=4) == []


def test_nearest_zones_prefers_the_closest_to_price():
    zones = [Zone("bull", p, p + 1, p, False) for p in (10, 50, 90, 99, 130)]
    assert [z.bottom for z in nearest_zones(zones, price=100)] == [99, 90, 130]


def request(interval, items):
    start = 1_750_000_000
    return ChartAnalysisRequest(
        symbol="TXF", interval=interval,
        candles=[
            {"time": start + i * 300, "open": o, "high": h, "low": l, "close": c, "volume": 1}
            for i, (o, h, l, c) in enumerate(items)
        ],
    )


FLAT = [(99, 100, 98, 99)] * 20
JUMP = [(100, 110, 99, 109), (109, 112, 105, 111)]


def test_prompt_lists_detected_zones():
    _, user = build_chart_prompt(request("5m", FLAT + JUMP), now=2_000_000_000)
    assert "【價格結構區間" in user
    assert "多方 FVG 100–105" in user


def test_prompt_says_so_when_there_are_no_zones():
    _, user = build_chart_prompt(request("5m", FLAT), now=2_000_000_000)
    assert "- FVG：無符合條件的區間" in user
    assert "- OB：無符合條件的區間" in user


def test_prompt_ignores_the_forming_bar():
    req = request("5m", FLAT + JUMP)
    _, user = build_chart_prompt(req, now=req.candles[-2].time - 8 * 3600 + 1)
    assert "- FVG：無符合條件的區間" in user


@pytest.mark.parametrize("focus", ["overview", "entry_exit", "structure", "risk"])
def test_prompt_orders_the_analysis_for_every_focus(focus):
    req = request("5m", FLAT).model_copy(update={"focus": focus})
    system, user = build_chart_prompt(req, now=2_000_000_000)
    assert "結構 → 區間 → 進出場" in system
    # 風險檢核的 direction 改列不做的理由；判讀順序仍與其他視角相同。
    lines = ("- 不做 1：", "- 不做 2：", "- 不做 3：") if focus == "risk" else ("- 結構：", "- 區間：", "- 動能：")
    assert all(line in user for line in lines)


def test_shared_fixture_matches():
    # The chart indicator (src/lib/chart-structures.ts) is tested against the same file.
    import json
    from dataclasses import asdict
    from pathlib import Path

    cases = json.loads((Path(__file__).parent / "fixtures/chart-structures.json").read_text())
    for case in cases:
        items = bars(*case["bars"])
        assert [asdict(z) for z in detect_fvgs(items, case["atr"])] == case["fvg"]
        assert [asdict(z) for z in detect_order_blocks(items, case["atr"])] == case["ob"]


@pytest.mark.parametrize(
    ("interval", "label", "end"),
    [
        ("1D", (2026, 12, 16), (2026, 12, 17)),
        ("1W", (2026, 12, 14), (2026, 12, 21)),
        ("1M", (2026, 12, 1), (2027, 1, 1)),
    ],
)
def test_prompt_ignores_the_last_bar_until_its_period_is_over(interval, label, end):
    from datetime import datetime, timezone

    def utc(parts):
        return int(datetime(*parts, tzinfo=timezone.utc).timestamp())

    items = FLAT + JUMP
    req = ChartAnalysisRequest(
        symbol="TXF", interval=interval,
        candles=[
            {"time": utc(label) - (len(items) - 1 - i) * 86400,
             "open": o, "high": h, "low": l, "close": c, "volume": 1}
            for i, (o, h, l, c) in enumerate(items)
        ],
    )
    _, before = build_chart_prompt(req, now=utc(end) - 8 * 3600 - 1)
    assert "- FVG：無符合條件的區間" in before
    _, after = build_chart_prompt(req, now=utc(end) - 8 * 3600)
    assert "多方 FVG 100–105" in after
