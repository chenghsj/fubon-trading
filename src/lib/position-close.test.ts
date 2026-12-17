// 平倉模組（CONTEXT.md「平倉」）：先檢查、上鎖、結束停損停利，再送出；
// 期貨未成交對剩餘部位恢復保護、股票只提醒；反手越過零就不恢復。
import { describe, expect, it, vi } from 'vitest';
import { batchCloseNotices, closeNotices, closePosition, splitQuantity, type ClosePorts, type PositionToClose, type StopResult } from './position-close';
import type { Account } from './types/portfolio';

const futAcct: Account = { account_type: 'F', broker_id: 'F001', account_id: '123', signed: true, person_id: '', username: '' };
const stkAcct: Account = { ...futAcct, account_type: 'S', broker_id: '9A95' };
const fut = (net: number): PositionToClose => ({ account: futAcct, net, contract: { code: 'TXFR1', target_code: 'TXFJ6', security_type: 'FUT' } as never });
const stk = (net: number, cond = 'Cash'): PositionToClose => ({ account: stkAcct, net, cond,
    contract: { code: '2330', security_type: 'STK', limit_up: 1100, limit_down: 900 } as never });
const snap = { exitAction: 'Sell' as const, stop: 95, take: 110, quantity: 2 };
const flush = () => new Promise(r => setTimeout(r, 0));

function ports(o: { conditions?: { guid: string; status: string }[] | Error; stop?: Partial<StopResult>; send?: () => Promise<unknown>; close?: { final: boolean; filled: number } | null; held?: number; lockFree?: boolean } = {}) {
    const calls: string[] = [];
    let lockRun: Promise<void> = Promise.resolve();
    const p: ClosePorts & { calls: string[]; notices: { title: string }[]; watched: () => Promise<void> } = {
        calls,
        notices: [],
        watched: () => lockRun,
        brokerConditions: vi.fn(async () => { if (o.conditions instanceof Error) throw o.conditions; return o.conditions ?? []; }),
        stopProtections: vi.fn(async scope => { calls.push(`stop:${scope.codes.join(',')}:${scope.odd}`); return { stopped: 0, blocked: [], failed: [], restore: [], env: 'e', ...o.stop }; }),
        restoreProtection: vi.fn(async legs => { calls.push(`restore:${legs.map((l: { kind?: string; price: number; quantity: number }) => `${l.kind}@${l.price}x${l.quantity}`).join('+')}`); return true; }),
        readHeld: vi.fn(async () => o.held ?? 2),
        readClose: vi.fn(async () => (o.close === undefined ? { final: true, filled: 0 } : o.close)),
        lastPrice: vi.fn(async () => 100),
        envIs: vi.fn(async () => true),
        sendFutures: vi.fn(async (_c, action, qty, opts) => { calls.push(`fut:${action}:${qty}:${opts.ocType}`); return (await o.send?.()) as never ?? { order: { id: 'C1' } }; }),
        sendStockShares: vi.fn(async (_c, action, shares) => { calls.push(`stk:${action}:${shares}`); return (await o.send?.()) as never ?? []; }),
        withLock: vi.fn(async (key, fn) => { calls.push(`lock:${key}`); if (o.lockFree === false) return false; lockRun = fn(); await lockRun; return true; }),
        canTrade: () => true,
        notify: vi.fn(n => { p.notices.push(n); }),
        reconcile: vi.fn(),
        sleep: async () => undefined,
        delays: [0],
    };
    return p;
}

describe('closePosition', () => {
    it('ends protections before the close, under the account + tradable contract lock', async () => {
        const p = ports();
        const out = await closePosition(fut(2), 'close', {}, p);
        expect(out).toMatchObject({ kind: 'sent', action: 'Sell', quantity: 2 });
        expect(p.calls).toEqual(['lock:F:F001:123:TXFJ6', 'stop:TXFR1,TXFJ6:null', 'fut:Sell:2:Cover']);
    });

    it('sends nothing while a protection exit is out, or an end is unconfirmed', async () => {
        const blocked = ports({ stop: { blocked: ['出場單送出中'] } });
        expect(await closePosition(fut(2), 'close', {}, blocked)).toMatchObject({ kind: 'refused', reason: expect.stringContaining('為避免重複出場') });
        expect(blocked.sendFutures).not.toHaveBeenCalled();
        const failed = ports({ stop: { failed: ['逾時'], stopped: 1 } });
        const out = await closePosition(fut(2), 'close', {}, failed);
        expect(out).toMatchObject({ kind: 'refused', ended: 1 });
        // a partial end is never undone silently: the user is told it is unprotected
        expect(closeNotices(out).map(n => n.title)).toEqual(['平倉未送出', '部分停損停利已取消（未受保護）']);
        expect(failed.restoreProtection).not.toHaveBeenCalled();
    });

    it('refuses while a broker 條件單 on the product may still fire, or cannot be confirmed (Fubon)', async () => {
        const live = ports({ conditions: [{ guid: 'G1', status: '條件比對中' }] });
        const out = await closePosition(fut(2), 'reverse', {}, live);
        expect(out).toMatchObject({ kind: 'refused', reason: expect.stringContaining('富邦智慧條件單') });
        expect((out as { reason: string }).reason).toContain('條件比對中');
        expect(live.brokerConditions).toHaveBeenCalledWith(futAcct, ['TXFR1', 'TXFJ6']);
        // nothing ended, nothing sent
        expect(live.stopProtections).not.toHaveBeenCalled();
        expect(live.sendFutures).not.toHaveBeenCalled();
        const unknown = ports({ conditions: new Error('業務系統流量控管') });
        expect(await closePosition(fut(2), 'close', {}, unknown)).toMatchObject({ kind: 'refused', reason: expect.stringContaining('無法確認富邦條件單') });
        expect(unknown.sendFutures).not.toHaveBeenCalled();
    });

    it('over the server 單筆上限: one order per chunk; a failed chunk stops the rest and is never called not sent', async () => {
        expect(splitQuantity(27, 10)).toEqual([10, 10, 7]);
        expect(splitQuantity(10, 10)).toEqual([10]);
        expect(splitQuantity(27, null)).toEqual([27]);
        const confirmChunked = vi.fn(async () => undefined);
        const p = Object.assign(ports(), { maxOrderQuantity: () => 10, confirmChunked });
        const out = await closePosition(fut(-27), 'reverse', {}, p);
        expect(confirmChunked).toHaveBeenCalledTimes(1);
        expect(confirmChunked).toHaveBeenCalledWith(expect.anything(), 'Buy', 54, [10, 10, 10, 10, 10, 4], expect.anything());
        expect(p.sendFutures).toHaveBeenCalledWith(expect.anything(), 'Buy', 10, expect.objectContaining({ confirmed: true }));
        expect(out).toMatchObject({ kind: 'sent', action: 'Buy', quantity: 54, chunks: [10, 10, 10, 10, 10, 4], watch: 'none' });
        expect(p.calls.filter(c => c.startsWith('fut:'))).toEqual([...Array(5).fill('fut:Buy:10:Auto'), 'fut:Buy:4:Auto']);
        expect(closeNotices(out)[0]!.body).toContain('分 6 筆送出');
        let n = 0;
        const failing = Object.assign(ports({ send: async () => { if (++n === 2) throw new Error('broker refused'); return { order: { id: `C${n}` } }; } }),
            { maxOrderQuantity: () => 10 });
        const partial = await closePosition(fut(27), 'close', {}, failing);
        expect(partial).toMatchObject({ kind: 'unknown', reason: expect.stringContaining('已送出 10/27 口') });
        expect(failing.calls.filter(c => c.startsWith('fut:'))).toEqual(['fut:Sell:10:Cover', 'fut:Sell:10:Cover']);
        expect(failing.reconcile).toHaveBeenCalled();
    });

    it('a declined chunked confirmation sends nothing and is reported not sent', async () => {
        // the shape of trade.ts OrderConfirmCancelled (that module needs a window)
        const cancelled = Object.assign(new Error('已取消下單'), { mutationNotStarted: true });
        const p = Object.assign(ports(), { maxOrderQuantity: () => 10, confirmChunked: async () => { throw cancelled; } });
        const out = await closePosition(fut(27), 'close', {}, p);
        expect(out.kind).toBe('notSent');
        expect(p.calls.filter(c => c.startsWith('fut:'))).toEqual([]);
    });

    it('refuses while another close of the same product holds the lock', async () => {
        const p = ports({ lockFree: false });
        expect(await closePosition(fut(2), 'close', {}, p)).toMatchObject({ kind: 'refused', reason: expect.stringContaining('還在確認中') });
        expect(p.stopProtections).not.toHaveBeenCalled();
    });

    it('checks the position before touching any protection', async () => {
        for (const [pos, mode, why] of [
            [{ ...fut(2), account: undefined }, 'close', '帳戶歸屬不明'],
            [{ ...fut(2), account: stkAcct }, 'close', '市場不符'],
            [fut(1.5), 'close', '數量或方向不明'],
            [stk(1000), 'reverse', '股票反手'],
            [stk(1000, 'MarginTrading'), 'close', '信用持倉'],
        ] as const) {
            const p = ports();
            expect(await closePosition(pos as PositionToClose, mode, {}, p)).toMatchObject({ kind: 'refused', reason: expect.stringContaining(why) });
            expect(p.withLock).not.toHaveBeenCalled();
        }
    });

    it('futures: an unfilled close puts the protection back for what is still held', async () => {
        const p = ports({ stop: { restore: [snap], stopped: 1 }, close: { final: true, filled: 0 }, held: 2 });
        expect(await closePosition(fut(2), 'close', {}, p)).toMatchObject({ kind: 'sent', watch: 'restore' });
        await p.watched();
        expect(p.calls.at(-1)).toBe('restore:stop@95x2+take@110x2');
    });

    it('reverse: twice the position with Auto; once it crossed through flat, nothing is put back', async () => {
        const p = ports({ stop: { restore: [snap], stopped: 1 }, close: { final: true, filled: 3 }, held: -1 });
        expect(await closePosition(fut(2), 'reverse', {}, p)).toMatchObject({ kind: 'sent', quantity: 4 });
        await p.watched();
        expect(p.calls).toContain('fut:Sell:4:Auto');
        expect(p.restoreProtection).not.toHaveBeenCalled();
    });

    it('reverse that did not fill at all: protection back on the original side', async () => {
        const p = ports({ stop: { restore: [snap], stopped: 1 }, close: { final: true, filled: 0 }, held: 2 });
        await closePosition(fut(2), 'reverse', {}, p);
        await p.watched();
        expect(p.restoreProtection).toHaveBeenCalledTimes(1);
    });

    it('stocks: never restores, only warns when shares are still held', async () => {
        const p = ports({ stop: { restore: [{ ...snap, quantity: 1 }], stopped: 1 }, held: 1000 });
        expect(await closePosition(stk(1000), 'close', {}, p)).toMatchObject({ kind: 'sent', watch: 'warn', quantity: 1000 });
        await p.watched();
        expect(p.calls).toContain('stk:Sell:1000');
        expect(p.restoreProtection).not.toHaveBeenCalled();
        expect(p.notices.at(-1)?.title).toContain('未受保護');
    });

    it('not sent for certain: ended protections go back at once', async () => {
        const p = ports({ stop: { restore: [snap], stopped: 1 }, send: () => Promise.reject(Object.assign(new Error('已取消下單'), { mutationNotStarted: true })) });
        expect(await closePosition(fut(2), 'close', {}, p)).toMatchObject({ kind: 'notSent', protections: 'restoring' });
        await p.watched();
        expect(p.restoreProtection).toHaveBeenCalledTimes(1);
        expect(p.reconcile).not.toHaveBeenCalled();
    });

    it('unknown outcome: reconciles, never restores, says the position is unprotected', async () => {
        const p = ports({ stop: { restore: [snap], stopped: 1 }, send: () => Promise.reject(new Error('timeout')) });
        const out = await closePosition(fut(2), 'close', {}, p);
        expect(out).toMatchObject({ kind: 'unknown', protections: 'unprotected' });
        expect(p.reconcile).toHaveBeenCalledTimes(1);
        expect(p.restoreProtection).not.toHaveBeenCalled();
        expect(closeNotices(out, '⚡ ').map(n => n.title)).toEqual(['⚡ 平倉未完整確認', '⚡ 停損停利已取消（未受保護）']);
    });

    it('a restore watch that fails after the send still says the position is unprotected', async () => {
        const p = ports({ stop: { restore: [snap], stopped: 1 } });
        p.lastPrice = vi.fn(() => Promise.reject(new Error('stream gone')));
        expect(await closePosition(fut(2), 'close', {}, p)).toMatchObject({ kind: 'sent' });
        await p.watched();
        expect(p.notices.at(-1)).toMatchObject({ title: '停損停利已取消（未受保護）', body: expect.stringContaining('stream gone') });
        expect(p.restoreProtection).not.toHaveBeenCalled();
    });

    it('resolves on the send outcome while the restore watch still holds the lock', async () => {
        let release!: (v: { final: boolean; filled: number }) => void;
        const p = ports({ stop: { restore: [snap], stopped: 1 } });
        p.readClose = vi.fn(() => new Promise<{ final: boolean; filled: number } | null>(r => { release = r; }));
        expect(await closePosition(fut(2), 'close', {}, p)).toMatchObject({ kind: 'sent' });
        await flush();
        expect(p.restoreProtection).not.toHaveBeenCalled();
        release({ final: true, filled: 0 });
        await p.watched();
        expect(p.restoreProtection).toHaveBeenCalledTimes(1);
    });
});

describe('batchCloseNotices', () => {
    it('one summary by product, plus every 未受保護 warning on its own', () => {
        const n = batchCloseNotices([
            { kind: 'sent', mode: 'close', code: 'TXFJ6', action: 'Sell', quantity: 1, stock: false, ended: { count: 0, lots: 0, shares: 0 }, watch: 'none' },
            { kind: 'refused', mode: 'close', code: 'MXFJ6', reason: '出場單送出中' },
            { kind: 'unknown', mode: 'close', code: '2330', reason: 'timeout', protections: 'unprotected' },
        ]);
        expect(n[0]).toMatchObject({ kind: 'err', body: expect.stringContaining('已送出 1 筆／未送出 1 筆／結果不明 1 筆') });
        expect(n[0]!.body).toContain('MXFJ6：出場單送出中');
        expect(n.slice(1).map(x => x.title)).toEqual(['停損停利已取消（未受保護）']);
    });
});
