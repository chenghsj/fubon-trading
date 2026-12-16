// FVG / order-block detection for the chart indicators. Same algorithm as
// server/fubon_bridge/chart_structures.py, pinned on both sides by
// server/tests/fixtures/chart-structures.json. The zones can still differ from
// an AI analysis, whose candle window follows the visible range.

import type { Candle } from './types/market';

const FVG_MIN_ATR = 0.25;
const OB_MIN_DISPLACEMENT_ATR = 1.5;
const OB_LOOKBACK = 10;
const SWING_WING = 2;
// Upper bounds of the analysis request: ATR over 240 bars, zones over 180.
const ATR_WINDOW = 240;
const ZONE_WINDOW = 180;

export interface Zone {
    side: 'bull' | 'bear';
    bottom: number;
    top: number;
    index: number;
    touched: boolean;
}

export type ZoneKind = 'fvg' | 'ob';

export function atr14(bars: readonly Candle[]): number {
    if (bars.length < 15) return 0;
    let atr = 0;
    for (let i = 1; i < bars.length; i++) {
        const b = bars[i]!;
        const prev = bars[i - 1]!.close;
        const tr = Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev));
        atr = i <= 14 ? atr + tr / 14 : (atr * 13 + tr) / 14;
    }
    return atr;
}

/** Unfilled three-bar imbalances. `bars` must contain closed bars only. */
export function detectFvgs(bars: readonly Candle[], atr: number): Zone[] {
    const zones: Zone[] = [];
    if (atr <= 0) return zones;
    for (let i = 1; i < bars.length - 1; i++) {
        const left = bars[i - 1]!;
        const right = bars[i + 1]!;
        if (right.low - left.high >= atr * FVG_MIN_ATR) {
            let top = right.low;
            for (let k = i + 2; k < bars.length; k++) top = Math.min(top, bars[k]!.low);
            if (top > left.high) {
                zones.push({ side: 'bull', bottom: left.high, top, index: i, touched: top < right.low });
            }
        } else if (left.low - right.high >= atr * FVG_MIN_ATR) {
            let bottom = right.high;
            for (let k = i + 2; k < bars.length; k++) bottom = Math.max(bottom, bars[k]!.high);
            if (left.low > bottom) {
                zones.push({ side: 'bear', bottom, top: left.low, index: i, touched: bottom > right.high });
            }
        }
    }
    return zones;
}

/** Last opposite candle before a displacement that closes through a swing point. */
export function detectOrderBlocks(bars: readonly Candle[], atr: number): Zone[] {
    const zones = new Map<string, Zone>();
    if (atr <= 0) return [];
    let swingHigh: number | null = null;
    let swingLow: number | null = null;
    const w = SWING_WING;
    for (let j = 0; j < bars.length; j++) {
        const k = j - w - 1;
        if (k >= w) {
            const pivot = bars[k]!;
            const around = [...bars.slice(k - w, k), ...bars.slice(k + 1, k + w + 1)];
            if (around.every(b => pivot.high > b.high)) swingHigh = pivot.high;
            if (around.every(b => pivot.low < b.low)) swingLow = pivot.low;
        }
        const close = bars[j]!.close;
        const sides: Zone['side'][] = [];
        if (swingHigh !== null && close > swingHigh) {
            sides.push('bull');
            swingHigh = null;
        }
        if (swingLow !== null && close < swingLow) {
            sides.push('bear');
            swingLow = null;
        }
        for (const side of sides) {
            const bull = side === 'bull';
            let origin = -1;
            for (let i = j - 1; i >= Math.max(0, j - OB_LOOKBACK); i--) {
                const b = bars[i]!;
                if (bull ? b.close < b.open : b.close > b.open) {
                    origin = i;
                    break;
                }
            }
            if (origin < 0) continue;
            const ob = bars[origin]!;
            if ((bull ? close - ob.low : ob.high - close) < atr * OB_MIN_DISPLACEMENT_ATR) continue;
            const later = bars.slice(j + 1);
            if (later.some(b => (bull ? b.close < ob.low : b.close > ob.high))) continue;
            const touched = later.some(b => (bull ? b.low <= ob.high : b.high >= ob.low));
            zones.set(`${side}:${origin}`, { side, bottom: ob.low, top: ob.high, index: origin, touched });
        }
    }
    return [...zones.values()];
}

export function nearestZones(zones: readonly Zone[], price: number, max: number): Zone[] {
    const distance = (z: Zone) => Math.max(z.bottom - price, price - z.top, 0);
    return [...zones]
        .sort((a, b) => distance(a) - distance(b) || b.index - a.index)
        .slice(0, max);
}

export interface ChartZone extends Zone {
    /** Time of the bar the zone starts from. */
    time: number;
}

/**
 * Labels are Taipei wall clock encoded as UTC. Intraday bars are labelled by
 * their close; daily, weekly and monthly bars by the first day of the period.
 */
function isForming(bar: Candle, tfMinutes: number, nowMs: number): boolean {
    return msUntilClosed(bar, tfMinutes, nowMs) > 0;
}

/** Milliseconds until `bar` counts as closed; zero or less once it does. */
export function msUntilClosed(bar: Candle, tfMinutes: number, nowMs: number): number {
    let end = bar.time;
    if (tfMinutes === 43200) {
        const date = new Date(bar.time * 1000);
        end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000;
    } else if (tfMinutes === 10080) {
        end += 7 * 86400;
    } else if (tfMinutes >= 1440) {
        end += 86400;
    }
    return (end - 8 * 3600) * 1000 - nowMs;
}

export function chartZones(
    kind: ZoneKind,
    bars: readonly Candle[],
    tfMinutes: number,
    max: number,
    nowMs = Date.now(),
): ChartZone[] {
    const last = bars[bars.length - 1];
    if (!last) return [];
    const window = bars.slice(-ZONE_WINDOW);
    const closed = isForming(last, tfMinutes, nowMs) ? window.slice(0, -1) : window;
    const atr = atr14(bars.slice(-ATR_WINDOW));
    const zones = (kind === 'fvg' ? detectFvgs : detectOrderBlocks)(closed, atr);
    return nearestZones(zones, last.close, max).map(z => ({ ...z, time: closed[z.index]!.time }));
}
