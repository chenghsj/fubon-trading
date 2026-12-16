// live-bars：即時行情 → K 棒的純邏輯回歸測試。
// 404d5ca1／dc238be3／6a572f1e／cc559d3a 修過的都是這段膠水，這裡不經 React、
// 不經 lightweight-charts 直接重現。行情以 stream.ts 的 QuoteState 形狀送入，
// tick 欄位取自 Shioaji tick_fop 的實際事件（close 為字串）。
import { describe, expect, it } from 'vitest';
import type { Candle } from './types/market';
import { appendLiveTrade, createIndexAmountDelta, createLiveBarAggregator, createTradeVolumeDelta, liveBucket, type LiveFeedResult, type LiveQuoteLike } from './live-bars';
import { wallClockToUtc } from './utils/kbars';

// tick_fop 事件（sidecar 轉送的 JSON，欄位與型別照實際 payload）
const wire = (over: Record<string, unknown> = {}) => ({
    code: 'TXFR1', date: '2026/10/08', time: '09:14:30.123456', open: '20000', avg_price: '20003.1',
    close: '20010', high: '20012', low: '19998', amount: '20010', total_amount: '120060',
    volume: 2, total_volume: 6, tick_type: 1, chg_type: 2, price_chg: '10', pct_chg: '0.05',
    simtrade: false, ...over,
});

const q = (tick: ReturnType<typeof wire>, tradeVolume: { epoch: number; total: number } | undefined, seq: number): LiveQuoteLike =>
    ({ tick, ...(tradeVolume ? { tradeVolume } : {}), seq }) as LiveQuoteLike;

const tradeOf = (r: LiveFeedResult) => {
    if (r.kind !== 'trade') throw new Error(`skipped: ${r.reason}`);
    return r.trade;
};

describe('createTradeVolumeDelta', () => {
    it('counts every trade coalesced into one notification (dc238be3)', () => {
        const v = createTradeVolumeDelta();
        expect(v.take('TXFR1', q(wire({ volume: 2 }), { epoch: 1, total: 2 }, 1))).toBe(2);
        // 5 口與 3 口落在同一個 50ms 視窗：只通知最後一筆（volume 3），累計到 10
        expect(v.take('TXFR1', q(wire({ volume: 3 }), { epoch: 1, total: 10 }, 3))).toBe(8);
    });

    it('returns 0 when the same running total is taken again', () => {
        const v = createTradeVolumeDelta();
        const quote = q(wire({ volume: 4 }), { epoch: 1, total: 4 }, 1);
        expect(v.take('TXFR1', quote)).toBe(4);
        expect(v.take('TXFR1', quote)).toBe(0);
    });

    it('does not count trades made while following another symbol (6a572f1e)', () => {
        const v = createTradeVolumeDelta();
        expect(v.take('TXFR1', q(wire(), { epoch: 1, total: 2 }, 1))).toBe(2);
        v.follow('MXFR1');
        v.follow('TXFR1');
        // 離開期間累計到 502；歷史已含那些量，只能加這一筆的 3 口
        expect(v.take('TXFR1', q(wire({ volume: 3 }), { epoch: 1, total: 502 }, 9))).toBe(3);
    });

    it('falls back to the tick size when the store was rebuilt (new epoch)', () => {
        const v = createTradeVolumeDelta();
        v.take('TXFR1', q(wire(), { epoch: 1, total: 50 }, 1));
        expect(v.take('TXFR1', q(wire({ volume: 4 }), { epoch: 2, total: 4 }, 1))).toBe(4);
    });

    it('carries real trades merged before a 試撮 to the next real notification', () => {
        const v = createTradeVolumeDelta();
        v.take('TXFR1', q(wire(), { epoch: 1, total: 2 }, 1));
        // 5 口成交後緊跟一筆試撮，同一次通知只看得到試撮
        expect(v.take('TXFR1', q(wire({ simtrade: true, volume: 99 }), { epoch: 1, total: 7 }, 2))).toBe(0);
        expect(v.take('TXFR1', q(wire({ volume: 1 }), { epoch: 1, total: 8 }, 3))).toBe(6);
    });

    it('ignores other symbols, index quotes and 試撮', () => {
        const v = createTradeVolumeDelta();
        expect(v.take('TXFR1', q(wire({ code: 'MXFR1' }), { epoch: 1, total: 2 }, 1))).toBe(0);
        expect(v.take('TXFR1', { index: { code: 'TXFR1', date: '2026-10-08', time: '09:14:30', close: '20010' }, seq: 1 })).toBe(0);
        // 試撮沒有真實成交：無基準時也不能退回它的揭示量
        expect(v.take('TXFR1', q(wire({ simtrade: true, volume: 99 }), undefined, 2))).toBe(0);
        expect(v.take('TXFR1', undefined)).toBe(0);
    });
});

// quote_idx 正規化後的 index（stream.ts normalizeIndexQuote 的形狀；amount 為字串）
const idx = (amount: string | undefined, code = 'IX0001') =>
    ({ code, date: '2026/10/19', time: '13:20:15.000000', close: '46821.90', ...(amount === undefined ? {} : { amount }) });
const iq = (index: ReturnType<typeof idx>, indexAmount: { epoch: number; total: number } | undefined, seq: number): LiveQuoteLike =>
    ({ index, ...(indexAmount ? { indexAmount } : {}), seq }) as LiveQuoteLike;

describe('createIndexAmountDelta', () => {
    it('counts every index update coalesced into one notification', () => {
        const a = createIndexAmountDelta();
        expect(a.take('IX0001', iq(idx('1230000000'), { epoch: 1, total: 1_230_000_000 }, 1))).toBe(1_230_000_000);
        // 8 億、15 億、9 億同一次通知：index.amount 只剩 9 億，累計差分是 32 億
        expect(a.take('IX0001', iq(idx('900000000'), { epoch: 1, total: 4_430_000_000 }, 4))).toBe(3_200_000_000);
    });

    it('falls back to the update amount when the store was rebuilt or the symbol changed', () => {
        const a = createIndexAmountDelta();
        a.take('IX0001', iq(idx('100'), { epoch: 1, total: 5_000 }, 1));
        // store 重建（epoch 換新）：沒有可比的前值，只算這一筆
        expect(a.take('IX0001', iq(idx('300'), { epoch: 2, total: 300 }, 1))).toBe(300);
        // 換到別的指數再回來：離開期間的額在重新載入的歷史裡
        a.follow('IX0043');
        expect(a.take('IX0001', iq(idx('70'), { epoch: 2, total: 9_000 }, 9))).toBe(70);
        // reset() 同樣丟掉基準
        a.reset();
        expect(a.take('IX0001', iq(idx('20'), { epoch: 2, total: 9_020 }, 10))).toBe(20);
    });

    it('ignores ticks, other indices and updates without an amount', () => {
        const a = createIndexAmountDelta();
        expect(a.take('IX0001', undefined)).toBe(0);
        expect(a.take('TXFR1', q(wire(), { epoch: 1, total: 2 }, 1))).toBe(0);
        expect(a.take('IX0001', iq(idx('500', 'IX0043'), { epoch: 1, total: 500 }, 1))).toBe(0);
        expect(a.take('IX0001', iq(idx(undefined), undefined, 1))).toBe(0);
        expect(a.take('IX0001', iq(idx('abc'), undefined, 2))).toBe(0);
    });
});

describe('createLiveBarAggregator', () => {
    const ctx = { code: 'TXFR1' };

    it('accumulates ticks inside the current candle (404d5ca1)', () => {
        const agg = createLiveBarAggregator();
        const bars: Candle[] = [{ time: wallClockToUtc('2026-10-08T09:15:00'), open: 20000, high: 20000, low: 20000, close: 20000, volume: 10 }];
        const a = tradeOf(agg.feed(q(wire({ close: '20100', volume: 2 }), { epoch: 1, total: 2 }, 1), ctx));
        const b = tradeOf(agg.feed(q(wire({ close: '19900', volume: 3 }), { epoch: 1, total: 5 }, 2), ctx));
        expect(appendLiveTrade(bars, a, 5)).toBe(bars[0]);
        expect(appendLiveTrade(bars, b, 5)).toBe(bars[0]);
        expect(bars).toEqual([{ time: wallClockToUtc('2026-10-08T09:15:00'), open: 20000, high: 20100, low: 19900, close: 19900, volume: 15 }]);
    });

    it('skips the same quote fed again with a new object reference (404d5ca1)', () => {
        const agg = createLiveBarAggregator();
        expect(agg.feed(q(wire(), { epoch: 1, total: 2 }, 1), ctx).kind).toBe('trade');
        expect(agg.feed(q(wire(), { epoch: 1, total: 2 }, 1), ctx)).toEqual({ kind: 'skip', reason: 'duplicate' });
    });

    it('skips a re-run with the very same tick even after a book update bumped seq', () => {
        const agg = createLiveBarAggregator();
        const tick = wire();
        expect(agg.feed(q(tick, { epoch: 1, total: 2 }, 1), ctx).kind).toBe('trade');
        // 換週期重跑 effect：tick 是同一個物件，seq 因五檔更新而跳號
        expect(agg.feed(q(tick, { epoch: 1, total: 2 }, 2), { code: 'TXFR1' })).toEqual({ kind: 'skip', reason: 'duplicate' });
    });

    it('counts coalesced trades in the bar volume (dc238be3)', () => {
        const agg = createLiveBarAggregator();
        const bars: Candle[] = [];
        appendLiveTrade(bars, tradeOf(agg.feed(q(wire({ volume: 2 }), { epoch: 1, total: 2 }, 1), ctx)), 1);
        appendLiveTrade(bars, tradeOf(agg.feed(q(wire({ volume: 3 }), { epoch: 1, total: 10 }, 3), ctx)), 1);
        expect(bars.at(-1)!.volume).toBe(10);
    });

    it('does not double count after switching symbols and back (6a572f1e)', () => {
        const agg = createLiveBarAggregator();
        expect(tradeOf(agg.feed(q(wire(), { epoch: 1, total: 2 }, 1), ctx)).volume).toBe(2);
        // 換到 MXFR1 時還沒有行情
        expect(agg.feed(undefined, { code: 'MXFR1' })).toEqual({ kind: 'skip', reason: 'no-quote' });
        agg.follow('TXFR1');
        expect(tradeOf(agg.feed(q(wire({ volume: 3 }), { epoch: 1, total: 502 }, 9), ctx)).volume).toBe(3);
    });

    it('does not treat another symbol reusing the same seq as a duplicate (cc559d3a)', () => {
        const agg = createLiveBarAggregator();
        expect(tradeOf(agg.feed(q(wire({ volume: 2 }), undefined, 1), ctx)).volume).toBe(2);
        agg.follow('MXFR1');
        const next = agg.feed(q(wire({ code: 'MXFR1', volume: 3 }), undefined, 1), { code: 'MXFR1' });
        expect(tradeOf(next)).toMatchObject({ code: 'MXFR1', volume: 3 });
    });

    it('two trades in the same second are distinct even without seq', () => {
        const agg = createLiveBarAggregator();
        const a = { tick: wire({ time: '09:14:30.100000' }) } as LiveQuoteLike;
        const b = { tick: wire({ time: '09:14:30.900000' }) } as LiveQuoteLike;
        expect(agg.feed(a, ctx).kind).toBe('trade');
        expect(agg.feed(b, ctx).kind).toBe('trade');
    });

    it('keeps the seq-keyed dedupe across symbols even without follow()', () => {
        // feed 自己就會換追蹤商品；同 seq、同時間的另一檔仍是新成交
        const agg = createLiveBarAggregator();
        agg.feed(q(wire(), undefined, 1), ctx);
        expect(agg.feed(q(wire({ code: 'MXFR1' }), undefined, 1), { code: 'MXFR1' }).kind).toBe('trade');
    });

    it('drops 試撮 without consuming volume', () => {
        const agg = createLiveBarAggregator();
        agg.feed(q(wire(), { epoch: 1, total: 2 }, 1), ctx);
        expect(agg.feed(q(wire({ simtrade: true, close: '25000' }), { epoch: 1, total: 2 }, 2), ctx)).toEqual({ kind: 'skip', reason: 'simtrade' });
        expect(tradeOf(agg.feed(q(wire({ time: '09:14:31.000000' }), { epoch: 1, total: 7 }, 3), ctx)).volume).toBe(5);
    });

    it('day-only: night trades are not drawn but their volume is not carried into the day', () => {
        const agg = createLiveBarAggregator();
        const day = { code: 'TXFR1', dayOnly: 'FUT' as const };
        const night = q(wire({ date: '2026/10/08', time: '15:00:05.000000', volume: 4 }), { epoch: 1, total: 4 }, 1);
        expect(agg.feed(night, day)).toEqual({ kind: 'skip', reason: 'off-session' });
        const open = q(wire({ date: '2026/10/09', time: '08:45:00.000000', volume: 1 }), { epoch: 1, total: 9 }, 2);
        expect(tradeOf(agg.feed(open, day)).volume).toBe(5);
        // 不限日盤時同一筆夜盤照畫
        expect(createLiveBarAggregator().feed(night, ctx).kind).toBe('trade');
    });

    it('rejects other symbols and unusable prices', () => {
        const agg = createLiveBarAggregator();
        expect(agg.feed(q(wire({ code: 'MXFR1' }), undefined, 1), ctx)).toEqual({ kind: 'skip', reason: 'other-code' });
        expect(agg.feed(q(wire({ close: 'n/a' }), undefined, 1), ctx)).toEqual({ kind: 'skip', reason: 'bad-price' });
    });

    it('index quotes move the bar without volume', () => {
        const agg = createLiveBarAggregator();
        const t = tradeOf(agg.feed({ index: { code: 'TSE001', date: '2026-10-08', time: '09:14:30', close: '23001.5' }, seq: 1 }, { code: 'TSE001' }));
        expect(t).toEqual({ code: 'TSE001', time: wallClockToUtc('2026-10-08T09:14:30'), price: 23001.5, volume: 0 });
    });

    it('rearm() lets the current quote apply again with zero extra volume', () => {
        const agg = createLiveBarAggregator();
        const quote = q(wire(), { epoch: 1, total: 2 }, 1);
        agg.feed(quote, ctx);
        agg.rearm();
        expect(tradeOf(agg.feed(quote, ctx)).volume).toBe(0);
    });

    it('reset() forgets the volume baseline', () => {
        const agg = createLiveBarAggregator();
        agg.feed(q(wire(), { epoch: 1, total: 2 }, 1), ctx);
        agg.reset();
        expect(tradeOf(agg.feed(q(wire({ volume: 3 }), { epoch: 1, total: 40 }, 2), ctx)).volume).toBe(3);
    });
});

describe('liveBucket', () => {
    it('labels a trade with its closing time, like 1-minute history', () => {
        const trade = { code: 'TXFR1', time: wallClockToUtc('2026-10-08T09:14:30'), price: 1, volume: 1 };
        expect(liveBucket(trade, 1)).toBe(wallClockToUtc('2026-10-08T09:15:00'));
        expect(liveBucket(trade, 5)).toBe(wallClockToUtc('2026-10-08T09:15:00'));
        expect(liveBucket(trade, 15)).toBe(wallClockToUtc('2026-10-08T09:15:00'));
        expect(liveBucket(trade, 60)).toBe(wallClockToUtc('2026-10-08T10:00:00'));
    });

    it('drops a trade older than the series tail', () => {
        const bars: Candle[] = [{ time: wallClockToUtc('2026-10-08T09:20:00'), open: 1, high: 1, low: 1, close: 1, volume: 1 }];
        const trade = { code: 'TXFR1', time: wallClockToUtc('2026-10-08T09:14:30'), price: 2, volume: 1 };
        expect(appendLiveTrade(bars, trade, 5)).toBeNull();
        expect(bars[0]!.volume).toBe(1);
    });
});
