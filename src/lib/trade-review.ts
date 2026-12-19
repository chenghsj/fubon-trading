import {
    parseAiErrorMessage,
    type ChartAiConcreteProviderId,
    type ChartAiEffort,
    type ChartAiProviderId,
} from './chart-ai';
import { getApiBase } from './runtime';
import { fmtPrice, fmtSigned } from './utils/format';

export type TradeSource = 'broker' | 'paper';
export type TradeReviewFocus = 'comprehensive' | 'discipline' | 'entry_exit' | 'risk_cost';
export type TradeReviewGrade = 'A' | 'B' | 'C' | 'D';
export type TradeReviewNoteTag = 'good' | 'warn' | 'mistake';

// 檢討時段：台北時間 HH:MM，含頭尾；from 晚於 to 表示跨午夜
export interface TradeReviewTimeWindow {
    from: string;
    to: string;
}

export type TradeReviewSessionPreset = 'all' | 'day' | 'night' | 'custom';

export const TRADE_REVIEW_SESSION_OPTIONS: { id: TradeReviewSessionPreset; label: string }[] = [
    { id: 'all', label: '全部時段' },
    { id: 'day', label: '日盤 08:45–13:45' },
    { id: 'night', label: '夜盤 15:00–05:00' },
    { id: 'custom', label: '自訂時間' },
];

const SESSION_WINDOWS: Record<'day' | 'night', TradeReviewTimeWindow> = {
    day: { from: '08:45', to: '13:45' },
    night: { from: '15:00', to: '05:00' },
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// 起訖要都是有效時間且不相同；自訂時間不合格時回傳 null（等同全部時段）
export function resolveTradeReviewWindow(
    preset: TradeReviewSessionPreset,
    custom: TradeReviewTimeWindow,
): TradeReviewTimeWindow | null {
    if (preset === 'all') return null;
    if (preset !== 'custom') return SESSION_WINDOWS[preset];
    return HHMM.test(custom.from) && HHMM.test(custom.to) && custom.from !== custom.to ? custom : null;
}

export function tradeReviewWindowLabel(
    value: { time_from?: string | null; time_to?: string | null } | TradeReviewTimeWindow | null | undefined,
): string {
    if (!value) return '';
    const from = 'from' in value ? value.from : value.time_from;
    const to = 'to' in value ? value.to : value.time_to;
    return from && to ? `${from}–${to}` : '';
}

export function sameTradeReviewWindow(
    value: { time_from?: string | null; time_to?: string | null },
    window: TradeReviewTimeWindow | null,
): boolean {
    return (value.time_from ?? null) === (window?.from ?? null) && (value.time_to ?? null) === (window?.to ?? null);
}

export interface NativeAccountSelector {
    account_type: 'S' | 'F';
    broker_id: string;
    account_id: string;
}

export interface TradeReviewAccount extends NativeAccountSelector {
    label: string;
    source: TradeSource;
    environment: string;
}

export interface TradeReviewAccountsResponse {
    mode: 'demo' | 'paper' | 'sandbox' | 'live';
    can_trade_broker: boolean;
    broker_connected: boolean;
    broker_accounts: TradeReviewAccount[];
    paper_accounts: TradeReviewAccount[];
    default_source: TradeSource;
}

export interface DailyTradeOrder {
    id: string;
    account_key: string;
    anonymized_account: string;
    date?: string;
    code: string;
    security_type: string;
    side: string;
    price: number;
    quantity: number;
    filled_quantity: number;
    cancel_quantity: number;
    unit: string;
    status: string;
    price_type: string;
    time_in_force: string;
    octype: string;
    market_type: string;
    session: string;
    time: string;
    message: string;
}

export interface DailyTradeFill {
    id: string;
    account_key: string;
    anonymized_account: string;
    date?: string;
    code: string;
    security_type: string;
    side: string;
    price: number;
    quantity: number;
    unit: string;
    octype: string;
    session: string;
    time: string;
    ts?: number;
    filled_no: string;
    order_no: string;
    fee: number | null;
    tax: number | null;
    // 成交當下的日內位階（0–100）：只用該盤開盤到成交那一刻的價格算，不含之後的高低點
    range_pct?: number;
    // 該盤開盤價、成交價減開盤價
    session_open?: number;
    vs_open?: number;
    after_15m_move?: number;
    after_30m_move?: number;
}

// 成交明細的「位階 / 較開」欄：位階整數百分比，較開盤帶正負號
// 較開盤的小數位跟 fmtPrice 一樣依價位決定：500 以上（指數期、高價股）取整數，以下留兩位
export function fillPositionText(f: Pick<DailyTradeFill, 'range_pct' | 'vs_open' | 'price'>): string {
    if (f.range_pct === undefined) return '—';
    const pct = `${Math.round(f.range_pct)}%`;
    if (f.vs_open === undefined) return pct;
    return `${pct} / ${fmtSigned(f.vs_open, Math.abs(f.price) >= 500 ? 0 : 2)}`;
}

export function fillPositionTitle(f: Pick<DailyTradeFill, 'range_pct' | 'session_open' | 'vs_open'>): string | undefined {
    if (f.range_pct === undefined) return undefined;
    const lines = [
        `成交當下日內位階 ${f.range_pct}%：成交價在該盤開盤到成交那一刻的高低區間中的位置（0% 最低、100% 最高），不含之後才出現的高低點`,
    ];
    if (f.session_open !== undefined && f.vs_open !== undefined) {
        lines.push(`該盤開盤 ${fmtPrice(f.session_open)}，成交價較開盤 ${fmtSigned(f.vs_open, 2)}`);
    }
    return lines.join('\n');
}

export interface DailyRoundTrip {
    account_key: string;
    anonymized_account: string;
    date?: string;
    code: string;
    security_type: string;
    direction: 'long' | 'short';
    quantity: number;
    unit: string;
    entry_time: string;
    exit_time: string;
    entry_at?: string;
    exit_at?: string;
    entry_price: number;
    exit_price: number;
    points: number;
    holding_minutes: number | null;
    estimated_gross_pnl: number | null;
    fee: number | null;
    tax: number | null;
    pnl_basis: 'paper_exact' | 'intraday_fifo_estimate';
}

export interface DailyBrokerPosition {
    account_key: string;
    anonymized_account: string;
    code: string;
    security_type: string;
    direction: string;
    quantity: number;
    unit: string;
    cost_price: number;
    market_price: number | null;
    unrealized_pnl: number | null;
}

export interface DailyEquitySummary {
    account_key: string;
    anonymized_account: string;
    account_type: 'S' | 'F';
    today_equity?: number | null;
    yesterday_equity?: number | null;
    available_margin?: number | null;
    initial_margin?: number | null;
    maintenance_margin?: number | null;
    risk_index?: number | null;
    fut_realized_pnl?: number | null;
    fut_unrealized_pnl?: number | null;
    opt_pnl?: number | null;
    today_trading_fee?: number | null;
    today_trading_tax?: number | null;
    buy_lot?: number | null;
    sell_lot?: number | null;
    balance?: number | null;
}

export interface DailyTradeSymbolStat {
    code: string;
    security_type: string;
    fill_count: number;
    buy_qty: number;
    sell_qty: number;
    unit: string;
    round_trips: number;
    estimated_gross_pnl: number | null;
}

export interface DailyTradeHourStat {
    hour: string;
    fill_count: number;
    buy_count: number;
    sell_count: number;
}

export interface DailyTradeMetrics {
    date: string;
    order_count: number;
    filled_order_count: number;
    cancelled_order_count: number;
    failed_order_count: number;
    cancel_rate: number | null;
    fill_count: number;
    round_trip_count: number;
    unmatched_fills_count: number;
    win_count: number;
    loss_count: number;
    flat_count: number;
    win_rate: number | null;
    avg_holding_minutes: number | null;
    max_consecutive_losses: number;
    profit_factor: number | null;
    largest_win_gross: number | null;
    largest_loss_gross: number | null;
    authoritative_realized_pnl: number | null;
    authoritative_unrealized_pnl: number | null;
    estimated_intraday_gross_pnl: number | null;
    total_fee: number | null;
    total_tax: number | null;
    traded_symbols: string[];
    by_symbol: DailyTradeSymbolStat[];
    by_hour: DailyTradeHourStat[];
}

export interface DailyMarketContext {
    code: string;
    security_type: string;
    bar_count: number;
    day_open: number;
    day_high: number;
    day_low: number;
    day_close: number;
    day_range: number;
    multiplier: number | null;
}

export interface DailyTradeSnapshot {
    date: string;
    // 只列入這段時間的委託與成交；沒選時段時為 null（舊版後端沒有這兩欄）
    time_from?: string | null;
    time_to?: string | null;
    is_today: boolean;
    source: TradeSource;
    mode: string;
    read_only: boolean;
    account_scope: string;
    accounts: {
        account_type: 'S' | 'F';
        broker_id: string;
        account_id: string;
        label: string;
        anonymized_label: string;
    }[];
    metrics: DailyTradeMetrics;
    orders: DailyTradeOrder[];
    fills: DailyTradeFill[];
    round_trips: DailyRoundTrip[];
    close_records: Record<string, unknown>[];
    realized_rows: Record<string, unknown>[];
    positions: DailyBrokerPosition[];
    equities: DailyEquitySummary[];
    market_context: DailyMarketContext[];
    warnings: string[];
    section_status: Record<string, string>;
    fetched_at: string;
}

export interface TradeReviewNote {
    symbol: string;
    time_range: string;
    tag: TradeReviewNoteTag;
    comment: string;
}

export interface TradeReviewStructured {
    grade: TradeReviewGrade | null;
    verdict: string;
    strengths: string[];
    issues: string[];
    trade_notes: TradeReviewNote[];
    action_items: string[];
}

export interface TradeReviewResponse {
    id: string;
    date: string;
    time_from?: string | null;
    time_to?: string | null;
    source: TradeSource;
    mode: string;
    read_only?: boolean;
    account_scope: string;
    focus: TradeReviewFocus;
    user_notes: string;
    provider: ChartAiConcreteProviderId;
    provider_label: string;
    model: string;
    duration_seconds: number;
    generated_at: string;
    usage: Record<string, unknown> | null;
    review: TradeReviewStructured | null;
    analysis: string;
    metrics: DailyTradeMetrics;
    warnings: string[];
    // 有存交易資料、可以追問（舊紀錄或 save=false 時為 false；舊版後端沒有這兩欄）
    can_follow_up?: boolean;
    followups?: TradeReviewFollowUp[];
}

export interface TradeReviewFollowUp {
    id: string;
    question: string;
    answer: string;
    asked_at: string;
    provider: ChartAiConcreteProviderId;
    provider_label: string;
    model: string;
    duration_seconds: number;
}

export const TRADE_REVIEW_MAX_FOLLOW_UPS = 20;

export interface TradeReviewFollowUpPayload {
    question: string;
    provider: ChartAiProviderId;
    model: string;
    effort: ChartAiEffort;
}

export interface DailyTradeSummaryRequestPayload {
    date?: string;
    source: TradeSource;
    account?: NativeAccountSelector | null;
    include_market_context: boolean;
    refresh?: boolean;
    fee_per_lot?: number;
    fee_micro_per_lot?: number;
    fee_stock_per_lot?: number;
    fee_index_per_lot?: Partial<Record<'TXF' | 'MXF' | 'TMF', number>>;
    tax_rate_pct?: number;
    time_from?: string;
    time_to?: string;
}

export interface TradeReviewRequestPayload {
    date?: string;
    source: TradeSource;
    account?: NativeAccountSelector | null;
    include_market_context: boolean;
    focus: TradeReviewFocus;
    user_notes: string;
    provider: ChartAiProviderId;
    model: string;
    effort: ChartAiEffort;
    save: boolean;
    fee_per_lot?: number;
    fee_micro_per_lot?: number;
    fee_stock_per_lot?: number;
    fee_index_per_lot?: Partial<Record<'TXF' | 'MXF' | 'TMF', number>>;
    tax_rate_pct?: number;
    time_from?: string;
    time_to?: string;
}

export const TRADE_REVIEW_FOCUS_OPTIONS: { id: TradeReviewFocus; label: string }[] = [
    { id: 'comprehensive', label: '綜合檢討' },
    { id: 'discipline', label: '紀律與心態' },
    { id: 'entry_exit', label: '進出場時機' },
    { id: 'risk_cost', label: '風控與成本' },
];

export async function fetchTradeReviewAccounts(signal?: AbortSignal): Promise<TradeReviewAccountsResponse> {
    const res = await fetch(`${getApiBase()}/api/v1/trades/accounts`, {
        method: 'GET',
        signal,
    });
    if (!res.ok) throw new Error(await parseAiErrorMessage(res, '無法讀取交易帳戶清單'));
    return res.json() as Promise<TradeReviewAccountsResponse>;
}

export async function fetchDailyTradeSummary(
    payload: DailyTradeSummaryRequestPayload,
    signal?: AbortSignal,
): Promise<DailyTradeSnapshot> {
    const res = await fetch(`${getApiBase()}/api/v1/trades/daily-summary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
    });
    if (!res.ok) throw new Error(await parseAiErrorMessage(res, '讀取交易資料失敗'));
    return res.json() as Promise<DailyTradeSnapshot>;
}

export async function requestTradeReview(
    payload: TradeReviewRequestPayload,
    signal?: AbortSignal,
): Promise<TradeReviewResponse> {
    const res = await fetch(`${getApiBase()}/api/v1/ai/trade-review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
    });
    if (!res.ok) throw new Error(await parseAiErrorMessage(res, 'AI 交易檢討失敗'));
    return res.json() as Promise<TradeReviewResponse>;
}

// 追問一題：回傳加上這輪問答後的整筆檢討紀錄
export async function askTradeReview(
    reviewId: string,
    payload: TradeReviewFollowUpPayload,
    signal?: AbortSignal,
): Promise<TradeReviewResponse> {
    const res = await fetch(`${getApiBase()}/api/v1/ai/trade-reviews/${encodeURIComponent(reviewId)}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
    });
    if (!res.ok) throw new Error(await parseAiErrorMessage(res, 'AI 追問失敗'));
    return res.json() as Promise<TradeReviewResponse>;
}

export async function fetchTradeReviews(
    limit = 20,
    signal?: AbortSignal,
): Promise<TradeReviewResponse[]> {
    const res = await fetch(`${getApiBase()}/api/v1/ai/trade-reviews?limit=${encodeURIComponent(String(limit))}`, {
        method: 'GET',
        signal,
    });
    if (!res.ok) throw new Error(await parseAiErrorMessage(res, '無法讀取歷史檢討紀錄'));
    return res.json() as Promise<TradeReviewResponse[]>;
}

export async function deleteTradeReview(
    reviewId: string,
    signal?: AbortSignal,
): Promise<{ deleted: boolean; id: string }> {
    const res = await fetch(`${getApiBase()}/api/v1/ai/trade-reviews/${encodeURIComponent(reviewId)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        signal,
    });
    if (!res.ok) throw new Error(await parseAiErrorMessage(res, '刪除檢討紀錄失敗'));
    return res.json() as Promise<{ deleted: boolean; id: string }>;
}

export function formatTradeReviewForCopy(result: TradeReviewResponse): string {
    const lines: string[] = [];
    const sourceText = result.source === 'broker' ? '富邦真實交易（唯讀）' : 'Paper 模擬帳簿';
    const windowText = tradeReviewWindowLabel(result);
    lines.push(`# ${result.date}${windowText ? ` ${windowText}` : ''} 交易檢討（${sourceText} · ${result.account_scope}）`);
    const r = result.review;
    if (r) {
        if (r.grade) lines.push(`- 評等：${r.grade}`);
        if (r.verdict) lines.push(`- 總評：${r.verdict}`);
        if (r.strengths.length > 0) {
            lines.push('', '## 做得好的地方');
            for (const item of r.strengths) lines.push(`- ${item}`);
        }
        if (r.issues.length > 0) {
            lines.push('', '## 需要改進的問題');
            for (const item of r.issues) lines.push(`- ${item}`);
        }
        if (r.trade_notes.length > 0) {
            lines.push('', '## 關鍵交易點評');
            for (const note of r.trade_notes) {
                const tagZh = note.tag === 'good' ? '佳' : note.tag === 'mistake' ? '失誤' : '注意';
                const scope = [note.symbol, note.time_range].filter(Boolean).join(' ');
                lines.push(`- [${tagZh}] ${scope ? `${scope}：` : ''}${note.comment}`);
            }
        }
        if (r.action_items.length > 0) {
            lines.push('', '## 下個交易日行動清單');
            for (const item of r.action_items) lines.push(`- ${item}`);
        }
    }
    if (result.analysis.trim()) {
        lines.push('', result.analysis.trim());
    }
    const followups = result.followups ?? [];
    if (followups.length > 0) {
        lines.push('', '## 追問');
        for (const f of followups) lines.push('', `**問：${f.question}**`, '', f.answer.trim());
    }
    return lines.join('\n');
}
