import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPendingNightRetry, PENDING_NIGHT_MAX_RETRIES, PENDING_NIGHT_RETRY_MS } from './pending-night-retry';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('reloads once per wait while the night is pending, and not at all when it is complete', () => {
    const reload = vi.fn();
    const retry = createPendingNightRetry(reload);
    retry.follow('TMF|today');
    retry.report('TMF|today', undefined);
    vi.advanceTimersByTime(PENDING_NIGHT_RETRY_MS);
    expect(reload).not.toHaveBeenCalled();

    retry.report('TMF|today', true);
    retry.report('TMF|today', true); // another interval's answer for the same source
    vi.advanceTimersByTime(PENDING_NIGHT_RETRY_MS);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(PENDING_NIGHT_RETRY_MS * 3);
    expect(reload).toHaveBeenCalledTimes(1); // the reloaded answer has to report again
});

it('drops the wait when the chart moves to another source', () => {
    const reload = vi.fn();
    const retry = createPendingNightRetry(reload);
    retry.follow('TMF|today');
    retry.report('TMF|today', true);
    retry.follow('2330|today');
    retry.report('TMF|today', true); // a late answer for the chart that was left
    vi.advanceTimersByTime(PENDING_NIGHT_RETRY_MS);
    expect(reload).not.toHaveBeenCalled();
});

it('gives up after the retry limit', () => {
    const reload = vi.fn();
    const retry = createPendingNightRetry(reload);
    retry.follow('TMF|today');
    for (let i = 0; i < PENDING_NIGHT_MAX_RETRIES + 5; i++) {
        retry.report('TMF|today', true);
        vi.advanceTimersByTime(PENDING_NIGHT_RETRY_MS);
    }
    expect(reload).toHaveBeenCalledTimes(PENDING_NIGHT_MAX_RETRIES);
});
