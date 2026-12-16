import { describe, expect, it } from 'vitest';
import cases from '../../server/tests/fixtures/chart-structures.json';
import { atr14, chartZones, detectFvgs, detectOrderBlocks, msUntilClosed, nearestZones } from './chart-structures';
import type { Candle } from './types/market';

const toBars = (rows: number[][]): Candle[] => rows.map(([open, high, low, close], i) => ({
    time: 1_750_000_000 + i * 300, open: open!, high: high!, low: low!, close: close!, volume: 1,
}));

describe('parity with the AI analysis detector', () => {
    it.each(cases)('seed $seed', ({ atr, bars, fvg, ob }) => {
        expect(detectFvgs(toBars(bars), atr)).toEqual(fvg);
        expect(detectOrderBlocks(toBars(bars), atr)).toEqual(ob);
    });
});

describe('chartZones', () => {
    const flat = Array.from({ length: 20 }, () => [99, 100, 98, 99]);
    const bars = toBars([...flat, [100, 110, 99, 109], [109, 112, 105, 111]]);
    const later = 2_000_000_000_000;

    it('anchors a zone to the time of its bar', () => {
        expect(chartZones('fvg', bars, 5, 3, later)).toEqual([
            { side: 'bull', bottom: 100, top: 105, index: 20, touched: false, time: bars[20]!.time },
        ]);
    });

    it('ignores the bar that is still trading', () => {
        const now = (bars.at(-1)!.time - 8 * 3600 - 1) * 1000;
        expect(chartZones('fvg', bars, 5, 3, now)).toEqual([]);
    });

    it.each([
        ['daily', 1440, Date.UTC(2026, 11, 16), Date.UTC(2026, 11, 17)],
        ['weekly', 10080, Date.UTC(2026, 11, 14), Date.UTC(2026, 11, 21)],
        ['monthly', 43200, Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)],
    ])('ignores the %s bar until its period is over', (_name, tf, labelMs, endMs) => {
        const dated = bars.map((bar, i) => ({ ...bar, time: labelMs / 1000 - (bars.length - 1 - i) * 86400 }));
        const taipei = 8 * 3600 * 1000;
        expect(chartZones('fvg', dated, tf, 3, endMs - taipei - 1000)).toEqual([]);
        expect(chartZones('fvg', dated, tf, 3, endMs - taipei)).toHaveLength(1);
    });

    it('reports how long until the last bar closes', () => {
        const last = bars.at(-1)!;
        const closeMs = (last.time - 8 * 3600) * 1000;
        expect(msUntilClosed(last, 5, closeMs - 1500)).toBe(1500);
        expect(msUntilClosed(last, 5, closeMs)).toBe(0);
    });

    it('returns nothing without bars or enough history for ATR', () => {
        expect(chartZones('ob', [], 5, 3, later)).toEqual([]);
        expect(atr14(bars.slice(0, 14))).toBe(0);
    });

    it('keeps the zones nearest to price', () => {
        const zones = [10, 50, 90, 99, 130].map(p => ({ side: 'bull' as const, bottom: p, top: p + 1, index: p, touched: false }));
        expect(nearestZones(zones, 100, 3).map(z => z.bottom)).toEqual([99, 90, 130]);
    });
});
