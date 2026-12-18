import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEV_PERF_TRIM_INTERVAL_MS, startDevPerfTrim } from './dev-perf-trim';

describe('startDevPerfTrim', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('定期清除 measure 與 mark，停止後不再清除', () => {
        const perf = { clearMarks: vi.fn(), clearMeasures: vi.fn() };
        const stop = startDevPerfTrim(perf);

        vi.advanceTimersByTime(DEV_PERF_TRIM_INTERVAL_MS - 1);
        expect(perf.clearMeasures).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        expect(perf.clearMeasures).toHaveBeenCalledTimes(1);
        expect(perf.clearMarks).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(DEV_PERF_TRIM_INTERVAL_MS * 2);
        expect(perf.clearMeasures).toHaveBeenCalledTimes(3);

        stop();
        vi.advanceTimersByTime(DEV_PERF_TRIM_INTERVAL_MS * 5);
        expect(perf.clearMeasures).toHaveBeenCalledTimes(3);
    });

    it('真的會釋放累積的 measure 紀錄', async () => {
        vi.useRealTimers(); // fake timers 會連 performance 一起替換
        const stop = startDevPerfTrim(performance, 10);
        try {
            for (let i = 0; i < 50; i += 1) performance.measure(`​Row${i}`);
            expect(performance.getEntriesByType('measure').length).toBeGreaterThanOrEqual(50);

            await new Promise(resolve => setTimeout(resolve, 30));
            expect(performance.getEntriesByType('measure')).toHaveLength(0);
        } finally {
            stop();
        }
    });

    it('沒有 User Timing API 時不排程也不丟錯', () => {
        const spy = vi.spyOn(globalThis, 'setInterval');
        expect(() => startDevPerfTrim(null)()).not.toThrow();
        expect(() => startDevPerfTrim({} as never)()).not.toThrow();
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });
});
