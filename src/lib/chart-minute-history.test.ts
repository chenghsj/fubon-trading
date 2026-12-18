import { describe, expect, it } from 'vitest';
import { barsForWindow, historyTimeframe } from './chart-minute-history';
import { aggregate, wallClockToUtc } from './utils/kbars';
import type { Candle } from './types/market';

describe('historyTimeframe', () => {
    it('picks a futures source that lands on the 08:45 / 15:00 session boundaries', () => {
        expect([5, 10, 15, 20, 30, 45, 60, 90, 120, 240].map(m => historyTimeframe('FUT', m)))
            .toEqual([5, 5, 15, 5, 15, 15, 15, 15, 15, 15]);
        expect(historyTimeframe('FUT', 2)).toBe(1);
        expect(historyTimeframe('FUT', 1440)).toBe(60);
        expect(historyTimeframe('STK', 60)).toBe(60);
    });
});

describe('barsForWindow', () => {
    it('re-buckets a same-width futures source so the 13:45 close joins the last bar', () => {
        const minutes: Candle[] = [];
        for (let m = wallClockToUtc('2026-08-12T08:45:00') + 60; m <= wallClockToUtc('2026-08-12T13:46:00'); m += 60) {
            minutes.push({ time: m, open: 1, high: 1, low: 1, close: 1, volume: 1 });
        }
        const raw = aggregate(minutes, 15);
        const history = { resolution: 15, days: 1, includePreviousNight: false, raw };
        const bars = barsForWindow(history, 1, 15, 'FUT');
        expect(bars).toHaveLength(20);
        expect(bars.at(-1)).toMatchObject({ time: wallClockToUtc('2026-08-12T13:45:00'), volume: 16 });
    });
});
