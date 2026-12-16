import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createQueryRetry, isBrokerFill } from './fubon-reconcile';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('never asks while reads are healthy', async () => {
    const retry = vi.fn();
    createQueryRetry(() => false, retry).check();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(retry).not.toHaveBeenCalled();
});

it('backs off while the read keeps failing and caps the interval', async () => {
    let calls = 0;
    const control = createQueryRetry(() => true, () => { calls++; });
    for (const [i, delay] of [2000, 5000, 10_000, 20_000, 30_000, 30_000].entries()) {
        control.check();
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(calls).toBe(i);
        await vi.advanceTimersByTimeAsync(1);
        expect(calls).toBe(i + 1);
    }
    control.stop();
});

it('repeated state changes do not postpone or multiply the retry', async () => {
    const retry = vi.fn();
    const control = createQueryRetry(() => true, retry);
    control.check();
    await vi.advanceTimersByTimeAsync(1500);
    control.check(); control.check();
    await vi.advanceTimersByTimeAsync(500);
    expect(retry).toHaveBeenCalledTimes(1);
    control.stop();
});

it('a successful read cancels the retry and resets the backoff', async () => {
    let failed = true;
    const retry = vi.fn();
    const control = createQueryRetry(() => failed, retry);
    control.check();
    await vi.advanceTimersByTimeAsync(2000);
    control.check();
    failed = false; control.check();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(retry).toHaveBeenCalledTimes(1);
    failed = true; control.check();
    await vi.advanceTimersByTimeAsync(2000);
    expect(retry).toHaveBeenCalledTimes(2);
    control.stop();
});

it('a retry that is still reading does not reset the backoff', async () => {
    let now: boolean | 'loading' = true;
    let calls = 0;
    const control = createQueryRetry(() => now, () => { calls++; });
    control.check();
    await vi.advanceTimersByTimeAsync(2000);
    now = 'loading'; control.check();
    now = true; control.check();
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    control.stop();
});

it('stops on unmount', async () => {
    const retry = vi.fn();
    const control = createQueryRetry(() => true, retry);
    control.check(); control.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(retry).not.toHaveBeenCalled();
});

it.each([['{"reason":"broker_fill"}', true], ['{"reason":"broker_order"}', false], ['bad', false]])('isBrokerFill(%s) = %s', (raw, expected) => {
    expect(isBrokerFill(raw)).toBe(expected);
});
