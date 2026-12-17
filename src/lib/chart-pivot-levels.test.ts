import { describe, expect, it } from 'vitest';
import { isDayBar, pivotLevels, pivotSegments, type PivotBar, type PivotSessionOptions } from './chart-pivot-levels';

const H = 3600;
// 2026-12-14（週一）00:00 牆上時間當 UTC
const MON = Date.UTC(2026, 11, 14) / 1000;
const at = (day: number, hour: number, minute = 0) => MON + day * 86400 + hour * H + minute * 60;
const bar = (time: number, high: number, low: number): PivotBar => ({ time, high, low });
const FUT: PivotSessionOptions = { hasNight: true, dayEnd: 13.75 * H, minutes: 5 };

describe('pivotLevels', () => {
    it('matches the 三關價 formula', () => {
        // 前高 38575、前低 36779 → 上關 39261、中關 37677、下關 36093（四捨五入）
        const l = pivotLevels(38575, 36779);
        expect(Math.round(l.upper)).toBe(39261);
        expect(l.mid).toBe(37677);
        expect(Math.round(l.lower)).toBe(36093);
    });
});

describe('isDayBar', () => {
    it('treats futures 08:50–13:45 as day and night labels as night', () => {
        expect(isDayBar(at(0, 8, 50), FUT)).toBe(true);
        expect(isDayBar(at(0, 13, 45), FUT)).toBe(true);
        expect(isDayBar(at(0, 15, 5), FUT)).toBe(false);
        expect(isDayBar(at(1, 4, 0), FUT)).toBe(false);
        expect(isDayBar(at(0, 8, 45), FUT)).toBe(false); // 試撮
    });

    it('keeps the last 60m day bar labelled 14:00 in the day session', () => {
        const opts = { ...FUT, minutes: 60 };
        expect(isDayBar(at(0, 14), opts)).toBe(true);
        expect(isDayBar(at(0, 16), opts)).toBe(false);
    });

    it('treats every bar as day for products without a night session', () => {
        expect(isDayBar(at(0, 20), { hasNight: false, dayEnd: 13.5 * H, minutes: 5 })).toBe(true);
    });
});

describe('pivotSegments', () => {
    it('uses the previous day session high/low and assigns night bars to the next trading day', () => {
        const bars = [
            bar(at(0, 9), 100, 90), // 週一日盤
            bar(at(0, 13, 45), 105, 95),
            bar(at(0, 15, 5), 200, 10), // 週一夜盤 → 週二，不算週一高低
            bar(at(1, 2), 120, 80),
            bar(at(1, 9), 110, 100), // 週二日盤
        ];
        const segs = pivotSegments(bars, FUT);
        expect(segs).toHaveLength(1);
        expect(segs[0]).toMatchObject({ from: at(0, 15, 5), to: at(1, 9), prevHigh: 105, prevLow: 90 });
        expect(segs[0]!.levels.mid).toBe(97.5);
    });

    it("puts Friday night into Monday's trading day", () => {
        const fri = 4, mon = 7;
        const bars = [
            bar(at(fri, 10), 50, 40),
            bar(at(fri, 20), 60, 30), // 週五夜盤
            bar(at(fri + 1, 3), 55, 35), // 週六凌晨
            bar(at(mon, 9), 52, 45),
        ];
        const segs = pivotSegments(bars, FUT);
        expect(segs).toHaveLength(1);
        expect(segs[0]).toMatchObject({ from: at(fri, 20), to: at(mon, 9), prevHigh: 50, prevLow: 40 });
    });

    it('gives a live night session (no day bars yet) the latest day as its previous day', () => {
        const bars = [bar(at(0, 10), 100, 90), bar(at(0, 16), 130, 70)];
        const segs = pivotSegments(bars, FUT);
        expect(segs).toHaveLength(1);
        expect(segs[0]).toMatchObject({ from: at(0, 16), to: at(0, 16), prevHigh: 100, prevLow: 90 });
    });

    it('needs a previous day: the first loaded day has no levels', () => {
        expect(pivotSegments([bar(at(0, 10), 100, 90)], FUT)).toEqual([]);
        expect(pivotSegments([], FUT)).toEqual([]);
    });

    it('groups stocks by calendar day', () => {
        const opts = { hasNight: false, dayEnd: 13.5 * H, minutes: 5 };
        const segs = pivotSegments([
            bar(at(0, 10), 20, 18),
            bar(at(0, 13), 21, 19),
            bar(at(1, 10), 22, 20),
            bar(at(2, 10), 23, 21),
        ], opts);
        expect(segs.map(s => [s.prevHigh, s.prevLow])).toEqual([[21, 18], [22, 20]]);
    });
});
