// 拖曳圖上的富邦條件單線調整觸發價（CONTEXT.md「條件單線」）。
// 富邦不能修改條件單：先建立新價位的條件單，確認它在富邦已經開始比對，才取消原本那張。
// 任何一步沒有確認成功就停下來並留著兩張，不讓部位沒有條件單。
// 純邏輯與送出順序；拖曳在 use-order-line-drag，確認視窗在 broker-exit-dialog。
import type { BrokerExitDraft } from '../components/broker-exit-dialog';
import { exitAlreadyCrossed, type ExitComparison } from './broker-exit';
import { withDeadline, type BrokerExitLine, type BrokerExitView } from './broker-exit-lines';
import { cancelOutcome } from './condition-list';
import { submitNativeAction, type NativeAccount, type NativeResult } from './native-panels';
import { fetchConditionLines } from './shioaji';
import { fmtPrice } from './utils/format';

/** 被取代的原條件單 */
export interface ExitReplace {
    guid: string;
    /** 取消時要指定查到這張的盤別 */
    session: 'regular' | 'afterhours';
    price: number;
    /** 原本的最後有效日 YYYY-MM-DD；讀不出來為 null */
    end: string | null;
}

const COMPARISON: Partial<Record<BrokerExitLine['comparison'], ExitComparison>> = {
    '<=': 'LessThanOrEqual', '>=': 'GreaterThanOrEqual',
};
const SIGN = { LessThanOrEqual: '≤', GreaterThanOrEqual: '≥' } as const;

/** 這張條件單的數量，換成下單用的單位（期貨口、股票張）；換不了為 null。 */
export function exitLineLots(line: BrokerExitLine, futures: boolean): number | null {
    const q = line.quantity;
    if (q === null || !Number.isSafeInteger(q) || q < 1) return null;
    if (futures) return line.unit === '口' ? q : null;
    if (line.unit === '張') return q;
    return line.unit === '股' && q % 1000 === 0 ? q / 1000 : null;
}

/** 能不能拖曳調整。adjustable 由後端判斷：App 能照原樣再建立一張的才算
 *  （單一成交價 ≥／≤、觸發後市價、沒有附掛、比對中）。舊版後端沒有這個欄位，一律不能拖。 */
export function exitLineDraggable(line: BrokerExitLine, futures: boolean): boolean {
    return line.adjustable === true && (line.kind === 'stop' || line.kind === 'take') && line.side !== null
        && COMPARISON[line.comparison] !== undefined && line.session !== null && !!line.guid
        // 股票只有賣出現股庫存的出場
        && (futures || line.side === 'Sell') && exitLineLots(line, futures) !== null;
}

/** 放開時就能判斷的問題；null = 可以開確認視窗。 */
export function exitAdjustProblem(line: BrokerExitLine, price: number, last: number | null): string | null {
    const comparison = COMPARISON[line.comparison];
    if (!comparison || !(price > 0)) return '這張條件單不能從圖上調整';
    if (last === null || !(last > 0)) return '尚未收到這個商品的即時成交價，無法判斷新的觸發價會不會立刻觸發';
    if (exitAlreadyCrossed(comparison, price, last)) {
        return `現價 ${fmtPrice(last)} 已達新的觸發價（${SIGN[comparison]} ${fmtPrice(price)}），送出會立刻出場`;
    }
    return null;
}

export interface ExitAdjustContext {
    futures: boolean;
    symbol: string;
    name?: string;
    account?: { broker_id: string; account_id: string };
    deliveryDate?: string;
}

/** 確認視窗的內容：和原條件單相同，只有觸發價換成放開的價位。 */
export function adjustExitDraft(line: BrokerExitLine, price: number, ctx: ExitAdjustContext): BrokerExitDraft | null {
    const lots = exitLineLots(line, ctx.futures), comparison = COMPARISON[line.comparison];
    if (!exitLineDraggable(line, ctx.futures) || lots === null || !comparison) return null;
    return {
        kind: line.kind as 'stop' | 'take', market: ctx.futures ? 'F' : 'S',
        plan: { side: line.side!, comparison }, price, quantity: lots,
        symbol: ctx.symbol, ...(ctx.name ? { name: ctx.name } : {}),
        ...(ctx.account ? { account: ctx.account } : {}),
        session: line.session!,
        ...(ctx.futures ? { deliveryDate: ctx.deliveryDate } : {}),
        replaces: { guid: line.guid, session: line.session!, price: line.price, end: line.end ?? null },
    };
}

/** 原條件單現在還能不能被取代。只有 ok 可以送出：
 *  checking＝正在重查；gone＝重查後已不在清單上（已觸發、取消或到期）；unknown＝查不到清單，不能當成還在。 */
export type ExitReplaceCheck = 'ok' | 'checking' | 'gone' | 'unknown';

export function exitReplaceCheck(
    replaces: ExitReplace | undefined, view: Pick<BrokerExitView, 'loading' | 'result'> | null | undefined,
): ExitReplaceCheck {
    if (!replaces) return 'ok';
    if (view?.loading) return 'checking';
    const result = view?.result;
    if (!result || result.failed.length) return 'unknown';
    return result.conditions.some(line => line.guid === replaces.guid && line.adjustable === true) ? 'ok' : 'gone';
}

type AccountRef = Pick<NativeAccount, 'account_type' | 'broker_id' | 'account_id'>;

export function exitCancelBody(replaces: ExitReplace, account: AccountRef, instanceId: string): Record<string, unknown> {
    return {
        operation: 'condition_cancel', guid: replaces.guid, instance_id: instanceId, request_id: crypto.randomUUID(),
        account: { account_type: account.account_type, broker_id: account.broker_id, account_id: account.account_id },
        // 期貨日夜盤分開管理：沒指定盤別時富邦只會找日盤
        ...(account.account_type === 'F' ? { session: replaces.session } : {}),
    };
}

/** 富邦可能晚一點才列出剛建立的條件單；後端一秒內的重複查詢會共用同一次結果，所以第一次也要等 */
const SEEN_DELAYS_MS = [1200, 2300, 4000];
/** 每次查詢最多等這麼久：服務沒有回應時視窗不能一直卡在「確認中」 */
const SEEN_READ_MS = 8000;

export type ExitSeen = 'comparing' | 'pending' | 'unknown' | 'missing' | 'unread';

/** 新條件單在富邦清單上的狀態。看到「比對中」就回傳，否則回傳最後一次看到的情形。 */
export async function awaitExitComparing(
    account: AccountRef, symbol: string, guid: string, delays: readonly number[] = SEEN_DELAYS_MS, readMs = SEEN_READ_MS,
): Promise<ExitSeen> {
    let seen: ExitSeen = 'unread';
    for (const delay of delays) {
        await new Promise(resolve => setTimeout(resolve, delay));
        try {
            const result = await withDeadline(fetchConditionLines(account, symbol), readMs);
            const line = result.conditions.find(row => row.guid === guid);
            // 有一個盤別沒查到時，沒看見不代表不存在
            seen = line ? line.state : result.failed.length ? 'unread' : 'missing';
            if (seen === 'comparing') return seen;
        } catch { seen = 'unread'; }
    }
    return seen;
}

const NOT_SEEN: Record<Exclude<ExitSeen, 'comparing'>, string> = {
    pending: '富邦顯示它尚未生效',
    unknown: '富邦顯示的狀態無法判讀',
    missing: '富邦的清單上還看不到它',
    unread: '查不到富邦的條件單清單',
};

export interface ExitReplaceOutcome {
    /** 原條件單已取消，只剩新的 */
    ok: boolean;
    text: string;
}

/**
 * 新條件單送出成功之後：確認它已在比對，再取消原本那張。
 * 不會拋出例外：每一種沒有完成的情形都回傳要給使用者看的說明。
 */
export async function finishExitReplace(a: {
    created: Pick<NativeResult, 'rows'>;
    replaces: ExitReplace;
    account: AccountRef;
    symbol: string;
    instanceId: string;
    mode: string;
    /** 原條件單的說明，例如「≥ 22,400」 */
    oldText: string;
    onStage?: (stage: 'verify' | 'cancel') => void;
    delays?: readonly number[];
}): Promise<ExitReplaceOutcome> {
    const both = `原條件單（${a.oldText}）沒有取消，現在可能有兩張。請到「條件單管理」面板核對後，取消不要的那一張。`;
    const guid = String(a.created.rows?.[0]?.guid ?? '').trim();
    if (!guid) return { ok: false, text: `新條件單已送出，但富邦沒有回傳單號，無法確認它是否生效。${both}` };
    a.onStage?.('verify');
    const seen = await awaitExitComparing(a.account, a.symbol, guid, a.delays);
    if (seen !== 'comparing') return { ok: false, text: `新條件單已送出，但還不能確認它已開始比對（${NOT_SEEN[seen]}）。${both}` };
    a.onStage?.('cancel');
    try {
        const outcome = cancelOutcome((await submitNativeAction(exitCancelBody(a.replaces, a.account, a.instanceId), a.mode)).rows ?? []);
        if (outcome.ok) return { ok: true, text: '新條件單已開始比對，原條件單已取消。' };
        return { ok: false, text: `新條件單已開始比對，但原條件單（${a.oldText}）沒有確認取消：${outcome.text}請到「條件單管理」面板核對，取消舊的那一張。` };
    } catch (reason) {
        return { ok: false, text: `新條件單已開始比對，但取消原條件單（${a.oldText}）沒有確認成功：${reason instanceof Error ? reason.message : String(reason)}。現在可能有兩張，請到「條件單管理」面板核對，取消舊的那一張。` };
    }
}
