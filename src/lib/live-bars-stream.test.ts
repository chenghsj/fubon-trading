// live-bars × 真實 quote store：tick_fop 原始事件經 stream.ts 的 50ms 通知合併後，
// 圖表端只看到最後一筆 tick；累計量差分要把被合併的成交全部算進來。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    options: null as null | { onOwn: () => void },
}));
vi.mock('./runtime', () => ({ getApiBase: () => 'http://fixture.invalid', getStreamBase: () => 'http://fixture.invalid' }));
vi.mock('./api', () => ({ apiPost: async () => ({ success: true }) }));
vi.mock('./server-info-store', () => ({ forgetServerInfo: vi.fn(), knownServerInfo: () => undefined }));
vi.mock('./shared-stream', () => ({
    createSharedStream: (options: typeof m.options) => {
        m.options = options;
        return { isOwner: () => true, publish: () => undefined, close: () => undefined };
    },
}));

type Listener = (event: { data: string }) => void;
class FakeEventSource {
    static last: FakeEventSource | null = null;
    listeners = new Map<string, Listener[]>();
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeEventSource.last = this; }
    addEventListener(name: string, listener: Listener) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]); }
    close() {}
    emit(name: string, data: unknown) { for (const l of this.listeners.get(name) ?? []) l({ data: JSON.stringify(data) }); }
}

// sidecar 轉送的 tick_fop 事件（Decimal 欄位為字串）
const tickFop = (time: string, close: number, volume: number, total: number, simtrade = false) => ({
    code: 'TXFJ6', date: '2026/10/08', time, open: '20000', high: '20020', low: '19990', close: String(close),
    avg_price: '20005.2', amount: String(close), total_amount: '0', volume, total_volume: total,
    tick_type: 1, chg_type: 2, price_chg: '10', pct_chg: '0.05', simtrade,
});

beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    m.options = null;
    vi.stubGlobal('EventSource', FakeEventSource);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('a coalesced notification carries every trade into the live bar', async () => {
    const stream = await import('./stream');
    const { appendLiveTrade, createLiveBarAggregator } = await import('./live-bars');
    stream.ensureStream();
    m.options!.onOwn();
    const source = FakeEventSource.last!;
    const notified: unknown[] = [];
    stream.subscribeQuoteStore('TXFJ6', () => notified.push(stream.getQuote('TXFJ6')));
    const agg = createLiveBarAggregator();
    const bars: { time: number; open: number; high: number; low: number; close: number; volume: number }[] = [];
    const drain = () => {
        for (const quote of notified.splice(0)) {
            const fed = agg.feed(quote as never, { code: 'TXFJ6' });
            if (fed.kind === 'trade') appendLiveTrade(bars, fed.trade, 1);
        }
    };

    // 第一筆通知沒有前值可比：取這一筆自己的量（更早的量在歷史裡）
    source.emit('tick_fop', tickFop('09:14:29.000000', 20008, 1, 100));
    await vi.advanceTimersByTimeAsync(60);
    drain();
    expect(bars).toEqual([expect.objectContaining({ close: 20008, volume: 1 })]);

    // 三筆成交擠在同一個 50ms 視窗，中間夾一筆試撮：只通知最後一筆（3 口）
    source.emit('tick_fop', tickFop('09:14:30.010000', 20010, 2, 102));
    source.emit('tick_fop', tickFop('09:14:30.020000', 20015, 5, 107));
    source.emit('tick_fop', tickFop('09:14:30.030000', 25000, 99, 107, true));
    source.emit('tick_fop', tickFop('09:14:30.040000', 20012, 3, 110));
    await vi.advanceTimersByTimeAsync(60);
    expect(notified).toHaveLength(1);
    drain();
    // 量以真實成交 2+5+3 計；試撮的天地價不入 K 棒。最高價只看得到通知到的那筆
    expect(bars).toEqual([expect.objectContaining({ close: 20012, high: 20012, volume: 11 })]);

    // 試撮單獨成一次通知：不入圖、不吃量
    source.emit('tick_fop', tickFop('09:14:31.000000', 25000, 99, 110, true));
    await vi.advanceTimersByTimeAsync(60);
    drain();
    source.emit('tick_fop', tickFop('09:14:32.000000', 20013, 4, 114));
    source.emit('tick_fop', tickFop('09:14:32.010000', 20014, 6, 120));
    await vi.advanceTimersByTimeAsync(60);
    drain();
    expect(bars).toEqual([expect.objectContaining({ close: 20014, high: 20014, volume: 21 })]);
});
