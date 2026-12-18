// src/lib/utils/kbars.ts — KBars column arrays -> candles, aggregation

import type { Candle, KBars } from '../types/market';
import type { SecurityType } from '../types/contract';
import { CLOSE_GRACE, hasNightSession, sessionWindowFor } from '../intraday-session';

// kbar datetimes are Taiwan local; encode wall-clock as UTC so the chart
// axis shows Taiwan session times regardless of viewer timezone.
export function wallClockToUtc(dt: string): number {
    const y = Number(dt.slice(0, 4));
    const mo = Number(dt.slice(5, 7));
    const d = Number(dt.slice(8, 10));
    const h = Number(dt.slice(11, 13)) || 0;
    const mi = Number(dt.slice(14, 16)) || 0;
    const s = Number(dt.slice(17, 19)) || 0;
    return Date.UTC(y, mo - 1, d, h, mi, s) / 1000;
}

export function kbarsToCandles(k: KBars): Candle[] {
    const out: Candle[] = [];
    for (let i = 0; i < k.datetime.length; i++) {
        const dt = k.datetime[i];
        if (!dt) continue;
        out.push({
            time: wallClockToUtc(dt),
            open: k.Open[i] ?? 0,
            high: k.High[i] ?? 0,
            low: k.Low[i] ?? 0,
            close: k.Close[i] ?? 0,
            volume: k.Volume[i] ?? 0,
        });
    }
    out.sort((a, b) => a.time - b.time);
    return out;
}

const HOUR = 3600;
const DAY = 86400;
const NIGHT_OPEN = 15 * HOUR;
const NIGHT_CLOSE = 5 * HOUR;

// 有夜盤的期／選，15:00 起的夜盤歸屬下一個交易日（期交所規則）；週末順延到
// 週一。國定假日沒有交易日曆，aggregate 會用資料中下一個日盤再校正。
function tradingDay(minuteStart: number, sessionType?: SecurityType): number {
    const day = Math.floor(minuteStart / DAY) * DAY;
    if (!sessionType || !hasNightSession(sessionType)) return day;
    let next = minuteStart - day >= NIGHT_OPEN ? day + DAY : day;
    const weekday = new Date(next * 1000).getUTCDay();
    if (weekday === 6) next += 2 * DAY;
    else if (weekday === 0) next += DAY;
    return next;
}

// Week labels are Mondays; month labels are the first day, including short months.
function periodBucket(day: number, minutes: number): number {
    if (minutes === 43200) {
        const date = new Date(day * 1000);
        return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) / 1000;
    }
    if (minutes === 10080) {
        const weekday = new Date(day * 1000).getUTCDay();
        return day - ((weekday + 6) % 7) * DAY;
    }
    return day;
}

// Buckets use Taiwan wall-clock encoded as UTC, like the source bars.
// 10080 / 43200 are timeframe identifiers, not fixed-length week/month arithmetic.
// 帶 sessionType 時：分 K 從每盤開盤起算（期貨 08:45／15:00、股票 09:00），
// 尾棒截在收盤；日／週／月 K 依交易日歸屬（夜盤算下一個交易日）。
// 沒帶 sessionType（長日盤期選等）維持整點分桶與日曆日。
export function candleBucket(time: number, minutes: number, source: 'history' | 'tick' = 'history', sessionType?: SecurityType): number {
    // A history label at 00:00 closes the previous day's 23:59 minute.
    const minuteStart = source === 'history' ? time - 60 : time;
    if (minutes >= 1440) return periodBucket(tradingDay(minuteStart, sessionType), minutes);
    const seconds = minutes * 60;
    if (sessionType && minutes > 1) {
        // 用一分 K 的收盤標籤選時段，收盤後的定盤也歸入最後一棒；
        // 開盤前的試撮併入第一棒。
        const label = source === 'tick' ? Math.floor(time / 60) * 60 + 60 : time;
        const { start, end } = sessionWindowFor(sessionType, label - CLOSE_GRACE);
        const index = Math.max(1, Math.ceil((label - start) / seconds));
        return Math.min(start + index * seconds, end);
    }
    return source === 'tick'
        ? Math.floor(time / seconds) * seconds + seconds
        : Math.ceil(time / seconds) * seconds;
}

// Aggregate 1-minute (or coarser source) candles into N-minute, daily, weekly
// or monthly bars. 1 分 K 是 close-label-right（label 08:46 = 08:45:00–08:45:59
// 成交），N 分 K 沿用同一慣例：label 是桶的收盤分鐘。
// sourceMinutes：來源 K 棒週期。帶 sessionType 時以來源棒的第一分鐘判斷時段，
// 13:45 的收盤成交落在 15 分來源的 14:00 棒裡也仍歸日盤。
export function aggregate(candles: Candle[], minutes: number, sessionType?: SecurityType, sourceMinutes = 1): Candle[] {
    if (minutes <= 1) return candles;
    const shift = sessionType ? (sourceMinutes - 1) * 60 : 0;
    let keys: number[] | undefined;
    if (minutes >= 1440 && sessionType && hasNightSession(sessionType)) {
        // 夜盤歸屬「下一個有日盤的交易日」：由後往前掃，連假前的夜盤
        // 跟著資料裡實際的下一個日盤走，不落在休市日。
        // 即時 tick 只順延週末：連假前夜盤的 live 尾棒要到下次歷史重建才併入。
        keys = new Array<number>(candles.length);
        let nextSessionDay: number | undefined;
        for (let i = candles.length - 1; i >= 0; i--) {
            const minuteStart = candles[i]!.time - shift - 60;
            const day = Math.floor(minuteStart / DAY) * DAY;
            const tod = minuteStart - day;
            let trading = tradingDay(minuteStart, sessionType);
            if (tod >= NIGHT_CLOSE && tod < NIGHT_OPEN) nextSessionDay = day;
            else if (nextSessionDay !== undefined && nextSessionDay > trading && nextSessionDay - trading <= 7 * DAY) {
                trading = nextSessionDay;
            }
            keys[i] = periodBucket(trading, minutes);
        }
    }
    const out: Candle[] = [];
    let cur: Candle | null = null;
    for (let i = 0; i < candles.length; i++) {
        const c = candles[i]!;
        const bucket = keys ? keys[i]! : candleBucket(c.time - shift, minutes, 'history', sessionType);
        if (!cur || cur.time !== bucket) {
            if (cur) out.push(cur);
            cur = { ...c, time: bucket };
        } else {
            cur.high = Math.max(cur.high, c.high);
            cur.low = Math.min(cur.low, c.low);
            cur.close = c.close;
            cur.volume += c.volume;
        }
    }
    if (cur) out.push(cur);
    return out;
}

// 台灣（交易所）時間 UTC+8、無日光節約 — 與本機時區無關，海外或
// 系統時區不是台北的使用者也要拿到同一套時段/日期
const TW_OFFSET_SEC = 8 * 3600;

// 現在時刻的台灣牆鐘時間，用 wallClockToUtc 同款編碼
export function nowWallClockUtc(): number {
    return Math.floor(Date.now() / 1000) + TW_OFFSET_SEC;
}

// Include the complete first calendar bar when history starts midweek/month.
// Align every page, including the history floor, so pagination never invents
// a partial oldest week's/month's OHLC or volume.
export function calendarHistoryDays(daysAgo: number, minutes: number): number {
    const today = Math.floor(nowWallClockUtc() / 86400) * 86400;
    return Math.round((today - candleBucket(today - daysAgo * 86400, minutes, 'tick')) / 86400);
}

// 台灣日期 N 天前（負數 = 之後）的 YYYY-MM-DD
export function dateStrOffset(daysAgo: number): string {
    const d = new Date(
        Date.now() + TW_OFFSET_SEC * 1000 - daysAgo * 86400_000,
    );
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}
