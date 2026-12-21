// AI 圖表分析用的日盤資料：近 20 多個交易日各自的日盤開高低收，加上今天到目前為止的日盤。
// 後端用它算平均日盤振幅（ADR）、今天區間還會不會再擴大，以及開盤跳空回補的比例。
import type { ChartAiCandlePayload } from './chart-ai';
import { fetchChartHistory } from './chart-history';
import { isDaySessionLabel } from './intraday-session';
import type { ContractBase } from './types/contract';
import type { Candle } from './types/market';
import { dateStrOffset, kbarsToCandles } from './utils/kbars';

const DAY = 86400;
/** 20 earlier sessions for the ADR, plus today. */
export const DAY_SESSION_COUNT = 21;
// 45 calendar days hold more than 21 trading days, Lunar New Year included.
const HISTORY_CALENDAR_DAYS = 45;
const HISTORY_MINUTES = 60;
/** How long an analysis waits for the history before it goes without these sessions. */
export const DAY_SESSION_WAIT_MS = 4000;

/**
 * Day-session open, high, low and close per trading date, oldest first, labelled by the date at
 * midnight (Taipei wall clock encoded as UTC). Bars are labelled by their close time and sorted.
 */
export function daySessionBars(
    bars: readonly Candle[],
    kind: 'FUT' | 'STK',
    barMinutes: number,
): ChartAiCandlePayload[] {
    const out: ChartAiCandlePayload[] = [];
    for (const bar of bars) {
        // A closing print at 13:45 may sit in a bucket that ends after the close.
        if (!isDaySessionLabel(kind, bar.time) && !isDaySessionLabel(kind, bar.time - (barMinutes - 1) * 60)) continue;
        const day = Math.floor(bar.time / DAY) * DAY;
        const volume = Number.isFinite(bar.volume) ? bar.volume : 0;
        const last = out[out.length - 1];
        if (last?.time === day) {
            last.high = Math.max(last.high, bar.high);
            last.low = Math.min(last.low, bar.low);
            last.close = bar.close;
            last.volume += volume;
        } else if (!last || day > last.time) {
            out.push({ time: day, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume });
        }
    }
    return out;
}

/**
 * Earlier day sessions from hourly history, and the latest one from the chart's own bars, which
 * keep updating while the cached history does not. Resolves to [] when the history fails or takes
 * longer than `waitMs`; the request keeps running, so the next analysis can use it.
 */
export async function loadDaySessions({
    contract,
    kind,
    sessionAligned,
    bars,
    barMinutes,
    waitMs = DAY_SESSION_WAIT_MS,
}: {
    contract: ContractBase;
    kind: 'FUT' | 'STK';
    sessionAligned: boolean;
    bars: readonly Candle[];
    barMinutes: number;
    waitMs?: number;
}): Promise<ChartAiCandlePayload[]> {
    const latest = daySessionBars(bars, kind, barMinutes).at(-1);
    if (!latest) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const history = fetchChartHistory(contract, dateStrOffset(HISTORY_CALENDAR_DAYS), dateStrOffset(0), {
            timeframe: HISTORY_MINUTES,
            sessionAligned,
            nearMonthHistory: sessionAligned,
            // A failure must not stay cached for the next analysis.
            preload: true,
            timeoutMs: 30_000,
        });
        const k = await Promise.race([
            history,
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), waitMs);
            }),
        ]);
        if (!k) return [];
        const earlier = daySessionBars(kbarsToCandles(k), kind, k.timeframe ?? 1)
            .filter((session) => session.time < latest.time);
        return [...earlier, latest].slice(-DAY_SESSION_COUNT);
    } catch {
        return [];
    } finally {
        clearTimeout(timer);
    }
}
