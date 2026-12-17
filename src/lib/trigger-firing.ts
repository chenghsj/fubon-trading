// src/lib/trigger-firing.ts — 觸發判斷（CONTEXT.md「觸價單」）：一筆行情進來時，
// 哪些觸價單觸發、轉觸價待確認、恢復盯價（重新穿價）、移動停損，以及 OCO
// 另一邊被取消。只看觸價單與價格：不送單、不寫入儲存、不通知、不讀時鐘
// （寫歷程由呼叫端注入）。
//
// 觸發本身的副作用（出場紀錄、可平口數、通知、送單）由呼叫端注入的 `fire`
// 依序執行：同一筆行情裡，前一張觸發會影響後一張（OCO 移除另一邊、出場
// 保留的口數），所以順序在這裡決定，副作用在呼叫端照順序做。
import { trailStep } from './conditional/trailing';
import type { HistoryEntry, RestoreReason, TriggerOrder } from './trigger-engine';
import { fmtPrice } from './utils/format';

export type Feed = 'trade' | 'odd' | 'bid' | 'ask';

/** 觸價單看哪一個行情來源：零股看零股成交、對手價看買賣價、其餘看成交價。 */
export function feedOf(t: Pick<TriggerOrder, 'orderLot' | 'kind' | 'source' | 'action'>): Feed {
    if (t.kind === 'alert') return 'trade';
    if (t.orderLot === 'IntradayOdd') return 'odd';
    if (t.source === 'opposite') return t.action === 'Sell' ? 'bid' : 'ask';
    return 'trade';
}

// 價格以 1/10000 定點比較（與下單規則、背景執行引擎相同），不受浮點誤差影響
const fx = (v: number) => Math.round(v * 10_000);

/** 價格是否已穿過觸發價（跌破：≤；突破：≥）。 */
export function isPast(t: Pick<TriggerOrder, 'condition' | 'price'>, price: number): boolean {
    return (t.condition === 'below' && fx(price) <= fx(t.price)) || (t.condition === 'above' && fx(price) >= fx(t.price));
}

export const groupKey = (env: string | undefined, group: string) => `${env ?? ''}|${group}`;

type Note = (t: TriggerOrder, text: string, tone?: HistoryEntry['tone']) => TriggerOrder;

/**
 * 移動停損：這個價格讓停損怎麼移。沒有變化回 null；只更新追蹤狀態（停損價
 * 不動）或停損往有利方向移動都回新的觸價單。永遠不往不利方向移。
 * `steps` 是此商品合法價位的跳動；級距表還沒載入時呼叫端給 null（不移）。
 */
export function trailed(
    t: TriggerOrder,
    price: number,
    steps: ((p: number, n: number) => number) | null,
    note: Note,
): TriggerOrder | null {
    if (!steps || !t.trail) return null;
    const long = t.condition === 'below'; // a long position's stop sells below
    const r = trailStep(long, t.price, t.trail, price, steps);
    if (r.stop === t.price && JSON.stringify(r.state) === JSON.stringify(t.trail)) return null;
    const next: TriggerOrder = { ...t, trail: r.state };
    if (r.stop === t.price) return next;
    // never against the position
    if (long ? r.stop < t.price : r.stop > t.price) return next;
    next.price = r.stop;
    return note(next, `移動停損${long ? '上移' : '下移'}至 ${fmtPrice(r.stop)}${!t.trail.active ? '（已啟動）' : ''}`, 'ok');
}

/** 一張觸價單觸發時的 OCO 結果（只看觸價單清單）。 */
export type OcoOnFire =
    /** 同群組已經有一張觸發過：整組移除，這張不送 */
    | { kind: 'groupDone'; triggers: TriggerOrder[] }
    | {
        kind: 'fire';
        /** 移除這張（觸發模式連同另一邊）之後的清單 */
        triggers: TriggerOrder[];
        /** 觸發模式：一起取消的另一邊 */
        siblings: TriggerOrder[];
        /** 觸發模式：這個群組要標成已觸發 */
        markGroup: string | null;
        /** 成交量模式：另一邊留著，等這張的出場成交後扣掉對應口數 */
        fillMode: boolean;
    };

export function ocoOnFire(triggers: readonly TriggerOrder[], t: TriggerOrder, processedGroups: Readonly<Record<string, number>>): OcoOnFire {
    const gk = t.group ? groupKey(t.env, t.group) : null;
    if (gk && processedGroups[gk]) {
        return { kind: 'groupDone', triggers: triggers.filter(x => !(x.group === t.group && x.env === t.env)) };
    }
    const fillMode = !!t.group && t.ocoMode === 'fill';
    const siblings = t.group && !fillMode ? triggers.filter(x => x.group === t.group && x.env === t.env && x.id !== t.id) : [];
    return {
        kind: 'fire',
        triggers: triggers.filter(x => x.id !== t.id && !siblings.includes(x)),
        siblings,
        markGroup: gk && !fillMode ? gk : null,
        fillMode,
    };
}

/** 成交量模式：另一邊鎖住，等出場 `exitId` 結束後扣掉成交口數。 */
export function lockFillSiblings(triggers: readonly TriggerOrder[], t: TriggerOrder, exitId: string, note: Note): TriggerOrder[] {
    return triggers.map(x => x.group === t.group && x.env === t.env
        ? note({ ...x, ocoLock: exitId }, '另一邊已觸發，等它成交後扣掉對應口數', 'warn') : x);
}

export interface TickContext {
    /** 目前的保護環境；null＝只有到價警示能觸發 */
    env: string | null;
    /** 取出（並用掉）這張觸價單恢復後要判斷觸價待確認的原因；沒有回 undefined。
     *  讀到就用掉：觸發時的副作用可能又替別張設定新的原因 */
    takeRestore: (id: string) => RestoreReason | undefined;
    /** 移動停損用的跳動；級距表未載入回 null */
    steps: (t: TriggerOrder, price: number) => ((p: number, n: number) => number) | null;
    note: Note;
}

/**
 * 觸發一張觸價單（呼叫端實作，通常用 ocoOnFire 處理 OCO）：收到這張觸價單
 * 與目前清單（仍含這張），做 OCO、出場紀錄、通知與送單，回傳之後的清單。
 * 同步呼叫、依序執行；回傳的清單也要包含副作用期間其他地方對清單的修改。
 */
export type FirePort = (t: TriggerOrder, triggers: TriggerOrder[]) => TriggerOrder[];

export interface TickResult {
    triggers: TriggerOrder[];
    /** 轉觸價待確認（已穿價、不自動送出）；仍在清單上的才算 */
    held: { t: TriggerOrder; reason: RestoreReason }[];
    /** 重新穿價解除或移動停損改了清單（需要儲存） */
    changed: boolean;
}

/**
 * 一筆行情的觸發判斷。`triggers` 依原順序逐一判斷；判斷用的是行情進來時的
 * 那份清單（與先前行為相同），只有「已被前面的觸發移除」會跳過。
 */
export function decideTick(
    triggers: readonly TriggerOrder[],
    tick: { code: string; feed: Feed; price: number },
    ctx: TickContext,
    fire: FirePort,
): TickResult {
    const { code, feed, price } = tick;
    let list = triggers.slice();
    let changed = false;
    const held: { t: TriggerOrder; reason: RestoreReason }[] = [];
    const doFire = (t: TriggerOrder) => { list = fire(t, list); };
    for (const t of triggers) {
        if (t.code !== code || feedOf(t) !== feed || t.suspended || t.pending || t.paused || t.ocoLock || t.time) continue;
        if (t.kind !== 'alert' && t.env !== ctx.env) continue;
        const past = isPast(t, price);
        if (t.awaitingRecross) {
            // kept after 待確認: seeing the non-trigger side arms it again
            if (!past) {
                list = list.map(x => x.id === t.id ? ctx.note({ ...x, awaitingRecross: undefined }, '價格回到另一側，恢復盯價', 'ok') : x);
                changed = true;
            }
            continue;
        }
        const reason = ctx.takeRestore(t.id);
        if (reason && past && t.kind !== 'alert') {
            held.push({ t, reason });
            continue;
        }
        if (!past) {
            // 移動停損: only after the existing stop was checked; then the new
            // stop is checked against the same price (at most one send)
            const moved = t.trail ? trailed(t, price, ctx.steps(t, price), ctx.note) : null;
            if (!moved) continue;
            list = list.map(x => x.id === t.id ? moved : x);
            changed = true;
            if (!isPast(moved, price)) continue;
            doFire(moved);
            continue;
        }
        // an earlier trigger on this tick may have removed it (OCO)
        if (!list.some(x => x.id === t.id)) continue;
        doFire(t);
    }
    // an OCO sibling fired on this same tick may have removed a held one
    return { triggers: list, held: held.filter(h => list.some(x => x.id === h.t.id)), changed };
}
