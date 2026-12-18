import { describe, expect, it } from 'vitest';
import type { Time } from 'lightweight-charts';
import {
    barIndexRange,
    buildVolumeProfile,
    nextVolProfileDensity,
    visibleProfileBars,
    volumeAtTime,
    type ProfileBar,
} from './chart-vol-profile';

const bar = (open: number, high: number, low: number, close: number, volume: number): ProfileBar =>
    ({ open, high, low, close, volume });

describe('buildVolumeProfile', () => {
    it('spreads each bar volume over the rows its range overlaps', () => {
        // 100–110 分 2 列：[100,105) 與 [105,110]
        const p = buildVolumeProfile([bar(100, 110, 100, 110, 100)], 2)!;
        expect(p.rows).toHaveLength(2);
        expect(p.rows[0]).toMatchObject({ low: 100, high: 105, up: 50, down: 0 });
        expect(p.rows[1]).toMatchObject({ low: 105, high: 110, up: 50, down: 0 });
        expect(p.total).toBeCloseTo(100);
    });

    it('splits by bar direction and finds the point of control', () => {
        const p = buildVolumeProfile([
            bar(100, 110, 100, 110, 100), // up across both rows
            bar(108, 110, 106, 106, 60), // down, top row only
        ], 2)!;
        expect(p.rows[1]!.up).toBeCloseTo(50);
        expect(p.rows[1]!.down).toBeCloseTo(60);
        expect(p.poc).toBe(1);
        expect(p.max).toBeCloseTo(110);
        expect(p.total).toBeCloseTo(160);
    });

    it('puts a flat bar entirely in its row and counts close = open as up', () => {
        const p = buildVolumeProfile([
            bar(100, 110, 100, 110, 10),
            bar(102, 102, 102, 102, 7),
        ], 5)!;
        expect(p.rows[1]!.up).toBeCloseTo(2 + 7);
        expect(p.rows.reduce((s, r) => s + r.down, 0)).toBe(0);
    });

    it('collapses to one row when every bar is at the same price', () => {
        const p = buildVolumeProfile([bar(5, 5, 5, 5, 3), bar(5, 5, 5, 4, 2)], 24)!;
        expect(p.rows).toHaveLength(1);
        expect(p.rows[0]).toMatchObject({ up: 3, down: 2 });
    });

    it('returns null without usable volume', () => {
        expect(buildVolumeProfile([], 24)).toBeNull();
        expect(buildVolumeProfile([bar(1, 2, 1, 2, 0)], 24)).toBeNull();
        expect(buildVolumeProfile([bar(1, Number.NaN, 1, 2, 5)], 24)).toBeNull();
    });

    it('keeps total volume equal to the input volume', () => {
        const bars = Array.from({ length: 50 }, (_, i) =>
            bar(100 + i, 103 + i, 99 + i, 101 + (i % 3), 10 + i));
        const p = buildVolumeProfile(bars, 24)!;
        expect(p.total).toBeCloseTo(bars.reduce((s, b) => s + b.volume, 0));
    });
});

describe('visibleProfileBars', () => {
    const data = [
        { time: 60 as Time, open: 1, high: 2, low: 1, close: 2 },
        { time: 120 as Time, open: 2, high: 3, low: 2, close: 3 },
        { time: 180 as Time, open: 3, high: 4, low: 3, close: 3 },
    ];
    const vols = new Map<number, number>([[60, 5], [120, 6]]);

    it('reads bars in the visible logical range and skips bars without volume', () => {
        const out = visibleProfileBars((i) => data[i], (t) => vols.get(Number(t)), -0.5, 2.4);
        expect(out.map((b) => b.volume)).toEqual([5, 6]);
    });

    it('ignores non-finite ranges', () => {
        expect(visibleProfileBars((i) => data[i], () => 1, Number.NaN, 2)).toEqual([]);
    });
});

describe('volumeAtTime', () => {
    const bars = [60, 120, 180, 240].map((time, i) => ({ time, open: 1, high: 1, low: 1, close: 1, volume: i + 1 }));
    it('finds the bar volume by time', () => {
        expect(volumeAtTime(bars, 60)).toBe(1);
        expect(volumeAtTime(bars, 240)).toBe(4);
        expect(volumeAtTime(bars, 150)).toBeUndefined();
        expect(volumeAtTime([], 60)).toBeUndefined();
    });
});

describe('nextVolProfileDensity', () => {
    it('cycles coarse → normal → fine → coarse', () => {
        expect(nextVolProfileDensity('coarse')).toBe('normal');
        expect(nextVolProfileDensity('normal')).toBe('fine');
        expect(nextVolProfileDensity('fine')).toBe('coarse');
    });
});

describe('barIndexRange', () => {
    const bars = [{ time: 60 }, { time: 120 }, { time: 180 }, { time: 240 }];
    it('含兩端、不管兩點順序', () => {
        expect(barIndexRange(bars, 120, 180)).toEqual({ start: 1, end: 2 });
        expect(barIndexRange(bars, 180, 120)).toEqual({ start: 1, end: 2 });
    });
    it('錨點落在 K 棒之間時只取範圍內的 K 棒', () => {
        expect(barIndexRange(bars, 90, 200)).toEqual({ start: 1, end: 2 });
        expect(barIndexRange(bars, 0, 1000)).toEqual({ start: 0, end: 3 });
    });
    it('範圍內沒有 K 棒回 null', () => {
        expect(barIndexRange(bars, 130, 170)).toBeNull();
        expect(barIndexRange(bars, 300, 400)).toBeNull();
        expect(barIndexRange([], 0, 100)).toBeNull();
        expect(barIndexRange(bars, NaN, 100)).toBeNull();
    });
});
