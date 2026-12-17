// src/lib/position-rows.ts — 持倉 dock 的列：把同一個部位的多筆資料併成一列。
//
// 一個「腿」(leg) = 一個帳戶 × 商品 × 方向 × 交易條件的整體部位。券商或本機
// 投影可能把同一部位拆成多筆（不同 id），平倉鎖又以「帳戶＋商品」為單位，
// 所以同帳戶的多筆一定先併成一條腿，才能一次以全部口數送出平倉。
//
// 一列 (row) = 畫面上的一行：
// - 合併檢視：同商品 × 方向 × 交易條件跨帳戶併成一列，平倉時逐帳戶送出；
// - 分帳戶檢視：一條腿一列。
// 沒有帳戶歸屬的資料不併（平倉時會被拒絕，不能讓它混進別筆的口數）。

import type { AccountedPosition, Account } from './types/portfolio';

export type PositionLeg = AccountedPosition;

export interface PositionRow {
    key: string;
    code: string;
    direction: 'Buy' | 'Sell';
    stock: boolean;
    cond?: string;
    quantity: number;
    /** 依數量加權的平均成本 */
    price: number;
    last_price: number;
    pnl: number;
    /** 股票才有 */
    yd_quantity?: number;
    markedAt?: number;
    /** 平倉時逐一送出；每條腿是一個帳戶的整體部位 */
    legs: PositionLeg[];
}

function accountKey(a: Account | undefined): string {
    return a ? `${a.account_type}:${a.broker_id}-${a.account_id}` : '';
}

function isStock(p: AccountedPosition): boolean {
    return 'yd_quantity' in p;
}

function condOf(p: AccountedPosition): string {
    return ('cond' in p && p.cond) || '';
}

function weightedPrice(rows: readonly { price: number; quantity: number }[]): number {
    const qty = rows.reduce((s, p) => s + p.quantity, 0);
    if (qty <= 0) return rows[0]?.price ?? 0;
    return rows.reduce((s, p) => s + p.price * p.quantity, 0) / qty;
}

function latestMark(rows: readonly AccountedPosition[]): number | undefined {
    const marks = rows.map(p => p.markedAt ?? 0);
    const max = Math.max(0, ...marks);
    return max > 0 ? max : undefined;
}

/** 依 key 分組，保留第一次出現的順序 */
function groupBy<T>(items: readonly T[], keyOf: (t: T) => string): T[][] {
    const map = new Map<string, T[]>();
    for (const item of items) {
        const k = keyOf(item);
        const list = map.get(k);
        if (list) list.push(item);
        else map.set(k, [item]);
    }
    return [...map.values()];
}

/** 同帳戶、同商品、同方向、同交易條件的多筆併成一條腿。 */
export function mergeLegs(positions: readonly AccountedPosition[]): PositionLeg[] {
    return groupBy(positions, p => p.account
        ? `${accountKey(p.account)}|${p.code}|${p.direction}|${condOf(p)}|${isStock(p) ? 'S' : 'F'}`
        : `?|${p.code}|${p.direction}|${p.id}`,
    ).map(group => {
        const first = group[0]!;
        if (group.length === 1) return first;
        const merged: AccountedPosition = {
            ...first,
            quantity: group.reduce((s, p) => s + p.quantity, 0),
            price: weightedPrice(group),
            pnl: group.reduce((s, p) => s + p.pnl, 0),
        };
        const mark = latestMark(group);
        if (mark !== undefined) merged.markedAt = mark;
        else delete merged.markedAt;
        if (isStock(first)) {
            (merged as { yd_quantity: number }).yd_quantity = group.reduce((s, p) => s + ('yd_quantity' in p ? p.yd_quantity : 0), 0);
        } else {
            // 期貨 FIFO 批次與成本不確定旗標屬於單筆投影，合併後不再有意義
            delete (merged as { lots?: unknown }).lots;
            if (group.some(p => 'costUncertain' in p && p.costUncertain)) (merged as { costUncertain?: boolean }).costUncertain = true;
        }
        return merged;
    });
}

function rowOf(key: string, legs: PositionLeg[]): PositionRow {
    const first = legs[0]!;
    const stock = isStock(first);
    const cond = condOf(first);
    const row: PositionRow = {
        key,
        code: first.code,
        direction: first.direction,
        stock,
        quantity: legs.reduce((s, p) => s + p.quantity, 0),
        price: weightedPrice(legs),
        last_price: first.last_price,
        pnl: legs.reduce((s, p) => s + p.pnl, 0),
        legs,
    };
    if (cond) row.cond = cond;
    if (stock) row.yd_quantity = legs.reduce((s, p) => s + ('yd_quantity' in p ? p.yd_quantity : 0), 0);
    const mark = latestMark(legs);
    if (mark !== undefined) row.markedAt = mark;
    return row;
}

function legKey(p: PositionLeg): string {
    return p.account
        ? `${accountKey(p.account)}|${p.code}|${p.direction}|${condOf(p)}`
        : `?|${p.code}|${p.direction}|${p.id}`;
}

/** 合併檢視：腿依商品 × 方向 × 交易條件跨帳戶併成一列。 */
export function mergedRows(positions: readonly AccountedPosition[]): PositionRow[] {
    const legs = mergeLegs(positions);
    return groupBy(legs, p => p.account
        ? `${p.code}|${p.direction}|${condOf(p)}|${isStock(p) ? 'S' : 'F'}`
        : `?|${p.code}|${p.direction}|${p.id}`,
    ).map(group => rowOf(group.length === 1 ? legKey(group[0]!) : `*|${group[0]!.code}|${group[0]!.direction}|${condOf(group[0]!)}`, group));
}

/** 分帳戶檢視：一條腿一列。 */
export function legRows(positions: readonly AccountedPosition[]): PositionRow[] {
    return mergeLegs(positions).map(leg => rowOf(legKey(leg), [leg]));
}

/** 報酬率（%）：依方向，成本為 0 時回 0 */
export function rowReturnPct(r: Pick<PositionRow, 'direction' | 'price' | 'last_price'>): number {
    const sign = r.direction === 'Buy' ? 1 : -1;
    return r.price > 0 ? ((r.last_price - r.price) / r.price) * 100 * sign : 0;
}
