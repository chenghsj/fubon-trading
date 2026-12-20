// K 線圖（candle-chart）與其拆出去的子元件／hook 共用的常數與純函式。
import { CHART_INTERVALS, type ChartInterval } from './workspace';
import type { ChartOrderMarket, ChartOrderSettings } from './chart-order-settings';
import type { HighLowStyle } from './chart-highlow';
import type { VolProfileStyle } from './chart-vol-profile';
import type { ChartColors } from './theme-store';
import type { ContractBase } from './types/contract';

export const TIMEFRAMES: Record<ChartInterval, { minutes: number; days: number }> = {
    '1m': { minutes: 1, days: 3 },
    '2m': { minutes: 2, days: 5 },
    '3m': { minutes: 3, days: 7 },
    '5m': { minutes: 5, days: 10 },
    '10m': { minutes: 10, days: 15 },
    '15m': { minutes: 15, days: 20 },
    '20m': { minutes: 20, days: 25 },
    '30m': { minutes: 30, days: 30 },
    '45m': { minutes: 45, days: 45 },
    '60m': { minutes: 60, days: 60 },
    '90m': { minutes: 90, days: 90 },
    '120m': { minutes: 120, days: 120 },
    '4h': { minutes: 240, days: 180 },
    '1D': { minutes: 1440, days: 240 },
    '1W': { minutes: 10080, days: 240 },
    '1M': { minutes: 43200, days: 240 },
};
export const INDICATOR_TIMEFRAMES = CHART_INTERVALS.map(label => ({ label, minutes: TIMEFRAMES[label].minutes }));

// 圖表一次只在一種模式：交易模式（頂端工具列武裝）或畫圖／瀏覽模式
// （左側工具列）。'observe' 不是頂端的按鈕，而是「沒有武裝交易工具」的
// 中性狀態 — 中性時圖表就歸左側工具列管。
export type TradeMode = 'observe' | 'buy' | 'sell' | 'stop' | 'take' | 'alert';

export const TRADE_MODES: { key: TradeMode; label: string }[] = [
    { key: 'buy', label: '點價買' },
    { key: 'sell', label: '點價賣' },
    { key: 'stop', label: '停損' },
    { key: 'take', label: '停利' },
    { key: 'alert', label: '警示' },
];

// keep paging until this floor — one page per fetch, spans widen with tf
export const MAX_HISTORY_DAYS = 1095; // ~3 years

export const DRAW_HINT: Record<string, string> = {
    horizontal: '點擊價位放置水平線',
    vertical: '點擊時間放置垂直線',
    trend: '點兩下決定起點與終點（按住 Shift 水平）',
    ray: '點兩下決定起點與方向（按住 Shift 水平）',
    extended: '點兩下決定斜率（按住 Shift 水平）',
    channel: '點兩下畫基準線（按住 Shift 水平），第三下決定通道寬度',
    box: '點兩下決定方框的兩個對角',
    fib: '點兩下：起點（1）到終點（0）',
    text: '點一下放置文字，輸入後按 Enter',
    measure: '點兩下量測價差、K 棒數與時間',
};

export function drawingPnlPerPoint(
    contract: ContractBase,
    market: ChartOrderMarket | null | undefined,
    s: ChartOrderSettings,
): number | null {
    if (market === 'F') {
        const mult = (contract as { multiplier?: number }).multiplier;
        return mult && mult > 0 ? mult * s.qty : null;
    }
    if (market === 'S') return s.qty * (s.lot === 'IntradayOdd' ? 1 : 1000);
    return null;
}

// 三關價線：固定琥珀色，避開紅綠漲跌色，深淺主題都看得清楚
export const PIVOT_COLOR = '#f59e0b';

// 分價量：上漲 K 棒量用漲色、下跌用跌色，半透明壓在 K 棒底下；POC 線用文字色
export function volProfileColors(c: ChartColors): Pick<VolProfileStyle, 'upColor' | 'downColor' | 'pocColor' | 'opacity'> {
    return { upColor: c.up, downColor: c.down, pocColor: c.text, opacity: 0.28 };
}

// 最高標記用漲色、最低用跌色（跟著紅漲綠跌／綠漲紅跌設定）；字樣與底色
// 用圖表標籤的配色，壓在 K 棒上也看得清楚
export function highLowColors(c: ChartColors): Pick<HighLowStyle, 'highColor' | 'lowColor' | 'labelBg' | 'border' | 'mutedText'> {
    return { highColor: c.up, lowColor: c.down, labelBg: c.labelBg, border: c.border, mutedText: c.text };
}
