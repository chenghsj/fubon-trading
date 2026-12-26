// 「我的條件單」清單：後端已把富邦的文字欄位拆好；這裡只負責查詢與顯示文字。
// 讀不出來的欄位照富邦原文顯示或明說不明，不推測。
import { SESSION_TEXT, withDeadline, type ConditionSession } from './broker-exit-lines';
import { fubonPost } from './fubon-api-detail';
import type { NativeAccount } from './native-panels';
import { maskMoney } from './privacy';
import { fmtPrice } from './utils/format';

export type AccountKind = 'S' | 'F';
/** 富邦的比較條件；不是價格條件（量、時間、漲跌幅…）時只有原文 */
export type ConditionClause = { on: string; basis: string; comparison: '<=' | '>=' | '<' | '>'; price: number } | { text: string };
export interface ConditionDetail {
    guid: string;
    state: 'comparing' | 'pending' | 'unknown' | 'ended';
    status: string;
    side: 'Buy' | 'Sell' | null;
    side_text: string;
    action: string;
    triggers: ConditionClause[];
    content: string;
    price_text: string;
    quantity: number | null;
    unit: string;
    volume_text: string;
    filled: number | null;
    start: string;
    end: string;
    error: string;
}
export interface ConditionRecord extends ConditionDetail {
    /** null = 日夜盤都回傳同一張，無法判斷盤別 */
    session: ConditionSession | null;
    /** 查到這張的盤別，取消時要指定 */
    query_session: ConditionSession;
    trail: boolean;
    type: string;
    symbol: string;
    name: string;
    created: string;
    attached: ConditionDetail[];
    /** 本身或附掛的停損停利仍可能觸發 */
    active: boolean;
}
export interface ConditionFailure { session: ConditionSession; trail: boolean; message: string }
export interface ConditionListResult { records: ConditionRecord[]; failed: ConditionFailure[]; fetched_at: string }

const READ_TIMEOUT_MS = 25_000;

export async function fetchConditionList(account: NativeAccount): Promise<ConditionListResult> {
    const { account_type, broker_id, account_id } = account;
    const result = await withDeadline(fubonPost<ConditionListResult>('/api/v1/native/conditions', { account_type, broker_id, account_id }, READ_TIMEOUT_MS), READ_TIMEOUT_MS);
    if (!Array.isArray(result?.records) || !Array.isArray(result.failed)) throw new Error('服務回應格式不符，請更新並重新啟動服務');
    return result;
}

const SIGN = { '<=': '≤', '>=': '≥', '<': '<', '>': '>' } as const;

export const sideText = (row: ConditionDetail) => row.side === 'Buy' ? '買進' : row.side === 'Sell' ? '賣出' : '方向不明';
/** 新倉／平倉、現股／融資等補充；富邦沒寫就不顯示 */
export const sideDetail = (row: ConditionDetail) =>
    [row.side && row.side_text.length > 1 ? row.side_text : row.side ? '' : row.side_text, row.action].filter(Boolean).join(' · ');

export function clauseText(clause: ConditionClause, name: string, masked: boolean): string {
    if ('text' in clause) return maskMoney(clause.text, masked);
    // 觸發看的商品可能和下單的商品不同
    const on = clause.on && clause.on !== name ? `${clause.on} ` : '';
    return `${on}${clause.basis} ${SIGN[clause.comparison]} ${maskMoney(fmtPrice(clause.price), masked)}`;
}
export const triggerText = (row: ConditionDetail, name: string, masked: boolean) =>
    row.triggers.length ? row.triggers.map(clause => clauseText(clause, name, masked)).join('，且 ') : '富邦未提供觸發條件';

export const quantityText = (row: ConditionDetail, masked: boolean) => row.quantity === null
    ? maskMoney(row.volume_text, masked) || '數量不明'
    : `${maskMoney(String(row.quantity), masked)} ${row.unit}`;

export const statusText = (row: ConditionDetail) => {
    const status = row.status.replace(/\s*\([A-Z]\)$/, '') || '狀態不明';
    return row.state === 'unknown' && row.status ? `${status}（待確認）` : status;
};

const shortDate = (value: string, year: string) => value.startsWith(`${year}/`) ? value.slice(5) : value;
export function periodText(row: ConditionDetail, today: string): string {
    const year = today.slice(0, 4);
    if (!row.start && !row.end) return '期間不明';
    return `${row.start ? shortDate(row.start, year) : '不明'}–${row.end ? shortDate(row.end, year) : '不明'}`;
}

export const marketText = (kind: AccountKind, session: ConditionSession | null) =>
    kind === 'S' ? '股票' : session ? `期貨${SESSION_TEXT[session]}` : '期貨 · 盤別不明';

/** 哪些部分沒查到。查不到不代表沒有條件單。 */
export function failureText(kind: AccountKind, failed: ConditionFailure[]): string {
    const parts = [...new Set(failed.map(f => `${kind === 'F' ? marketText('F', f.session) : '股票'}${f.trail ? '移動鎖利' : '條件單'}`))];
    return `${parts.join('、')}查詢失敗，以下沒有列出這部分，不代表沒有條件單。`;
}
export const failureReason = (failed: ConditionFailure[]) => [...new Set(failed.map(f => f.message))].join('；');

export function conditionSummary(kind: AccountKind, record: ConditionRecord, row: ConditionDetail, masked: boolean): string {
    return [marketText(kind, record.session), record.name || record.symbol || '商品不明', `${sideText(row)}${row.action ? ` ${row.action}` : ''} ${quantityText(row, masked)}`,
        triggerText(row, record.name, masked)].join(' · ');
}

/** 富邦以「成功筆數:1,失敗筆數:0!」回覆取消；API 成功不等於已取消。 */
export function cancelOutcome(rows: Record<string, unknown>[]): { ok: boolean; text: string } {
    const advisory = rows.map(row => String(row.advisory ?? '').trim()).filter(Boolean).join('；');
    const count = /成功筆數\s*[:：]\s*(\d+)\D+失敗筆數\s*[:：]\s*(\d+)/.exec(advisory);
    if (count && Number(count[1]) > 0 && Number(count[2]) === 0) return { ok: true, text: '富邦回覆取消成功，正在重新查詢；以清單上的狀態為準。' };
    if (count) return { ok: false, text: `富邦回覆取消沒有成功（${advisory}），這張條件單可能仍會觸發。` };
    return { ok: false, text: `富邦已回覆，但看不出是否取消成功${advisory ? `（${advisory}）` : ''}；請以重新查詢後的狀態為準。` };
}
