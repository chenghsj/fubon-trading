import { describe, expect, it } from 'vitest';
import { newTrail } from './conditional/trailing';
import type { RestoreReason, TriggerOrder } from './trigger-engine';
import { decideTick, feedOf, isPast, ocoOnFire, type TickContext } from './trigger-firing';

const base = (over: Partial<TriggerOrder> & { id: string }): TriggerOrder => ({
    code: '2330', condition: 'below', price: 100, action: 'Sell', quantity: 1, kind: 'stop', env: 'sim', ...over,
});

const note: TickContext['note'] = (t, text) => ({ ...t, history: [...(t.history ?? []), { at: 0, text }] });

function ctx(over: Partial<TickContext> & { restore?: Record<string, RestoreReason> } = {}): TickContext {
    const restore = new Map(Object.entries(over.restore ?? {}));
    return {
        env: 'sim',
        takeRestore: id => { const r = restore.get(id); restore.delete(id); return r; },
        steps: () => (p, n) => Math.round((p + n * 0.5) * 100) / 100,
        note,
        ...over,
    };
}

/** decideTick with a fire port that records the order and does what reserve does with OCO. */
function run(triggers: TriggerOrder[], price: number, c = ctx(), processed: Record<string, number> = {}, feed: 'trade' | 'odd' | 'bid' | 'ask' = 'trade') {
    const fired: string[] = [];
    const r = decideTick(triggers, { code: '2330', feed, price }, c, (t, list) => {
        const oco = ocoOnFire(list, t, processed);
        if (oco.kind === 'fire') {
            fired.push(t.id);
            if (oco.markGroup) processed[oco.markGroup] = 1;
        }
        return oco.triggers;
    });
    return { ...r, fired, ids: r.triggers.map(t => t.id) };
}

describe('isPast：1/10000 定點比較', () => {
    it.each([
        ['below', 100, 100, true], ['below', 100, 100.0001, false], ['below', 100, 99.9999, true],
        ['above', 100, 100, true], ['above', 100, 99.9999, false],
        // 浮點誤差：0.1 + 0.2 的觸發價，現價 0.3 要算到價
        ['above', 0.1 + 0.2, 0.3, true], ['below', 0.3, 0.1 + 0.2, true],
    ] as const)('%s %s，現價 %s → %s', (condition, price, last, expected) => {
        expect(isPast({ condition, price }, last)).toBe(expected);
    });
});

describe('feedOf：觸價單看哪一個行情', () => {
    it.each([
        [{ kind: 'alert' as const, orderLot: 'IntradayOdd' as const }, 'trade'],
        [{ kind: 'stop' as const, orderLot: 'IntradayOdd' as const }, 'odd'],
        [{ kind: 'stop' as const, source: 'opposite' as const, action: 'Sell' as const }, 'bid'],
        [{ kind: 'stop' as const, source: 'opposite' as const, action: 'Buy' as const }, 'ask'],
        [{ kind: 'take' as const }, 'trade'],
    ])('%o → %s', (t, feed) => {
        expect(feedOf({ action: 'Sell', ...t })).toBe(feed);
    });
});

describe('decideTick：穿價與不判斷的觸價單', () => {
    it('穿價就觸發；未穿價不動', () => {
        expect(run([base({ id: 'a' })], 100).fired).toEqual(['a']);
        const r = run([base({ id: 'a' })], 101);
        expect(r.fired).toEqual([]);
        expect(r.changed).toBe(false);
    });

    it('暫停、待確認、停用、成交量模式鎖住、時間條件、別的商品、別的行情來源都不判斷', () => {
        const skipped = [
            base({ id: 'paused', paused: true }),
            base({ id: 'pending', pending: { price: 99, at: 0, reason: 'restart' } }),
            base({ id: 'suspended', suspended: '帳號已登出' }),
            base({ id: 'locked', ocoLock: 'ex-1' }),
            base({ id: 'time', time: { kind: 'send', at: 0 } } as Partial<TriggerOrder> & { id: string }),
            base({ id: 'other', code: '2317' }),
            base({ id: 'odd', orderLot: 'IntradayOdd' }),
        ];
        expect(run(skipped, 50).fired).toEqual([]);
    });

    it('非警示的觸價單只在建立時的環境觸發；環境未知時只有警示能觸發', () => {
        const list = [base({ id: 'real', env: 'real' }), base({ id: 'alert', kind: 'alert', env: undefined })];
        expect(run(list, 99).fired).toEqual(['alert']);
        expect(run(list, 99, ctx({ env: null })).fired).toEqual(['alert']);
        expect(run(list, 99, ctx({ env: 'real' })).fired).toEqual(['real', 'alert']);
    });
});

describe('decideTick：觸價待確認與重新穿價', () => {
    it('恢復後第一筆行情就已穿價：轉待確認、不觸發；原因只用一次', () => {
        const c = ctx({ restore: { a: 'restart' } });
        const first = run([base({ id: 'a' })], 99, c);
        expect(first.fired).toEqual([]);
        expect(first.held.map(h => [h.t.id, h.reason])).toEqual([['a', 'restart']]);
        // 同一個 context 再來一筆：原因已用掉，照常觸發
        expect(run([base({ id: 'a' })], 99, c).fired).toEqual(['a']);
    });

    it('恢復後第一筆行情未穿價：原因用掉，之後穿價照常觸發', () => {
        const c = ctx({ restore: { a: 'disconnect' } });
        expect(run([base({ id: 'a' })], 101, c).held).toEqual([]);
        expect(run([base({ id: 'a' })], 99, c).fired).toEqual(['a']);
    });

    it('到價警示不轉待確認', () => {
        expect(run([base({ id: 'a', kind: 'alert' })], 99, ctx({ restore: { a: 'restart' } })).fired).toEqual(['a']);
    });

    it('保留後要先看到另一側才恢復盯價；同一筆行情不會同時恢復又觸發', () => {
        const kept = base({ id: 'a', awaitingRecross: true });
        const still = run([kept], 99);
        expect(still.fired).toEqual([]);
        expect(still.changed).toBe(false);
        const back = run([kept], 101);
        expect(back.changed).toBe(true);
        expect(back.triggers[0]!.awaitingRecross).toBeUndefined();
        expect(back.triggers[0]!.history?.at(-1)?.text).toBe('價格回到另一側，恢復盯價');
        expect(run(back.triggers, 99).fired).toEqual(['a']);
    });
});

describe('decideTick：OCO', () => {
    const pair = (ocoMode?: 'fill') => [
        base({ id: 'stop', group: 'g', ocoMode }),
        base({ id: 'take', kind: 'take', condition: 'above', price: 98, group: 'g', ocoMode }),
    ];

    it('觸發模式：同一筆行情兩邊都穿價，只送先到的那張，另一邊移除、群組標成已觸發', () => {
        const processed: Record<string, number> = {};
        const r = run(pair(), 99, ctx(), processed);
        expect(r.fired).toEqual(['stop']);
        expect(r.ids).toEqual([]);
        expect(processed).toEqual({ 'sim|g': 1 });
    });

    it('群組已觸發過：整組移除、不送', () => {
        const r = run(pair(), 99, ctx(), { 'sim|g': 1 });
        expect(r.fired).toEqual([]);
        expect(r.ids).toEqual([]);
    });

    it('別的環境的同名群組不受影響', () => {
        const list = [...pair(), base({ id: 'realStop', group: 'g', env: 'real' })];
        expect(ocoOnFire(list, list[0]!, {})).toMatchObject({ kind: 'fire', siblings: [list[1]], markGroup: 'sim|g' });
    });

    it('成交量模式：另一邊留著、群組不標記（之後由出場成交扣口數）', () => {
        const list = pair('fill');
        const oco = ocoOnFire(list, list[0]!, {});
        expect(oco).toMatchObject({ kind: 'fire', siblings: [], markGroup: null, fillMode: true });
        expect(oco.triggers.map(t => t.id)).toEqual(['take']);
    });

    it('同一筆行情：前面觸發的 OCO 移除了一張待確認的另一邊，就不再回報待確認', () => {
        const r = run(pair(), 99, ctx({ restore: { take: 'resume' } }));
        expect(r.fired).toEqual(['stop']);
        expect(r.held).toEqual([]);
    });
});

describe('decideTick：移動停損', () => {
    const trail = (over: Partial<TriggerOrder> = {}) => base({
        id: 's', price: 95, trail: newTrail(100, 2, 2, 1), ...over,
    });

    it('獲利達啟動檔數：停損上移並記歷程，未穿價不送', () => {
        const r = run([trail()], 101);
        expect(r.fired).toEqual([]);
        expect(r.changed).toBe(true);
        expect(r.triggers[0]!.price).toBe(100);
        expect(r.triggers[0]!.history?.at(-1)?.text).toBe('移動停損上移至 100.00（已啟動）');
    });

    it('級距表未載入（steps 為 null）：不移動、不改清單', () => {
        const r = run([trail()], 101, ctx({ steps: () => null }));
        expect(r.changed).toBe(false);
        expect(r.triggers[0]!.price).toBe(95);
    });

    it('不往不利方向移：價格回落只更新追蹤狀態', () => {
        const moved = run([trail()], 102).triggers;
        expect(moved[0]!.price).toBe(101);
        const after = run(moved, 101.5);
        expect(after.triggers[0]!.price).toBe(101);
        expect(after.fired).toEqual([]);
    });

    it('空方停損（買回）往下移', () => {
        const r = run([trail({ condition: 'above', action: 'Buy', price: 105 })], 99);
        expect(r.triggers[0]!.price).toBe(100);
        expect(r.triggers[0]!.history?.at(-1)?.text).toBe('移動停損下移至 100.00（已啟動）');
    });

    it('移動後的新停損用同一筆價格再判斷，穿價就送（最多送一次）', () => {
        // 一檔 = 1、距離 0 檔：103 達啟動條件，停損直接移到 103，同一筆價格就已穿價
        const r = run([trail({ trail: newTrail(100, 2, 0, 1) })], 103, ctx({ steps: () => (p, n) => p + n }));
        expect(r.triggers.length).toBe(0);
        expect(r.fired).toEqual(['s']);
    });
});

describe('decideTick：觸發時的副作用改了清單', () => {
    it('fire 回傳的清單（例如監聽器移除了後面的觸價單）會用在同一筆行情的後續判斷', () => {
        const list = [base({ id: 'a' }), base({ id: 'b' }), base({ id: 'c' })];
        const fired: string[] = [];
        const r = decideTick(list, { code: '2330', feed: 'trade', price: 99 }, ctx(), (t, cur) => {
            fired.push(t.id);
            // 觸發 a 時，其他地方（括號單監聽器）移除了 b
            return cur.filter(x => x.id !== t.id && (t.id !== 'a' || x.id !== 'b'));
        });
        expect(fired).toEqual(['a', 'c']);
        expect(r.triggers).toEqual([]);
    });
});
