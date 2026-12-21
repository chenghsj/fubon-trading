import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Candle, KBars } from './types/market';
import type { ContractBase } from './types/contract';

const mocks = vi.hoisted(() => ({ fetchChartHistory: vi.fn() }));
vi.mock('./chart-history', () => ({
    fetchChartHistory: (...args: unknown[]) => mocks.fetchChartHistory(...args),
}));

import { DAY_SESSION_COUNT, daySessionBars, loadDaySessions } from './chart-ai-day-sessions';

const DAY = 86400;
// Taipei wall clock encoded as UTC, as chart bars are.
const at = (day: number, hour: number, minute = 0) => Date.UTC(2026, 11, day, hour, minute) / 1000;
const midnight = (day: number) => Date.UTC(2026, 11, day) / 1000;

function bar(time: number, open: number, high: number, low: number, close: number, volume = 1): Candle {
    return { time, open, high, low, close, volume };
}

function kbars(bars: Candle[], timeframe = 60): KBars {
    const pad = (n: number) => String(n).padStart(2, '0');
    const label = (t: number) => {
        const d = new Date(t * 1000);
        return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00`;
    };
    return {
        timeframe,
        datetime: bars.map((b) => label(b.time)),
        Open: bars.map((b) => b.open),
        High: bars.map((b) => b.high),
        Low: bars.map((b) => b.low),
        Close: bars.map((b) => b.close),
        Volume: bars.map((b) => b.volume),
        Amount: bars.map(() => 0),
    };
}

/** One futures day session of hourly bars from 08:45, each 10 wide around `base`, closing at base + 5. */
function futuresDay(day: number, base: number): Candle[] {
    return [9, 10, 11, 12, 13].map((hour, i) =>
        bar(at(day, hour, 45), base + i, base + i + 5, base + i - 5, base + i + (hour === 13 ? 1 : 0)));
}

const contract = { code: 'TMFA7', security_type: 'FUT', exchange: 'TAIFEX' } as ContractBase;

describe('daySessionBars', () => {
    it('keeps only the futures day session of each trading date', () => {
        const bars = [
            ...futuresDay(10, 1000),
            bar(at(10, 16), 2000, 2100, 1900, 2050), // night session
            bar(at(11, 5), 2050, 2200, 1800, 2060), // night session, closing at 05:00
            ...futuresDay(11, 1100),
        ];
        expect(daySessionBars(bars, 'FUT', 60)).toEqual([
            { time: midnight(10), open: 1000, high: 1009, low: 995, close: 1005, volume: 5 },
            { time: midnight(11), open: 1100, high: 1109, low: 1095, close: 1105, volume: 5 },
        ]);
    });

    it('counts a bucket that ends after the 13:45 close, but not the night session', () => {
        const bars = [
            bar(at(10, 9), 1000, 1010, 990, 1005), // 08:00–09:00 holds the 08:45 open
            bar(at(10, 14), 1005, 1030, 1000, 1020), // 13:00–14:00 holds the close
            bar(at(10, 16), 1020, 1090, 1015, 1080), // 15:00–16:00 is the night session
        ];
        expect(daySessionBars(bars, 'FUT', 60)).toEqual([
            { time: midnight(10), open: 1000, high: 1030, low: 990, close: 1020, volume: 2 },
        ]);
    });

    it('follows the stock session from 09:00 to 13:30 and its closing print', () => {
        const bars = [
            bar(at(10, 9), 50, 51, 49, 50), // 08:55–09:00, before the open
            bar(at(10, 9, 5), 100, 102, 99, 101),
            bar(at(10, 13, 30), 101, 104, 100, 103),
            bar(at(10, 13, 34), 103, 103, 103, 103), // closing print within the grace
        ];
        expect(daySessionBars(bars, 'STK', 5)).toEqual([
            { time: midnight(10), open: 100, high: 104, low: 99, close: 103, volume: 3 },
        ]);
    });
});

describe('loadDaySessions', () => {
    beforeEach(() => {
        mocks.fetchChartHistory.mockReset();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('takes earlier sessions from hourly history and today from the chart', async () => {
        const days = Array.from({ length: 25 }, (_, i) => i + 1); // 12-01 to 12-25
        const history = days.flatMap((day) => futuresDay(day, 1000 + day * 10));
        mocks.fetchChartHistory.mockResolvedValue(kbars(history));
        // The chart's 5-minute bars for today run ahead of the history fetched earlier.
        const chart = [bar(at(25, 8, 50), 1300, 1310, 1290, 1305), bar(at(25, 10, 5), 1305, 1400, 1250, 1390)];

        const sessions = await loadDaySessions({ contract, kind: 'FUT', sessionAligned: true, bars: chart, barMinutes: 5 });

        expect(sessions).toHaveLength(DAY_SESSION_COUNT);
        expect(sessions.at(-1)).toEqual({ time: midnight(25), open: 1300, high: 1400, low: 1250, close: 1390, volume: 2 });
        expect(sessions[0]!.time).toBe(midnight(5));
        expect(sessions.at(-2)).toMatchObject({ time: midnight(24), open: 1240, close: 1245 });
        expect(mocks.fetchChartHistory).toHaveBeenCalledWith(contract, expect.any(String), expect.any(String), expect.objectContaining({
            timeframe: 60, sessionAligned: true, nearMonthHistory: true, preload: true,
        }));
    });

    it('sends nothing when the chart has no day session, the history fails, or it is slow', async () => {
        const night = [bar(at(10, 16), 2000, 2100, 1900, 2050)];
        expect(await loadDaySessions({ contract, kind: 'FUT', sessionAligned: true, bars: night, barMinutes: 60 })).toEqual([]);
        expect(mocks.fetchChartHistory).not.toHaveBeenCalled();

        const chart = futuresDay(10, 1000);
        mocks.fetchChartHistory.mockRejectedValueOnce(new Error('502 Bad Gateway'));
        expect(await loadDaySessions({ contract, kind: 'FUT', sessionAligned: true, bars: chart, barMinutes: 60 })).toEqual([]);

        vi.useFakeTimers();
        mocks.fetchChartHistory.mockReturnValueOnce(new Promise(() => {}));
        const slow = loadDaySessions({ contract, kind: 'FUT', sessionAligned: true, bars: chart, barMinutes: 60, waitMs: 4000 });
        await vi.advanceTimersByTimeAsync(4000);
        expect(await slow).toEqual([]);
    });

    it('reads hourly stock history, whose 13:00–13:30 bar is labelled 14:00, across skipped days', async () => {
        const history = [
            bar(at(3, 10), 100, 105, 95, 104),
            bar(at(3, 14), 104, 108, 103, 107), // 13:00–13:30, labelled on the hour
            bar(at(3, 15), 107, 120, 90, 110), // after-hours fixed-price trading
            bar(at(8, 10), 110, 112, 108, 111), // a weekend and a holiday in between
        ];
        mocks.fetchChartHistory.mockResolvedValue(kbars(history));
        const chart = [bar(at(9, 9, 15), 111, 115, 110, 114)];
        const sessions = await loadDaySessions({ contract: { ...contract, security_type: 'STK' } as ContractBase, kind: 'STK', sessionAligned: false, bars: chart, barMinutes: 15 });
        expect(sessions.map((s) => (s.time - midnight(1)) / DAY)).toEqual([2, 7, 8]);
        expect(sessions[0]).toEqual({ time: midnight(3), open: 100, high: 108, low: 95, close: 107, volume: 2 });
    });
});
