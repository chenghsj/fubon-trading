// K 線圖上的富邦券商端條件單：同商品、同帳戶的多張圖共用一次查詢。調整觸發價見 broker-exit-adjust。
// 只在切換商品、送出／取消後、委託或成交回報後、行情連線恢復、切回視窗時查，不定時輪詢。
// 查不到就是「未知」：不留舊的線，也不顯示成沒有。
import { exitEndText } from './broker-exit-validity';
import { onConditionChange } from './condition-change';
import { createFubonReconciler, createQueryRetry } from './fubon-reconcile';
import { fetchConditionLines } from './shioaji';
import { knownServerInfo } from './server-info-store';
import { getStreamStatus, onStreamEvent, subscribeStatusStore } from './stream';
import type { Account } from './types/portfolio';
import { fmtPrice } from './utils/format';

export type ConditionSession = 'regular' | 'afterhours';
export interface BrokerExitLine {
    id: string;
    guid: string;
    /** 停損／停利由平倉方向與比較方向判斷；other = 非平倉或無法判斷 */
    kind: 'stop' | 'take' | 'trail' | 'other';
    /** 觸發用的價格：成交價、買進價、賣出價 */
    basis: string;
    comparison: '<=' | '>=' | '<' | '>';
    price: number;
    /** 還要同時符合其他條件 */
    combined: boolean;
    side: 'Buy' | 'Sell' | null;
    quantity: number | null;
    unit: string;
    /** null = 日夜盤查詢都回傳同一張，無法分辨 */
    session: ConditionSession | null;
    state: 'comparing' | 'pending' | 'unknown';
    status: string;
    /** 最後有效日 YYYY-MM-DD；讀不出來或舊版後端沒有 */
    end?: string | null;
    /** App 能照原樣再建立一張（單一成交價 ≥／≤、觸發後市價、沒有附掛、比對中）：可以拖曳調整觸發價。舊版後端沒有 */
    adjustable?: boolean;
}
export interface ConditionLinesResult {
    conditions: BrokerExitLine[];
    /** 可能仍有效，但讀不出商品或觸發價的張數 */
    unreadable: number;
    failed: { session: ConditionSession; message: string }[];
    fetched_at: string;
}
export interface BrokerExitView {
    loading: boolean;
    /** null = 還沒有結果，或整個查詢失敗（看 error） */
    result: ConditionLinesResult | null;
    error: string | null;
    at: number | null;
    /** 沒有送出查詢的原因（例如沒有帳號）；不是查詢失敗 */
    skipped?: string;
}
export interface ExitLinesTarget {
    /** 服務與模式：不同就是不同的查詢 */
    environment: string;
    account: Pick<Account, 'account_type' | 'broker_id' | 'account_id'>;
    code: string;
}

const EMPTY: BrokerExitView = { loading: true, result: null, error: null, at: null };
const REPORT_DELAY_MS = 1000;
/** 條件單送出、或觸發後的狀態，富邦可能晚一點才更新 */
const FOLLOW_UP_MS = 6000;
const RETRY_MS = [5000, 15_000, 30_000, 60_000];
const FOCUS_STALE_MS = 60_000;
/** 富邦 SDK 可能卡住很久：逾時就改標未知，不讓舊線看起來仍是現況 */
const READ_TIMEOUT_MS = 20_000;

interface Entry { target: ExitLinesTarget; view: BrokerExitView; listeners: Set<() => void>; running: boolean; dirty: boolean }
const entries = new Map<string, Entry>();
/** 最近一次送出或取消條件單的時間（含其他視窗） */
let changedAt = 0;
onConditionChange(() => { changedAt = Date.now(); });

export const exitLinesEnvironment = (info: { instance_id?: string; mode?: string } | null | undefined) =>
    JSON.stringify([info?.instance_id, info?.mode]);

export const exitLinesKey = (t: ExitLinesTarget) =>
    JSON.stringify([t.environment, t.account.account_type, t.account.broker_id, t.account.account_id, t.code]);

const incomplete = (view: BrokerExitView) => view.error !== null || (view.result?.failed.length ?? 0) > 0;

function update(key: string, entry: Entry, view: BrokerExitView) {
    if (entries.get(key) !== entry) return;
    entry.view = view;
    entry.listeners.forEach(l => l());
    retry?.check();
}

export async function withDeadline<T>(read: Promise<T>, ms = READ_TIMEOUT_MS): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('富邦太久沒有回覆')), ms); });
    try { return await Promise.race([read, late]); } finally { clearTimeout(timer); }
}

async function load(key: string, entry: Entry) {
    if (entry.running) { entry.dirty = true; return; }
    entry.running = true;
    do {
        entry.dirty = false;
        update(key, entry, { ...entry.view, loading: true });
        try {
            const result = await withDeadline(fetchConditionLines(entry.target.account, entry.target.code));
            if (!Array.isArray(result?.conditions) || !Array.isArray(result.failed)) throw new Error('服務回應格式不符，請更新並重新啟動服務');
            update(key, entry, { loading: false, result, error: null, at: Date.now() });
        } catch (reason) {
            update(key, entry, { loading: false, result: null, error: reason instanceof Error ? reason.message : String(reason), at: Date.now() });
        }
    } while (entry.dirty && entries.get(key) === entry);
    entry.running = false;
}
const loadAll = async () => { for (const [key, entry] of [...entries]) if (entries.get(key) === entry) await load(key, entry); };

let reconcile: ReturnType<typeof createFubonReconciler> | null = null;
let retry: ReturnType<typeof createQueryRetry> | null = null;
let stops: (() => void)[] = [];

function start() {
    const reload = reconcile = createFubonReconciler(loadAll, REPORT_DELAY_MS);
    retry = createQueryRetry(() => {
        const views = [...entries.values()].map(e => e.view);
        return views.some(v => v.loading) ? 'loading' : views.some(incomplete);
    }, () => { for (const [key, entry] of entries) if (incomplete(entry.view)) void load(key, entry); }, RETRY_MS);
    let status = getStreamStatus();
    const onFocus = () => {
        if (document.visibilityState === 'hidden') return;
        if ([...entries.values()].some(e => e.view.at !== null && Date.now() - e.view.at > FOCUS_STALE_MS)) reload.request();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    stops = [
        onConditionChange(() => reload.request([FOLLOW_UP_MS])),
        onStreamEvent('fubon_reconcile_required', () => reload.request([FOLLOW_UP_MS])),
        // 斷線期間的回報收不到
        subscribeStatusStore(() => {
            const next = getStreamStatus();
            if (next === 'live' && status !== 'live') reload.request();
            status = next;
        }),
        () => { window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); },
    ];
}
function stop() {
    stops.forEach(s => s());
    stops = [];
    reconcile?.stop(); retry?.stop();
    reconcile = null; retry = null;
}

export function subscribeExitLines(target: ExitLinesTarget, listener: () => void) {
    const key = exitLinesKey(target);
    if (!entries.size) start();
    let entry = entries.get(key);
    const fresh = !entry;
    if (!entry) entries.set(key, entry = { target, view: EMPTY, listeners: new Set(), running: false, dirty: false });
    const mine = entry;
    mine.listeners.add(listener);
    if (fresh) void load(key, mine);
    return () => {
        mine.listeners.delete(listener);
        if (mine.listeners.size || entries.get(key) !== mine) return;
        entries.delete(key);
        if (!entries.size) stop();
    };
}
export function getExitLines(target: ExitLinesTarget): BrokerExitView {
    return entries.get(exitLinesKey(target))?.view ?? EMPTY;
}
/** 本視窗的圖表一分鐘內完整確認過這個帳戶與商品沒有條件單（查詢中、失敗、判讀不全都不算）。
 *  剛送出條件單時富邦可能晚一點才列出，要等補查之後的結果才算；
 *  手機設定的條件單不會通知這裡，所以太舊的結果也不算。 */
export function knownNoExitLines(account: ExitLinesTarget['account'], code: string): boolean {
    const view = entries.get(exitLinesKey({ environment: exitLinesEnvironment(knownServerInfo()), account, code }))?.view;
    return !!view && !view.loading && view.at !== null && view.at >= changedAt + FOLLOW_UP_MS
        && Date.now() - view.at <= FOCUS_STALE_MS && !incomplete(view) && view.result?.conditions.length === 0 && !view.result.unreadable;
}
export function refreshExitLines(target: ExitLinesTarget) {
    const key = exitLinesKey(target), entry = entries.get(key);
    if (entry) void load(key, entry);
}

// ---- 顯示文字 ----

const KIND = { stop: '停損', take: '停利', trail: '移動鎖利啟動', other: '條件單' } as const;
const SIGN = { '<=': '≤', '>=': '≥', '<': '<', '>': '>' } as const;
export const SESSION_TEXT = { regular: '日盤', afterhours: '夜盤' } as const;

/** 圖線標題；價格由價格軸標籤顯示，觸發價不在跳動點上時由呼叫端補上 */
export function exitLineTitle(line: BrokerExitLine, futures: boolean): string {
    const side = line.side === 'Buy' ? '買' : line.side === 'Sell' ? '賣' : '方向不明';
    return [
        `富邦${KIND[line.kind]}${line.basis === '成交價' ? '' : ` ${line.basis}`} ${SIGN[line.comparison]}`,
        `${side}${line.quantity === null ? '數量不明' : `${line.quantity}${line.unit}`}`,
        futures ? line.session ? SESSION_TEXT[line.session] : '盤別不明' : '',
        line.combined ? '另有條件' : '',
        exitEndText(line.end),
        line.state === 'comparing' ? '' : line.state === 'pending' ? '未生效' : `待確認（${line.status}）`,
    ].filter(Boolean).join(' ');
}
export const exitLineRow = (line: BrokerExitLine, futures: boolean) =>
    exitLineTitle(line, futures).replace(SIGN[line.comparison], `${SIGN[line.comparison]}${fmtPrice(line.price)}`);

const clock = (at: number) => new Date(at).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });

/** 左上角狀態列。unknown = 不能當成沒有條件單，也不能當成仍有保護 */
export function exitLinesSummary(view: BrokerExitView, futures: boolean): { text: string; unknown: boolean } {
    const { result, error, at, skipped } = view;
    if (skipped) return { text: `富邦條件單：未查詢（${skipped}）`, unknown: false };
    if (error !== null) return { text: '富邦條件單：未知（查詢失敗）', unknown: true };
    if (!result) return { text: '富邦條件單：查詢中…', unknown: false };
    const count = new Set(result.conditions.map(c => c.guid || c.id)).size;
    const failed = result.failed.map(f => futures ? SESSION_TEXT[f.session] : '');
    const all = failed.length >= (futures ? 2 : 1);
    if (all) return { text: '富邦條件單：未知（查詢失敗）', unknown: true };
    return {
        text: [
            `富邦條件單：${failed.length || result.unreadable ? `已知 ${count} 張` : count ? `${count} 張` : '無'}`,
            failed.length ? `${failed.join('、')}未知（查詢失敗）` : '',
            result.unreadable ? `${result.unreadable} 張無法判讀` : '',
            at === null ? '' : clock(at),
        ].filter(Boolean).join(' · '),
        unknown: failed.length > 0 || result.unreadable > 0,
    };
}
export function exitLinesDetail(view: BrokerExitView): string {
    const reasons = [view.error, ...view.result?.failed.map(f => `${SESSION_TEXT[f.session]}：${f.message}`) ?? []].filter(Boolean);
    return `${reasons.length ? `${reasons.join('；')}。` : ''}只顯示這張圖的下單帳號、同一月份的條件單；標有 ⠿ 的線可以拖曳調整觸發價，取消或查看原始內容請到「條件單管理」面板。點擊重新查詢`;
}
