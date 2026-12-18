// 即時行情 → K 棒的純邏輯：成交量差分、去重、試撮／僅日盤過濾。
// 不碰 React 與 lightweight-charts；圖表元件只負責把結果畫上去。
//
// 行情通知每 50ms 合併一次（stream.ts QUOTE_FLUSH_MS），同一個視窗內的
// 多筆成交只會通知最後一筆。quote store 另記累計真實成交量
// `tradeVolume {epoch,total}`，消費端以前後兩次通知的差分得到「這次通知
// 涵蓋的成交量」；只看 `tick.volume` 會漏掉被合併的那幾筆。
// K 棒還需要每一筆的價格與時間（開高低、跨分鐘的量歸屬），由 `tradeLog` 逐筆補回。指數的分鐘成交金額
// 同理：store 以 AmountSum 增量記 `indexAmount {epoch,total}`，以 createIndexAmountDelta 取差分。
import { appendTrade } from './chart-minute-history';
import { isDaySessionTick } from './intraday-session';
import type { Candle } from './types/market';
import type { SecurityType } from './types/contract';
import { candleBucket, wallClockToUtc } from './utils/kbars';

export interface TradeVolume {
    epoch: number;
    total: number;
}

/** quote store 的一筆狀態（stream.ts QuoteState 的結構子集） */
export interface LiveQuoteLike {
    tick?: {
        code: string;
        date: string;
        time: string;
        close: string | number;
        volume?: number;
        simtrade?: boolean;
    };
    index?: { code: string; date: string; time: string; close: string | number; amount?: string };
    tradeVolume?: TradeVolume;
    /** 逐筆成交紀錄（stream.ts TradeLog 的結構子集） */
    tradeLog?: {
        epoch: number;
        count: number;
        buffer: { count: number; items: { date: string; time: string; price: number; volume: number }[] };
    };
    indexAmount?: TradeVolume;
    seq?: number;
}

export interface TradeVolumeDelta {
    /** 這次通知涵蓋的真實成交量；同一份累計值重複送入時回傳 0 */
    take(code: string, quote: LiveQuoteLike | undefined): number;
    /** 改追蹤另一個商品：基準屬於別的商品就丟掉 */
    follow(code: string): void;
    reset(): void;
}

/**
 * 累計值差分的共用骨架。基準以「商品＋epoch」為準：換商品或 store 重建
 * （epoch 變了）時沒有可比的前值，退回這一筆通知自己的量 — 離開期間
 * 的量已在重新載入的歷史裡，不能再加一次。
 * `read` 回傳 null 表示這次通知不算（基準也不動）。
 */
function createRunningDelta(
    read: (code: string, quote: LiveQuoteLike | undefined) => { running?: TradeVolume; own: number } | null,
): TradeVolumeDelta {
    let seen: ({ code: string } & TradeVolume) | null = null;
    const follow = (code: string) => {
        if (seen && seen.code !== code) seen = null;
    };
    return {
        follow,
        reset() {
            seen = null;
        },
        take(code, quote) {
            follow(code);
            const hit = read(code, quote);
            if (!hit) return 0;
            const { running, own } = hit;
            const delta = running && seen?.epoch === running.epoch
                ? Math.max(0, running.total - seen.total)
                : own;
            if (running) seen = { code, ...running };
            return delta;
        },
    };
}

/** 累計成交量差分（期貨／個股的 tick） */
export function createTradeVolumeDelta(): TradeVolumeDelta {
    return createRunningDelta((code, quote) => {
        const tick = quote?.tick;
        if (!tick || tick.code !== code) return null;
        // 試撮不吃量：同一視窗裡先成交、後試撮時，累計值已含那些成交，
        // 留給下一筆真實成交的通知一起算，否則呼叫端丟掉試撮時量也跟著丟
        if (tick.simtrade) return null;
        return { running: quote.tradeVolume, own: tick.volume ?? 0 };
    });
}

/**
 * 指數累計成交金額差分：這次通知涵蓋的成交金額（store 以 AmountSum 增量累計）。
 * 換商品、store 重建時同 createTradeVolumeDelta，退回這一筆自己的 amount。
 */
export function createIndexAmountDelta(): TradeVolumeDelta {
    return createRunningDelta((code, quote) => {
        const index = quote?.index;
        if (!index || index.code !== code) return null;
        const own = Number(index.amount);
        return { running: quote.indexAmount, own: Number.isFinite(own) && own > 0 ? own : 0 };
    });
}

/** 一筆可以畫進 K 棒的即時成交 */
export interface LiveTrade {
    code: string;
    /** 成交時間（台灣牆上時間編成 UTC 秒，與 K 棒同一套） */
    time: number;
    price: number;
    /** 這次通知涵蓋的真實成交量 */
    volume: number;
}

export type LiveFeedSkip = 'no-quote' | 'other-code' | 'simtrade' | 'bad-price' | 'off-session' | 'duplicate';

/**
 * `trades`：這次通知涵蓋的每一筆成交，依成交先後；`trade` 是其中最新的一筆。
 * 沒有逐筆紀錄可比（第一筆通知、指數、store 重建）時只有通知到的那一筆。
 */
export type LiveFeedResult =
    | { kind: 'trade'; trade: LiveTrade; trades: LiveTrade[] }
    | { kind: 'skip'; reason: LiveFeedSkip };

export interface LiveFeedContext {
    /** 圖表目前的商品 */
    code: string;
    /** 僅日盤：給商品類別時夜盤／盤外成交不入圖（量仍計入基準） */
    dayOnly?: SecurityType;
}

export interface LiveBarAggregator {
    feed(quote: LiveQuoteLike | undefined, ctx: LiveFeedContext): LiveFeedResult;
    /** 改追蹤另一個商品（同商品時不動） */
    follow(code: string): void;
    /** 允許同一筆行情再送一次（換圖表脈絡後重套；量的差分仍精確為 0） */
    rearm(): void;
    /** 忘掉所有基準與去重狀態 */
    reset(): void;
}

export function createLiveBarAggregator(): LiveBarAggregator {
    const volume = createTradeVolumeDelta();
    // 逐筆紀錄讀到第幾筆；基準規則同成交量差分（換商品、store 重建就沒有前值）
    let logged: { epoch: number; count: number } | null = null;
    // 這次通知新增的逐筆成交；沒有可比的前值時回傳空陣列
    const takeLogged = (quote: LiveQuoteLike): LiveTrade[] => {
        const log = quote.tradeLog;
        const from = log && logged?.epoch === log.epoch ? logged.count : undefined;
        logged = log ? { epoch: log.epoch, count: log.count } : null;
        if (!log || from === undefined) return [];
        const { items, count } = log.buffer;
        const first = count - items.length;
        const out: LiveTrade[] = [];
        for (let n = Math.max(from, first); n < log.count; n++) {
            const item = items[n - first]!;
            out.push({ code: quote.tick!.code, time: wallClockToUtc(`${item.date}T${item.time}`), price: item.price, volume: item.volume });
        }
        return out;
    };
    let lastTick: object | undefined;
    let lastKey = '';
    let followed = '';
    const rearm = () => {
        lastTick = undefined;
        lastKey = '';
    };
    const follow = (code: string) => {
        volume.follow(code);
        if (followed !== code) {
            rearm();
            logged = null;
        }
        followed = code;
    };
    return {
        follow,
        rearm,
        reset() {
            volume.reset();
            logged = null;
            rearm();
        },
        feed(quote, ctx) {
            follow(ctx.code);
            const live = quote?.tick ?? quote?.index;
            if (!quote || !live) return { kind: 'skip', reason: 'no-quote' };
            if (live.code !== ctx.code) return { kind: 'skip', reason: 'other-code' };
            // 試撮 (simtrade) 揭示價可以是漲跌停天地價 — 畫進 K 棒會把
            // Y 軸尺度撐爆（issue #5），一律排除
            if (quote.tick?.simtrade) return { kind: 'skip', reason: 'simtrade' };
            const price = Number(live.close);
            if (!Number.isFinite(price)) return { kind: 'skip', reason: 'bad-price' };
            const time = wallClockToUtc(`${live.date}T${live.time}`);
            // 僅日盤：夜盤/盤外成交不入圖（與歷史濾法同一套 label 判斷），
            // 但量要記進基準，否則下一筆日盤成交會把它們算進來
            if (ctx.dayOnly && !isDaySessionTick(ctx.dayOnly, time)) {
                volume.take(ctx.code, quote);
                // 收盤前後擠在同一次通知：最後一筆在盤外，前面屬於日盤的仍要入圖
                const kind = ctx.dayOnly;
                const day = quote.tick ? takeLogged(quote).filter(t => isDaySessionTick(kind, t.time)) : [];
                if (day.length) return { kind: 'trade', trade: day[day.length - 1]!, trades: day };
                return { kind: 'skip', reason: 'off-session' };
            }
            // 同一筆行情換了物件參照、或圖表其他依賴變動重跑時不重複套用。
            // seq 是各商品各自遞增（重連後重數），要連同商品、原始成交時間
            // （含微秒）與累計量一起比
            const tv = quote.tradeVolume;
            const key = `${live.code}|${live.date}|${live.time}|${quote.seq ?? ''}|${tv ? `${tv.epoch}:${tv.total}` : ''}`;
            if (live === lastTick || key === lastKey) return { kind: 'skip', reason: 'duplicate' };
            lastTick = live;
            lastKey = key;
            const total = volume.take(ctx.code, quote);
            let trades = quote.tick ? takeLogged(quote) : [];
            if (trades.length) {
                // 紀錄被截短（兩次通知之間超過保留筆數）時，少掉的量補在最早那筆
                const known = trades.reduce((sum, t) => sum + t.volume, 0);
                if (total > known) trades[0] = { ...trades[0]!, volume: trades[0]!.volume + total - known };
                // 僅日盤：同一次通知裡盤外的成交不入圖，量也不算
                const kind = ctx.dayOnly;
                if (kind) trades = trades.filter(t => isDaySessionTick(kind, t.time));
            }
            if (!trades.length) trades = [{ code: live.code, time, price, volume: total }];
            return { kind: 'trade', trade: trades[trades.length - 1]!, trades };
        },
    };
}

/** 即時成交落在哪個 close-label-right 桶（與 aggregate/1 分 K 歷史同慣例） */
export function liveBucket(trade: LiveTrade, minutes: number, sessionType?: SecurityType): number {
    return candleBucket(trade.time, minutes, 'tick', sessionType);
}

/** 把即時成交併進 K 棒序列；比尾端還舊的桶回傳 null */
export function appendLiveTrade(bars: Candle[], trade: LiveTrade, minutes: number, sessionType?: SecurityType): Candle | null {
    return appendTrade(bars, liveBucket(trade, minutes, sessionType), trade.price, trade.volume);
}
