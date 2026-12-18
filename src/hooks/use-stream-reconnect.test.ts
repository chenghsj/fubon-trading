import { act, createElement } from 'react';
import { create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ status: 'connecting', listeners: new Set<() => void>() }));
vi.mock('../lib/stream', () => ({
    getStreamStatus: () => m.status,
    subscribeStatusStore: (listener: () => void) => {
        m.listeners.add(listener);
        return () => m.listeners.delete(listener);
    },
}));

import { useStreamReconnect } from './use-stream-reconnect';

const set = (status: string) => {
    m.status = status;
    act(() => m.listeners.forEach(l => l()));
};

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    m.status = 'connecting';
    m.listeners.clear();
});
afterEach(() => vi.useRealTimers());

it('fires once the stream is back live after a drop, never on the first connect', () => {
    const onReconnect = vi.fn();
    const Probe = () => {
        useStreamReconnect(onReconnect, 2000);
        return null;
    };
    let root!: ReturnType<typeof create>;
    act(() => { root = create(createElement(Probe)); });

    set('live');
    vi.advanceTimersByTime(5000);
    expect(onReconnect).not.toHaveBeenCalled();

    // 看門狗判定 stale、重連中、再回到 live：等上游備妥後才通知
    set('stale');
    set('connecting');
    set('live');
    vi.advanceTimersByTime(1999);
    expect(onReconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onReconnect).toHaveBeenCalledTimes(1);

    // 還沒通知就又斷線：取消，等下一次接回
    set('down');
    set('live');
    vi.advanceTimersByTime(1000);
    set('down');
    vi.advanceTimersByTime(5000);
    expect(onReconnect).toHaveBeenCalledTimes(1);
    set('live');
    vi.advanceTimersByTime(2000);
    expect(onReconnect).toHaveBeenCalledTimes(2);

    act(() => root.unmount());
    expect(m.listeners.size).toBe(0);
});
