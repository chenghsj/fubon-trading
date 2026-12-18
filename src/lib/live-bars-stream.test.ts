// live-bars × 真實 quote store：tick_fop 原始事件經 stream.ts 的 50ms 通知合併後，
// 圖表端只看到最後一筆 tick；被合併的成交要靠累計量差分與逐筆紀錄全部算進來。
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
            if (fed.kind === 'trade') for (const trade of fed.trades) appendLiveTrade(bars, trade, 1);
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
    // 量以真實成交 2+5+3 計；試撮的天地價不入 K 棒。被合併的 20015 仍是最高價
    expect(bars).toEqual([expect.objectContaining({ close: 20012, high: 20015, low: 20008, volume: 11 })]);

    // 試撮單獨成一次通知：不入圖、不吃量
    source.emit('tick_fop', tickFop('09:14:31.000000', 25000, 99, 110, true));
    await vi.advanceTimersByTimeAsync(60);
    drain();
    source.emit('tick_fop', tickFop('09:14:32.000000', 20013, 4, 114));
    source.emit('tick_fop', tickFop('09:14:32.010000', 20014, 6, 120));
    await vi.advanceTimersByTimeAsync(60);
    drain();
    expect(bars).toEqual([expect.objectContaining({ close: 20014, high: 20015, volume: 21 })]);
});

// 2026-12-19 夜盤實例：行情延後一次湧入時，圖表只拿到最後一筆，02:00 那根開在
// 39645（富邦 App 是 39617）、前一根也沒收在自己的最後一筆
it('a burst spanning a minute boundary keeps each bar\'s own open, close and volume', async () => {
    const stream = await import('./stream');
    const { appendLiveTrade, createLiveBarAggregator } = await import('./live-bars');
    const { wallClockToUtc } = await import('./utils/kbars');
    stream.ensureStream();
    m.options!.onOwn();
    const source = FakeEventSource.last!;
    const agg = createLiveBarAggregator();
    const bars: { time: number; open: number; high: number; low: number; close: number; volume: number }[] = [];
    const notify = async () => {
        await vi.advanceTimersByTimeAsync(60);
        const fed = agg.feed(stream.getQuote('TXFJ6'), { code: 'TXFJ6' });
        if (fed.kind === 'trade') for (const trade of fed.trades) appendLiveTrade(bars, trade, 1);
        return fed;
    };

    source.emit('tick_fop', tickFop('01:59:30.000000', 39596, 1, 100));
    await notify();
    source.emit('tick_fop', tickFop('01:59:58.000000', 39622, 2, 102));
    source.emit('tick_fop', tickFop('01:59:59.900000', 39620, 1, 103));
    source.emit('tick_fop', tickFop('02:00:00.100000', 39617, 4, 107));
    source.emit('tick_fop', tickFop('02:00:01.000000', 39615, 1, 108));
    source.emit('tick_fop', tickFop('02:00:03.000000', 39645, 3, 111));
    const fed = await notify();
    expect(fed).toMatchObject({ kind: 'trade', trade: { price: 39645, volume: 3 } });
    expect(bars).toEqual([
        { time: wallClockToUtc('2026/10/08T02:00:00'), open: 39596, high: 39622, low: 39596, close: 39620, volume: 4 },
        { time: wallClockToUtc('2026/10/08T02:01:00'), open: 39617, high: 39645, low: 39615, close: 39645, volume: 8 },
    ]);
    // 同一份行情重送不再入棒
    expect(agg.feed(stream.getQuote('TXFJ6'), { code: 'TXFJ6' })).toEqual({ kind: 'skip', reason: 'duplicate' });
});

it('only day-session trades of a merged notification enter a day-only chart', async () => {
    const stream = await import('./stream');
    const { createLiveBarAggregator } = await import('./live-bars');
    stream.ensureStream();
    m.options!.onOwn();
    const source = FakeEventSource.last!;
    const agg = createLiveBarAggregator();
    const feed = async () => {
        await vi.advanceTimersByTimeAsync(60);
        return agg.feed(stream.getQuote('TXFJ6'), { code: 'TXFJ6', dayOnly: 'FUT' });
    };
    source.emit('tick_fop', tickFop('08:30:00.000000', 20000, 1, 1));
    expect(await feed()).toEqual({ kind: 'skip', reason: 'off-session' });
    // 盤前殘留的成交與開盤後的成交擠在同一次通知：只有開盤後的入圖
    source.emit('tick_fop', tickFop('08:44:59.000000', 20001, 2, 3));
    source.emit('tick_fop', tickFop('08:45:00.000000', 20005, 5, 8));
    source.emit('tick_fop', tickFop('08:45:01.000000', 20004, 1, 9));
    const fed = await feed();
    expect(fed.kind === 'trade' && fed.trades.map(t => [t.price, t.volume])).toEqual([[20005, 5], [20004, 1]]);
    // 收盤前最後一筆與盤外的成交擠在同一次通知：日盤那筆仍入圖，盤外的量不留到下一筆
    source.emit('tick_fop', tickFop('13:44:59.980000', 20010, 4, 13));
    source.emit('tick_fop', tickFop('14:10:00.000000', 20011, 9, 22));
    const closing = await feed();
    expect(closing.kind === 'trade' && closing.trades.map(t => [t.price, t.volume])).toEqual([[20010, 4]]);
    source.emit('tick_fop', tickFop('14:10:01.000000', 20012, 1, 23));
    expect(await feed()).toEqual({ kind: 'skip', reason: 'off-session' });
});

it('a truncated trade log still accounts for the whole volume', async () => {
    const stream = await import('./stream');
    const { createLiveBarAggregator } = await import('./live-bars');
    stream.ensureStream();
    m.options!.onOwn();
    const source = FakeEventSource.last!;
    const agg = createLiveBarAggregator();
    source.emit('tick_fop', tickFop('09:00:00.000000', 20000, 1, 1));
    await vi.advanceTimersByTimeAsync(60);
    agg.feed(stream.getQuote('TXFJ6'), { code: 'TXFJ6' });
    for (let n = 1; n <= 5000; n++) source.emit('tick_fop', tickFop('09:00:01.000000', 20000 + n, 1, 1 + n));
    await vi.advanceTimersByTimeAsync(60);
    const fed = agg.feed(stream.getQuote('TXFJ6'), { code: 'TXFJ6' });
    if (fed.kind !== 'trade') throw new Error('expected trades');
    expect(fed.trades.length).toBeLessThan(5000);
    expect(fed.trades.reduce((sum, t) => sum + t.volume, 0)).toBe(5000);
    expect(fed.trade.price).toBe(25000);
    expect(stream.getQuote('TXFJ6')!.tradeLog!.buffer.items.length).toBeLessThanOrEqual(4096);
});

// Shioaji Server 1.7 的 quote_idx 照送上游 QuoteIdxV1 欄位（Amount 為這一筆更新的成交金額，
// AmountSum 為累計；Decimal 欄位是字串）。欄位名稱與 stream-index-close.test.ts 同一份實際事件
const quoteIdx = (time: string, close: string, amount: string, amountSum: string) => ({
    Code: 'IX0001', Exchange: 'TSE', Date: '2026/10/19', Time: time, Reference: '47111.26',
    Open: '46844.64', High: '46844.64', Low: '46170.0', Close: close,
    Amount: amount, AmountSum: amountSum, Volume: 0, VolSum: 0, Count: 0, CountSum: 0,
    Raise: 160, Flat: 72, Fall: 862, RaiseStop: 7, FallStop: 2, EstimateAmountSum: '929210000000',
});

it('a coalesced notification carries every index update into the minute amount', async () => {
    const stream = await import('./stream');
    const { createIndexAmountDelta } = await import('./live-bars');
    stream.ensureStream();
    m.options!.onOwn();
    const source = FakeEventSource.last!;
    const notified: ReturnType<typeof stream.getQuote>[] = [];
    stream.subscribeQuoteStore('IX0001', () => notified.push(stream.getQuote('IX0001')));
    const delta = createIndexAmountDelta();

    // 第一筆通知沒有前值可比：取這一筆自己的 amount（更早的在歷史裡）
    source.emit('quote_idx', quoteIdx('13:20:00.000000', '46822.08', '1230000000', '644150000000'));
    await vi.advanceTimersByTimeAsync(60);
    expect(notified).toHaveLength(1);
    expect(delta.take('IX0001', notified[0])).toBe(1_230_000_000);

    // 三筆指數更新擠在同一個 50ms 視窗：只通知最後一筆
    source.emit('quote_idx', quoteIdx('13:20:05.000000', '46823.10', '800000000', '644950000000'));
    source.emit('quote_idx', quoteIdx('13:20:10.000000', '46824.55', '1500000000', '646450000000'));
    source.emit('quote_idx', quoteIdx('13:20:15.000000', '46821.90', '900000000', '647350000000'));
    await vi.advanceTimersByTimeAsync(60);
    expect(notified).toHaveLength(2);
    const merged = notified[1]!;
    // 修正前圖表取 index.amount：只剩最後一筆的 9 億，漏掉 23 億
    expect(Number(merged.index!.amount)).toBe(900_000_000);
    // 累計差分涵蓋三筆，且與上游 AmountSum 的增量一致
    expect(delta.take('IX0001', merged)).toBe(3_200_000_000);
    expect(Number(merged.index!.amount_sum) - 644_150_000_000).toBe(3_200_000_000);
    // 同一份累計值重送（圖表依賴變動重跑）不重複計入
    expect(delta.take('IX0001', merged)).toBe(0);

    // 沒有 Amount 的更新（只有漲跌家數）不動累計值，也不算額
    source.emit('quote_idx', { ...quoteIdx('13:20:20.000000', '46821.90', '0', '647350000000'), Amount: undefined });
    await vi.advanceTimersByTimeAsync(60);
    expect(delta.take('IX0001', notified[2])).toBe(0);
    expect(notified[2]!.indexAmount).toEqual(merged.indexAmount);
});

// 指數累計金額以 AmountSum 增量為準：不依賴 Amount 是不是「單筆金額」
it('index amount follows AmountSum: resends, missing Amount, missing AmountSum, and resets', async () => {
    const stream = await import('./stream');
    const { createIndexAmountDelta } = await import('./live-bars');
    stream.ensureStream();
    m.options!.onOwn();
    const source = FakeEventSource.last!;
    const delta = createIndexAmountDelta();
    const next = async (payload: Record<string, unknown>) => {
        source.emit('quote_idx', payload);
        await vi.advanceTimersByTimeAsync(60);
        return delta.take('IX0001', stream.getQuote('IX0001'));
    };

    expect(await next(quoteIdx('13:20:00.000000', '46822.08', '1230000000', '644150000000'))).toBe(1_230_000_000);
    // 重連 resubscribeAll 後重送同一筆 quote_idx：AmountSum 沒變，不重複計入
    expect(await next(quoteIdx('13:20:00.000000', '46822.08', '1230000000', '644150000000'))).toBe(0);
    // AmountSum 增加但沒有 Amount（或 Amount 為 0）：仍以增量計入
    expect(await next({ ...quoteIdx('13:20:05.000000', '46823.10', '0', '644950000000'), Amount: undefined })).toBe(800_000_000);
    expect(await next(quoteIdx('13:20:10.000000', '46824.55', '0', '645450000000'))).toBe(500_000_000);
    // 沒有 AmountSum：退回這一筆的 Amount
    expect(await next({ ...quoteIdx('13:20:15.000000', '46821.90', '300000000', '0'), AmountSum: undefined })).toBe(300_000_000);
    // 下一筆又帶 AmountSum：上一筆的 Amount 已推進基準，不會重算（645.45+3+2=645.95 億）
    expect(await next(quoteIdx('13:20:20.000000', '46821.00', '200000000', '645950000000'))).toBe(200_000_000);
    // AmountSum 為 0（只帶漲跌家數）：當成沒有 AmountSum，基準不歸零，下一筆不會暴增
    expect(await next(quoteIdx('13:20:25.000000', '46821.00', '0', '0'))).toBe(0);
    expect(await next(quoteIdx('13:20:30.000000', '46821.50', '100000000', '646050000000'))).toBe(100_000_000);
    // AmountSum 變小：視為上游重設，取這一筆的 Amount，之後從新的 AmountSum 繼續差分
    expect(await next(quoteIdx('08:59:55.000000', '46900.00', '400000000', '400000000'))).toBe(400_000_000);
    expect(await next(quoteIdx('09:00:00.000000', '46910.00', '700000000', '1100000000'))).toBe(700_000_000);
});
