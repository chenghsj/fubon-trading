import { afterEach, expect, it, vi } from 'vitest';
import { brokerReportFollowUps, createFubonReconciler } from './fubon-reconcile';

afterEach(() => vi.useRealTimers());

it('coalesces a report burst into one read and never polls', async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(async () => {});
    const reconcile = createFubonReconciler(refresh);
    reconcile.request(); reconcile.request(); reconcile.request();
    await vi.advanceTimersByTimeAsync(300);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    reconcile.stop();
});

it('repeats a snapshot if a newer report arrives during its read', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const refresh = vi.fn().mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; })).mockResolvedValue(undefined);
    const reconcile = createFubonReconciler(refresh);
    reconcile.request();
    await vi.advanceTimersByTimeAsync(300);
    reconcile.request();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(2);
    reconcile.stop();
});

it('does not start a queued read after the component unmounts', async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(async () => {});
    const reconcile = createFubonReconciler(refresh);
    reconcile.request(); reconcile.stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).not.toHaveBeenCalled();
});

it('rereads after a broker report in case accounting lagged, then stops', async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(async () => {});
    const reconcile = createFubonReconciler(refresh);
    reconcile.request(brokerReportFollowUps('{"reason":"broker_fill"}'));
    await vi.advanceTimersByTimeAsync(300);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5500);
    expect(refresh).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    reconcile.stop();
});

it('restarts the follow-up reads from the newest report and cancels them on stop', async () => {
    vi.useFakeTimers();
    const refresh = vi.fn(async () => {});
    const reconcile = createFubonReconciler(refresh);
    reconcile.request([2500]);
    await vi.advanceTimersByTimeAsync(2000);
    reconcile.request([2500]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(refresh).toHaveBeenCalledTimes(2);
    reconcile.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refresh).toHaveBeenCalledTimes(2);
});

it.each(['{"reason":"broker_disconnected"}', '{"reason":"paper_fill"}', 'not json'])('adds no follow-up reads for %s', (raw) => {
    expect(brokerReportFollowUps(raw)).toEqual([]);
});
