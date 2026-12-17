import { describe, expect, it } from 'vitest';
import { legRows, mergeLegs, mergedRows, rowReturnPct } from './position-rows';
import type { Account, AccountedPosition } from './types/portfolio';

const acc = (id: string, type = 'F'): Account => ({ account_type: type, broker_id: 'BR', account_id: id, signed: true, person_id: '', username: '' });
const fut = (id: number, account: Account | undefined, over: Partial<AccountedPosition> = {}): AccountedPosition =>
    ({ id, code: 'TMFA7', direction: 'Sell', quantity: 1, price: 38_000, last_price: 38_200, pnl: -200, ...(account ? { account } : {}), ...over });

describe('mergeLegs', () => {
    it('同帳戶同商品同方向的多筆併成一條腿，成本依數量加權', () => {
        const a = acc('A');
        const legs = mergeLegs([fut(1, a, { quantity: 1, price: 38_000, pnl: -200 }), fut(2, a, { quantity: 3, price: 38_400, pnl: 600 })]);
        expect(legs).toHaveLength(1);
        expect(legs[0]).toMatchObject({ quantity: 4, price: 38_300, pnl: 400, account: a });
    });

    it('不同方向或不同帳戶不併', () => {
        const legs = mergeLegs([fut(1, acc('A')), fut(2, acc('A'), { direction: 'Buy' }), fut(3, acc('B'))]);
        expect(legs).toHaveLength(3);
    });

    it('沒有帳戶歸屬的不併，平倉時才會被拒絕而不是混進別筆', () => {
        expect(mergeLegs([fut(1, undefined), fut(2, undefined)])).toHaveLength(2);
    });

    it('股票依交易條件分開，昨餘一起加總', () => {
        const s = acc('S', 'S');
        const stock = (id: number, cond: string, q: number) =>
            ({ id, code: '2330', direction: 'Buy' as const, quantity: q, price: 600, last_price: 610, pnl: 10 * q, yd_quantity: q, cond, account: s });
        const legs = mergeLegs([stock(1, 'Cash', 1000), stock(2, 'Cash', 2000), stock(3, 'MarginTrading', 1000)]);
        expect(legs).toHaveLength(2);
        expect(legs[0]).toMatchObject({ quantity: 3000, yd_quantity: 3000, cond: 'Cash' });
    });

    it('合併後丟掉單筆的 FIFO 批次', () => {
        const a = acc('A');
        const [leg] = mergeLegs([fut(1, a, { lots: [{ price: 1, quantity: 1 }] }), fut(2, a)]);
        expect(leg).not.toHaveProperty('lots');
    });
});

describe('mergedRows / legRows', () => {
    it('合併檢視：兩個帳戶各空 1 口 → 一列空 2 口，保留兩條腿', () => {
        const rows = mergedRows([fut(1, acc('A')), fut(2, acc('B'))]);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ code: 'TMFA7', direction: 'Sell', quantity: 2, pnl: -400, stock: false });
        expect(rows[0]!.legs.map(l => l.account?.account_id)).toEqual(['A', 'B']);
    });

    it('分帳戶檢視：每個帳戶一列', () => {
        expect(legRows([fut(1, acc('A')), fut(2, acc('B')), fut(3, acc('A'))]).map(r => r.quantity)).toEqual([2, 1]);
    });

    it('列的 key 在資料更新後不變（勾選不會掉）', () => {
        const before = mergedRows([fut(1, acc('A')), fut(2, acc('B'))]).map(r => r.key);
        const after = mergedRows([fut(9, acc('A'), { pnl: 100 }), fut(8, acc('B'))]).map(r => r.key);
        expect(after).toEqual(before);
    });
});

it('報酬率依方向', () => {
    expect(rowReturnPct({ direction: 'Buy', price: 100, last_price: 110 })).toBeCloseTo(10);
    expect(rowReturnPct({ direction: 'Sell', price: 100, last_price: 110 })).toBeCloseTo(-10);
    expect(rowReturnPct({ direction: 'Buy', price: 0, last_price: 110 })).toBe(0);
});
