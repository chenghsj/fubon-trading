"""Deterministic FVG and order-block detection for the chart analysis prompt."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal, Sequence

FVG_MIN_ATR = 0.25
OB_MIN_DISPLACEMENT_ATR = 1.5
OB_LOOKBACK = 10
# Bars required on each side before a high/low counts as a swing point.
SWING_WING = 2
MAX_ZONES_PER_KIND = 3


@dataclass(frozen=True)
class Zone:
    side: Literal["bull", "bear"]
    bottom: float
    top: float
    index: int
    touched: bool


def detect_fvgs(bars: Sequence[Any], atr: float) -> list[Zone]:
    """Three-bar imbalances that are not fully filled, trimmed to the unfilled part.

    `bars` must contain closed bars only. `index` is the middle (impulse) bar.
    """
    zones: list[Zone] = []
    if atr <= 0:
        return zones
    for i in range(1, len(bars) - 1):
        left, right = bars[i - 1], bars[i + 1]
        later = bars[i + 2:]
        if right.low - left.high >= atr * FVG_MIN_ATR:
            bottom = left.high
            top = min([right.low, *(b.low for b in later)])
            if top > bottom:
                zones.append(Zone("bull", bottom, top, i, top < right.low))
        elif left.low - right.high >= atr * FVG_MIN_ATR:
            top = left.low
            bottom = max([right.high, *(b.high for b in later)])
            if top > bottom:
                zones.append(Zone("bear", bottom, top, i, bottom > right.high))
    return zones


def detect_order_blocks(bars: Sequence[Any], atr: float) -> list[Zone]:
    """Last opposite candle before a displacement that closes through a swing point.

    The zone includes wicks. It is dropped once a later bar closes through its far side.
    `bars` must contain closed bars only.
    """
    zones: dict[tuple[str, int], Zone] = {}
    if atr <= 0:
        return []
    swing_high: float | None = None
    swing_low: float | None = None
    w = SWING_WING
    for j in range(len(bars)):
        k = j - w - 1  # newest bar whose right wing is complete before bar j
        if k >= w:
            around = [*bars[k - w:k], *bars[k + 1:k + w + 1]]
            if all(bars[k].high > b.high for b in around):
                swing_high = bars[k].high
            if all(bars[k].low < b.low for b in around):
                swing_low = bars[k].low
        close = bars[j].close
        sides: list[Literal["bull", "bear"]] = []
        if swing_high is not None and close > swing_high:
            sides.append("bull")
            swing_high = None
        if swing_low is not None and close < swing_low:
            sides.append("bear")
            swing_low = None
        for side in sides:
            bull = side == "bull"
            origin = next(
                (
                    i for i in range(j - 1, max(-1, j - OB_LOOKBACK - 1), -1)
                    if (bars[i].close < bars[i].open if bull else bars[i].close > bars[i].open)
                ),
                None,
            )
            if origin is None:
                continue
            ob = bars[origin]
            move = close - ob.low if bull else ob.high - close
            if move < atr * OB_MIN_DISPLACEMENT_ATR:
                continue
            later = bars[j + 1:]
            if any((b.close < ob.low if bull else b.close > ob.high) for b in later):
                continue
            touched = any((b.low <= ob.high if bull else b.high >= ob.low) for b in later)
            zones[(side, origin)] = Zone(side, ob.low, ob.high, origin, touched)
    return list(zones.values())


def nearest_zones(zones: Sequence[Zone], price: float) -> list[Zone]:
    def distance(z: Zone) -> float:
        return max(z.bottom - price, price - z.top, 0.0)

    return sorted(zones, key=lambda z: (distance(z), -z.index))[:MAX_ZONES_PER_KIND]
