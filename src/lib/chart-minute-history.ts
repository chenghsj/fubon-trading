import { CLOSE_GRACE, hasNightSession, sessionWindowFor } from './intraday-session';
import type { SecurityType } from './types/contract';
import type { Candle } from './types/market';
import { aggregate, calendarHistoryDays, dateStrOffset, wallClockToUtc } from './utils/kbars';

// Minute bars start at each session's open; calendar bars follow the trading
// day when a session type is given (see utils/kbars.candleBucket).
// sessionAligned：期貨改用富邦原生、從 08:45／15:00 起算的分 K（後端
// session_aligned），來源可直接用 60／30 分；否則是整點對齊的來源。
export function historyTimeframe(kind: SecurityType, minutes: number, sessionAligned = false) {
    if (kind !== 'STK' && kind !== 'FUT') return 1;
    // 整點對齊的期貨來源要從 08:45 起算時，只能用整除 45 分的週期。
    if (kind === 'FUT' && !sessionAligned && minutes === 240) return 15;
    const supported = kind === 'STK' ? [60, 30, 15, 10, 5, 3] : [60, 30, 15, 10, 5];
    return supported.find(width => minutes % width === 0) ?? 1;
}

export interface MinuteHistory {
    resolution: number;
    days: number;
    includePreviousNight: boolean;
    raw: Candle[];
}

// Never split a coarse bar into finer bars. Prefer the longest compatible
// window, and prefer an exact match when it already covers the request.
export function compatibleHistory(cache: Map<number, MinuteHistory>, days: number, minutes: number) {
    let best: MinuteHistory | undefined;
    for (const entry of cache.values()) {
        if (!entry.raw.length || minutes % entry.resolution !== 0) continue;
        if (entry.resolution === minutes && entry.days >= days) return entry;
        if (!best || entry.days > best.days) best = entry;
    }
    return best;
}

// A wider page can arrive at a coarser resolution than the cached preview.
// Preserve the finer source separately for switches back and live updates.
// sessionType：來源已依盤別對齊時，合併成較粗週期也要依盤別分桶。
export function prependPage(history: MinuteHistory, page: Candle[], resolution: number, days: number, sessionType?: SecurityType) {
    const width = Math.max(history.resolution, resolution);
    const recent = history.resolution === width ? history.raw : aggregate(history.raw, width, sessionType, history.resolution);
    const boundary = recent[0]?.time ?? Infinity;
    const older = (resolution === width ? page : aggregate(page, width, sessionType, resolution)).filter(bar => bar.time < boundary);
    return {
        ...history, days, resolution: width,
        raw: older.length ? [...older, ...recent] : recent,
    };
}

// When switching to weeks/months, skip the partial oldest bucket until the
// older page has arrived. A negative result means no complete start is known.
export function availableDays(history: MinuteHistory, requested: number, minutes: number) {
    let days = Math.min(requested, history.days);
    while (days >= 0 && calendarHistoryDays(days, minutes) > history.days) days--;
    return days;
}

export function barsForWindow(history: MinuteHistory, days: number, minutes: number, sessionType?: SecurityType) {
    const { raw } = history;
    let start = 0;
    if (days < history.days) {
        const midnight = wallClockToUtc(dateStrOffset(days));
        // Close labels at midnight belong to the preceding day.
        start = raw.length;
        while (start && raw[start - 1]!.time > midnight) start--;
        // Fubon indexes the night session by the next trading date. The last
        // observed minute before the cutoff can be Friday night's Saturday
        // close when the requested range starts on Monday.
        const previous = raw[start - 1];
        // 日／週／月 K 依交易日歸屬時，最舊那根也要帶上它前一晚的夜盤。
        const tradingDays = !!sessionType && hasNightSession(sessionType);
        if (history.includePreviousNight && (minutes < 1440 || tradingDays) && previous) {
            const session = sessionWindowFor('FUT', previous.time - CLOSE_GRACE);
            if (session.night && previous.time > session.start) {
                while (start && raw[start - 1]!.time > session.start) start--;
            }
        }
    }
    // Keep the live series independent of the minute source, including 1m.
    // 盤別分桶時同週期也要重切：後端來源是整點對齊，收盤成交可能落在 13:50／14:00。
    if (minutes === history.resolution && !(sessionType && minutes > 1)) {
        const bars = raw.slice(start);
        // Only the live tail is mutable.
        if (bars.length) bars[bars.length - 1] = { ...bars[bars.length - 1]! };
        return bars;
    }
    return aggregate(start ? raw.slice(start) : raw, minutes, sessionType, history.resolution);
}

export function appendTrade(bars: Candle[], bucket: number, price: number, volume: number) {
    const last = bars.at(-1);
    if (!last || bucket > last.time) {
        const bar = { time: bucket, open: price, high: price, low: price, close: price, volume };
        bars.push(bar);
        return bar;
    }
    if (bucket < last.time) return null;
    last.high = Math.max(last.high, price);
    last.low = Math.min(last.low, price);
    last.close = price;
    last.volume += volume;
    return last;
}
