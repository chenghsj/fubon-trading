// 券商停損停利的有效期限：快選、記住上次的選擇，期貨不超過合約結算日。
// 富邦沒有說明夜盤條件單在「今天」到期時，午夜後是否仍有效，所以夜盤最短到下一個交易日。
// 不含國定假日。
import { useSyncExternalStore } from 'react';
import type { ChartOrderMarket } from './chart-order-settings';
import { dayEnd, inSession, taipeiInstant, taipeiParts, tradingDayKey } from './conditional/session';
import { dateStrOffset } from './utils/kbars';

export type ExitValidity = 'short' | 'week' | 'month' | 'max';
export const EXIT_VALIDITIES: readonly ExitValidity[] = ['short', 'week', 'month', 'max'];
export const EXIT_VALIDITY_TEXT: Record<ExitValidity, string> = { short: '最短', week: '7 天', month: '30 天', max: '最長' };
/** 後端與富邦的上限（含首日 90 天） */
export const EXIT_MAX_DAYS = 89;
const DAYS = { week: 7, month: 30, max: EXIT_MAX_DAYS } as const;

const KEY = 'sj-fubon-exit-validity';
const listeners = new Set<() => void>();
let memory: ExitValidity | null = null;
const valid = (v: unknown): v is ExitValidity => (EXIT_VALIDITIES as readonly unknown[]).includes(v);
function read(): ExitValidity {
    try { const v = localStorage.getItem(KEY); return valid(v) ? v : 'week'; } catch { return 'week'; }
}
export function getExitValidity(): ExitValidity {
    return memory ??= read();
}
export function setExitValidity(v: ExitValidity) {
    memory = v;
    try { localStorage.setItem(KEY, v); } catch { /* 存不了時本視窗照樣生效 */ }
    listeners.forEach(l => l());
}
function subscribe(listener: () => void) {
    listeners.add(listener);
    const onStorage = (e: StorageEvent) => { if (e.key === KEY || e.key === null) { memory = read(); listener(); } };
    window.addEventListener('storage', onStorage);
    return () => { listeners.delete(listener); window.removeEventListener('storage', onStorage); };
}
export function useExitValidity(): ExitValidity {
    return useSyncExternalStore(subscribe, getExitValidity);
}

export interface ExitTerm {
    market: ChartOrderMarket;
    session: 'regular' | 'afterhours' | '';
    /** 期貨合約結算日 YYYY-MM-DD；不明時不限制 */
    deliveryDate?: string;
}

const isDate = (v: string | undefined): v is string => /^\d{4}-\d{2}-\d{2}$/.test(v ?? '');
const pad = (n: number) => String(n).padStart(2, '0');

/** 最晚可以選的日期：90 天上限與結算日取較早的一個。 */
export function lastExitDate(t: ExitTerm): string {
    const max = dateStrOffset(-EXIT_MAX_DAYS);
    return t.market === 'F' && isDate(t.deliveryDate) && t.deliveryDate < max ? t.deliveryDate : max;
}

/** 目前（或下一段）夜盤所屬的交易日，不會早於那段夜盤收盤的日期。 */
function nightTradingDay(now: number): string {
    const p = taipeiParts(now);
    if (p.h < 5 && inSession(now, 'futures')) return tradingDayKey(now);
    const toWeekday = p.dow === 6 ? 2 : p.dow === 0 ? 1 : 0;
    return tradingDayKey(taipeiInstant(p.y, p.mo, p.d + toWeekday, 15, 0));
}

/** 至少涵蓋目前或下一段所選盤別的日期；比這更早的條件單不會有作用。 */
function firstExitDate(t: ExitTerm): string {
    const now = Date.now();
    // 盤別未定時照夜盤算，不會太短
    if (t.market === 'F' && t.session !== 'regular') return nightTradingDay(now);
    const p = taipeiParts(dayEnd(now, t.market === 'F' ? 'futures' : 'stock'));
    return `${p.y}-${pad(p.mo)}-${pad(p.d)}`;
}

export function exitEndDate(validity: ExitValidity, t: ExitTerm): string {
    const end = validity === 'short' ? firstExitDate(t) : dateStrOffset(-DAYS[validity]);
    const last = lastExitDate(t);
    return end < last ? end : last;
}

/** 送出前檢查；null = 可以。日期字串同為 YYYY-MM-DD，可直接比較。 */
export function exitDateProblem(end: string, t: ExitTerm): string | null {
    const today = dateStrOffset(0);
    if (t.market === 'F' && isDate(t.deliveryDate) && t.deliveryDate < today) return `合約已過結算日 ${fmtExitDate(t.deliveryDate)}`;
    if (!isDate(end) || end < today) return '有效日期不可早於今天';
    const first = firstExitDate(t);
    if (first > lastExitDate(t)) return `合約在 ${fmtExitDate(t.deliveryDate!)} 結算，之後沒有這個盤別可用`;
    if (end < first) return `${t.market === 'F' && t.session !== 'regular' ? '夜盤' : '今天已收盤，'}有效日期最早要到 ${fmtExitDate(first)}`;
    if (end > dateStrOffset(-EXIT_MAX_DAYS)) return '有效期間不可超過 90 天';
    if (end > lastExitDate(t)) return `有效日期不可晚於合約結算日 ${fmtExitDate(t.deliveryDate!)}`;
    return null;
}

/** 1/2；跨年仍只寫月日（最長 90 天，不會混淆） */
export const fmtExitDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
export const exitWeekday = (date: string) => '日一二三四五六'[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? '';

/** 圖上條件單的期限標示 */
export function exitEndText(end: string | null | undefined): string {
    if (!end || !isDate(end)) return '';
    const today = dateStrOffset(0);
    // 一律帶日期：圖表開過午夜而沒有重查時，字樣仍然正確
    return `至${fmtExitDate(end)}${end > today ? '' : end === today ? '（最後一天）' : '（已過期）'}`;
}
