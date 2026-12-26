// 送單模組（trade.ts）的介面：來源 → 確認矩陣、整批一次確認、非 LIVE 擋下、
// 風控擋下的分類與實際送出的委託內容。所有 UI 送單入口都走這裡。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from './types/portfolio';
import type { ContractBase } from './types/contract';

const m = vi.hoisted(() => ({
    info: { broker: 'fubon', mode: 'paper' } as { broker?: string; mode?: string } | undefined,
    confirmOn: true,
    blocked: null as string | ((q: number) => string | null) | null,
    stream: 'live',
    confirm: vi.fn(),
    conflict: vi.fn(),
    stock: vi.fn(),
    future: vi.fn(),
    accounts: [
        { account_type: 'S', broker_id: 'B', account_id: 'S1', signed: true, username: '', person_id: '' },
        { account_type: 'S', broker_id: 'B', account_id: 'S2', signed: true, username: '', person_id: '' },
        { account_type: 'F', broker_id: 'B', account_id: 'F1', signed: true, username: '', person_id: '' },
    ],
}));
vi.mock('./server-info-store', () => ({
    knownServerInfo: () => m.info,
    subscribeServerInfo: () => () => {},
    captureServerMode: () => () => true,
    SERVER_MODE_CHANGED_MESSAGE: 'changed',
}));
vi.mock('./runtime', () => ({ getApiBase: () => '', isTauri: false }));
vi.mock('./account-store', () => ({ getAccountState: () => ({ accounts: m.accounts, selectedStock: m.accounts[0], selectedFutures: m.accounts[2] }) }));
vi.mock('./account-tradable', () => ({ canTrade: () => true }));
vi.mock('./stream', () => ({ getStreamStatus: () => m.stream }));
vi.mock('./trading-mirror-lease', () => ({ getTradingMirrorFresh: () => true }));
vi.mock('./activity', () => ({ trackActivity: vi.fn() }));
vi.mock('./risk', () => ({
    checkOrderAllowed: (q: number) => (typeof m.blocked === 'function' ? m.blocked(q) : m.blocked),
    getRiskSettings: () => ({ confirmManualOrders: m.confirmOn }),
}));
vi.mock('./close-order-conflict', async original => ({ ...await original<typeof import('./close-order-conflict')>(), checkCloseConflict: m.conflict }));
vi.mock('./order-confirm', () => ({ accountConfirmLabel: (a: Account) => a.account_id, requestOrderConfirm: m.confirm }));
vi.mock('./shioaji', () => ({ placeFuturesOrder: m.future, placeStockOrder: m.stock, cancelOrders: vi.fn(), fetchTrades: vi.fn() }));

const stock = { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE' } as unknown as ContractBase;
const fut = { code: 'TMFL6', security_type: 'FUT', exchange: 'TAIFEX' } as unknown as ContractBase;
const [s1, s2, f1] = m.accounts as Account[];
const sent = { order: { id: 'o' }, status: { status: 'Submitted' } };

let trade: typeof import('./trade');
let clickPref: typeof import('./click-no-confirm');
let outcome: typeof import('./order-outcome');

beforeEach(async () => {
    vi.resetModules();
    m.info = { broker: 'fubon', mode: 'paper' };
    m.confirmOn = true;
    m.blocked = null;
    m.stream = 'live';
    m.confirm.mockReset().mockResolvedValue(true);
    m.conflict.mockReset().mockResolvedValue(null);
    m.stock.mockReset().mockResolvedValue(sent);
    m.future.mockReset().mockResolvedValue(sent);
    const saved = new Map<string, string>();
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => saved.get(k) ?? null,
        setItem: (k: string, v: string) => saved.set(k, v),
        removeItem: (k: string) => saved.delete(k),
    });
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
    clickPref = await import('./click-no-confirm');
    trade = await import('./trade');
    outcome = await import('./order-outcome');
});

describe('掛著的平倉單與富邦停損停利', () => {
    const warning = async () => m.confirm.mock.calls[0]![1].warning as Promise<string | null> | undefined;
    beforeEach(() => { m.info = { broker: 'fubon', mode: 'live' }; });

    it('確認視窗先開，提醒隨後補上', async () => {
        m.conflict.mockResolvedValue('會占用');
        await trade.placeQuickOrder(fut, 'Sell', 100, 2, { account: f1 });
        expect(await warning()).toBe('會占用');
        expect(m.conflict).toHaveBeenCalledWith(f1, { market: 'F', symbol: 'TMFL6', side: 'Sell', quantity: 2 }, { trustChart: false });
        expect(m.future).toHaveBeenCalledOnce();
    });
    it('免確認點價：沒有提醒直接送；有提醒改開確認視窗，取消就不送', async () => {
        clickPref.setClickNoConfirm(true);
        await trade.placeQuickOrder(fut, 'Sell', 100, 1, { account: f1, source: 'point' });
        expect(m.conflict).toHaveBeenLastCalledWith(f1, expect.anything(), { trustChart: true });
        expect(m.confirm).not.toHaveBeenCalled();
        expect(m.future).toHaveBeenCalledOnce();
        await new Promise(r => setTimeout(r, clickPref.CLICK_COOLDOWN_MS + 20));
        m.conflict.mockResolvedValue('會占用');
        m.confirm.mockResolvedValue(false);
        await expect(trade.placeQuickOrder(fut, 'Sell', 100, 1, { account: f1, source: 'point' })).rejects.toThrow('已取消下單');
        expect(m.future).toHaveBeenCalledOnce();
    });
    it('市價、新倉、系統來源與平倉流程都不查', async () => {
        await trade.placeQuickOrder(fut, 'Sell', null, 1, { account: f1 });
        await trade.placeQuickOrder(fut, 'Sell', 100, 1, { account: f1, ocType: 'New' });
        await trade.placeQuickOrder(fut, 'Sell', 100, 1, { account: f1, source: 'system' });
        await trade.placeQuickOrder(fut, 'Sell', 100, 1, { account: f1, source: 'closeout' });
        expect(m.conflict).not.toHaveBeenCalled();
    });
    it('整批依帳戶合計，股票換成股數，相同提醒只列一次', async () => {
        m.conflict.mockResolvedValue('會占用');
        await trade.submitOrderBatch(stock, 'Sell', [{ price: 100, quantity: 1 }, { price: 101, quantity: 2 }, { price: 100, quantity: 1, account: s2 }], { account: s1 });
        expect(m.conflict.mock.calls.map(c => [c[0].account_id, c[1].quantity])).toEqual([['S1', 3000], ['S2', 1000]]);
        expect(await warning()).toBe('會占用');
    });
});

describe('來源決定是否確認', () => {
    it.each([
        ['ticket', true, true],
        ['point', true, true],
        ['closeout', true, true],
        ['system', true, false],
        ['agent', true, false],
        ['ticket', false, false],
        ['point', false, false],
        ['closeout', false, false],
    ] as const)('%s（下單確認 %s）→ 確認 %s', async (source, confirmOn, asks) => {
        m.confirmOn = confirmOn;
        await trade.placeQuickOrder(stock, 'Buy', 100, 1, { account: s1, source });
        expect(m.confirm).toHaveBeenCalledTimes(asks ? 1 : 0);
        expect(m.stock).toHaveBeenCalledOnce();
        expect(trade.orderNeedsConfirmation(source)).toBe(asks);
    });

    it('缺省來源是手動票券', async () => {
        await trade.placeQuickOrder(stock, 'Buy', 100, 1, { account: s1 });
        expect(m.confirm).toHaveBeenCalledOnce();
    });

    it('富邦正式「點價買賣免確認」只放行 point；票券、平倉照常確認', async () => {
        m.info = { broker: 'fubon', mode: 'live' };
        clickPref.setClickNoConfirm(true);
        await trade.placeQuickOrder(fut, 'Buy', 100, 1, { account: f1, source: 'point' });
        expect(m.confirm).not.toHaveBeenCalled();
        await new Promise(r => setTimeout(r, clickPref.CLICK_COOLDOWN_MS + 20));
        for (const source of ['ticket', 'closeout'] as const) {
            await trade.placeQuickOrder(fut, 'Buy', 100, 1, { account: f1, source });
        }
        expect(m.confirm).toHaveBeenCalledTimes(2);
        expect(m.future).toHaveBeenCalledTimes(3);
    });

    it('取消確認：不送出，錯誤標記為未送出', async () => {
        m.confirm.mockResolvedValue(false);
        const err = await trade.placeQuickOrder(stock, 'Buy', 100, 1, { account: s1 }).catch(e => e);
        expect(err).toBeInstanceOf(trade.OrderConfirmCancelled);
        expect(outcome.classifyOrderError(err)).toBe('not-sent');
        expect(m.stock).not.toHaveBeenCalled();
    });

    it('confirmOrderPlan：系統來源不跳視窗，手動照設定確認', async () => {
        await expect(trade.confirmOrderPlan('system', { code: '2330', action: 'Buy', price: 1, quantity: 1, unit: '張' })).resolves.toBe(true);
        expect(m.confirm).not.toHaveBeenCalled();
        m.confirm.mockResolvedValue(false);
        await expect(trade.confirmOrderPlan('ticket', { code: '2330', action: 'Buy', price: 1, quantity: 1, unit: '張' })).resolves.toBe(false);
        expect(m.confirm).toHaveBeenCalledOnce();
    });
});

describe('非 LIVE 一律擋下', () => {
    it.each(['ticket', 'point', 'closeout', 'system'] as const)('%s：不確認、不送出，分類為未送出', async (source) => {
        m.stream = 'reconnecting';
        const err = await trade.placeQuickOrder(stock, 'Buy', 100, 1, { account: s1, source }).catch(e => e);
        expect(err).toMatchObject({ mutationNotStarted: true, message: expect.stringContaining('LIVE') });
        expect(outcome.classifyOrderError(err)).toBe('not-sent');
        expect(m.confirm).not.toHaveBeenCalled();
        expect(m.stock).not.toHaveBeenCalled();
    });

    it('整批：一筆都不送', async () => {
        m.stream = 'connecting';
        await expect(trade.submitOrderBatch(stock, 'Buy', [{ price: 100, quantity: 1, account: s1 }, { price: 100, quantity: 1, account: s2 }]))
            .rejects.toMatchObject({ mutationNotStarted: true });
        expect(m.stock).not.toHaveBeenCalled();
    });

    it('確認期間斷線：確認後不送', async () => {
        m.confirm.mockImplementation(async () => { m.stream = 'reconnecting'; return true; });
        await expect(trade.placeQuickOrder(stock, 'Buy', 100, 1, { account: s1 })).rejects.toMatchObject({ mutationNotStarted: true });
        expect(m.stock).not.toHaveBeenCalled();
    });
});

describe('風控擋下', () => {
    it('確認前就擋下，丟出 mutationNotStarted＋riskBlocked', async () => {
        m.blocked = '風控鎖啟動中 — 所有下單已封鎖';
        const err = await trade.placeQuickOrder(stock, 'Buy', 100, 1, { account: s1 }).catch(e => e);
        expect(err).toMatchObject({ mutationNotStarted: true, riskBlocked: true, message: m.blocked });
        expect(outcome.classifyOrderError(err)).toBe('not-sent');
        expect(m.confirm).not.toHaveBeenCalled();
        expect(m.stock).not.toHaveBeenCalled();
    });

    it('確認期間鎖上：確認後再檢查，不送', async () => {
        m.confirm.mockImplementation(async () => { m.blocked = '風控鎖啟動中'; return true; });
        await expect(trade.placeQuickOrder(stock, 'Buy', 100, 1, { account: s1 })).rejects.toMatchObject({ riskBlocked: true });
        expect(m.stock).not.toHaveBeenCalled();
    });

    it('bypassRisk（緊急平倉）不檢查風控', async () => {
        m.blocked = 'locked';
        await trade.placeQuickOrder(stock, 'Sell', null, 1, { account: s1, source: 'system', bypassRisk: true });
        expect(m.stock).toHaveBeenCalledOnce();
    });

    it('整批：任一筆超過上限就整批不送；riskTotal 以合計檢查', async () => {
        m.blocked = (q) => (q > 2 ? `超過單筆上限 2（本筆 ${q}）` : null);
        await expect(trade.submitOrderBatch(stock, 'Buy', [{ price: 100, quantity: 1 }, { price: 99, quantity: 3 }], { account: s1 }))
            .rejects.toMatchObject({ riskBlocked: true });
        await expect(trade.submitOrderBatch(stock, 'Buy', [{ price: 100, quantity: 2 }, { price: 99, quantity: 2 }], { account: s1, riskTotal: true }))
            .rejects.toMatchObject({ riskBlocked: true, message: expect.stringContaining('本筆 4') });
        expect(m.confirm).not.toHaveBeenCalled();
        expect(m.stock).not.toHaveBeenCalled();
    });
});

describe('整批送單', () => {
    it('分倉：一次確認（合計數量、各戶標示），逐戶依序送出', async () => {
        const results = await trade.submitOrderBatch(stock, 'Buy', [{ price: 100, quantity: 2, account: s1 }, { price: 100, quantity: 3, account: s2 }], { source: 'ticket' });
        expect(m.confirm).toHaveBeenCalledOnce();
        expect(m.confirm.mock.calls[0]![0]).toMatchObject({ price: 100, quantity: 5, accountLabel: '分倉 2 戶：S1×2、S2×3' });
        expect(m.stock.mock.calls.map(c => [c[2], c[1].quantity])).toEqual([[s1, 2], [s2, 3]]);
        expect(results.map(r => r.status)).toEqual(['sent', 'sent']);
    });

    it('鋪單：不同價格顯示價格區間', async () => {
        await trade.submitOrderBatch(stock, 'Sell', [{ price: 101, quantity: 1 }, { price: 103, quantity: 1 }, { price: 102, quantity: 1 }], { account: s1 });
        expect(m.confirm.mock.calls[0]![0]).toMatchObject({ price: null, priceLabel: '101.00 ～ 103.00 限價', quantity: 3, accountLabel: 'S1' });
    });

    it('系統來源的整批不跳確認', async () => {
        await trade.submitOrderBatch(stock, 'Buy', [{ price: 100, quantity: 1 }, { price: 99, quantity: 1 }], { account: s1, source: 'system' });
        expect(m.confirm).not.toHaveBeenCalled();
        expect(m.stock).toHaveBeenCalledTimes(2);
    });

    it('缺省：一筆失敗就停止後續', async () => {
        m.stock.mockRejectedValueOnce(new Error('券商拒單'));
        const results = await trade.submitOrderBatch(stock, 'Buy', [{ price: 100, quantity: 1 }, { price: 99, quantity: 1 }], { account: s1 });
        expect(results.map(r => r.status)).toEqual(['rejected']);
        expect(m.stock).toHaveBeenCalledOnce();
    });

    it('continue：券商拒單繼續下一筆，結果不確定就停止', async () => {
        m.stock
            .mockRejectedValueOnce(new Error('券商拒單'))
            .mockResolvedValueOnce(sent)
            .mockRejectedValueOnce(Object.assign(new Error('timeout'), { mutationOutcomeUnknown: true }));
        const results = await trade.submitOrderBatch(stock, 'Buy', [1, 2, 3, 4].map(i => ({ price: 100 - i, quantity: 1 })), { account: s1, onLegError: 'continue' });
        expect(results.map(r => r.status)).toEqual(['rejected', 'sent', 'unknown']);
        expect(m.stock).toHaveBeenCalledTimes(3);
    });

    it('continue：送出期間風控擋下就停止，不逐筆連發', async () => {
        m.stock.mockImplementationOnce(async () => { m.blocked = '風控鎖啟動中'; return sent; });
        const results = await trade.submitOrderBatch(stock, 'Buy', [1, 2, 3, 4].map(i => ({ price: 100 - i, quantity: 1 })), { account: s1, onLegError: 'continue' });
        expect(results.map(r => r.status)).toEqual(['sent', 'not-sent']);
        expect(results[1]).toMatchObject({ error: { riskBlocked: true } });
        expect(m.stock).toHaveBeenCalledOnce();
    });

    it('continue：送單閘門擋下（呼叫端 beforeLegSend）就停止', async () => {
        m.stock.mockImplementation(async (_c: unknown, _o: unknown, _a: unknown, t: { beforeDispatch: () => void }) => { t.beforeDispatch(); return sent; });
        const results = await trade.submitOrderBatch(stock, 'Buy', [1, 2, 3].map(i => ({ price: 100 - i, quantity: 1 })), {
            account: s1,
            onLegError: 'continue',
            beforeLegSend: (_leg, i) => { if (i === 1) throw new Error('帳戶已變更'); },
        });
        expect(results.map(r => r.status)).toEqual(['sent', 'not-sent']);
        expect(results[1]).toMatchObject({ error: { tradingGateRejected: true, mutationNotStarted: true } });
    });

    it('第二筆前斷線：已送出的保留結果，其餘停止', async () => {
        m.stock.mockImplementationOnce(async () => { m.stream = 'reconnecting'; return sent; });
        const results = await trade.submitOrderBatch(stock, 'Buy', [{ price: 100, quantity: 1 }, { price: 99, quantity: 1 }], { account: s1, onLegError: 'continue' });
        expect(results.map(r => r.status)).toEqual(['sent', 'not-sent']);
        expect(m.stock).toHaveBeenCalledOnce();
    });
});

describe('送出的委託內容', () => {
    it('明確價別：市價也照用選的效期', async () => {
        m.info = { broker: 'shioaji', mode: 'paper' }; // 富邦不收市價 ROD（券商能力）
        await trade.placeQuickOrder(stock, 'Buy', null, 2, { account: s1, priceType: 'MKT', orderType: 'FOK' });
        expect(m.stock.mock.calls[0]![1]).toMatchObject({ price: 0, price_type: 'MKT', order_type: 'FOK', quantity: 2 });
        await trade.placeQuickOrder(fut, 'Sell', null, 1, { account: f1, priceType: 'MKP', orderType: 'ROD', ocType: 'New' });
        expect(m.future.mock.calls[0]![1]).toMatchObject({ price: 0, price_type: 'MKP', order_type: 'ROD', octype: 'New' });
    });

    it('富邦：市價 ROD、信用委託在確認前就擋下', async () => {
        await expect(trade.placeQuickOrder(stock, 'Buy', null, 1, { account: s1, priceType: 'MKT', orderType: 'ROD' })).rejects.toMatchObject({ mutationNotStarted: true });
        await expect(trade.placeQuickOrder(stock, 'Buy', 100, 1, { account: s1, orderCond: 'MarginTrading' })).rejects.toMatchObject({ mutationNotStarted: true });
        expect(m.confirm).not.toHaveBeenCalled();
        expect(m.stock).not.toHaveBeenCalled();
    });

    it('沒給價別：沿用點價語意（null＝市價 IOC）', async () => {
        await trade.placeQuickOrder(stock, 'Buy', null, 1, { account: s1, orderType: 'FOK' });
        expect(m.stock.mock.calls[0]![1]).toMatchObject({ price_type: 'MKT', order_type: 'IOC' });
    });

    it('明確限價但價格無效：確認前就擋下', async () => {
        await expect(trade.placeQuickOrder(stock, 'Buy', 0, 1, { account: s1, priceType: 'LMT' })).rejects.toMatchObject({ mutationNotStarted: true, message: '限價單需要有效價格' });
        expect(m.confirm).not.toHaveBeenCalled();
    });

    it('確認視窗寫出非預設效期與信用條件', async () => {
        m.info = { broker: 'shioaji', mode: 'paper' }; // 富邦只收現股（券商能力）
        await trade.placeQuickOrder(stock, 'Sell', null, 1, { account: s1, priceType: 'MKT', orderType: 'ROD', orderCond: 'MarginTrading' });
        expect(m.confirm.mock.calls[0]![0]).toMatchObject({ note: '市價 ROD・融資', credit: '融資' });
        expect(m.stock.mock.calls[0]![1]).toMatchObject({ order_cond: 'MarginTrading', order_type: 'ROD' });
    });

    it('委託標記（custom_field）期貨與股票都帶到券商：單筆與整批', async () => {
        await trade.placeQuickOrder(fut, 'Buy', 100, 1, { account: f1, customField: 'sjgrid', source: 'system' });
        await trade.submitOrderBatch(fut, 'Buy', [{ price: 99, quantity: 1 }, { price: 98, quantity: 1 }], { account: f1, customField: 'sjgrid', priceType: 'LMT', orderType: 'ROD' });
        await trade.placeQuickOrder(stock, 'Buy', 100, 1, { account: s1, customField: 'sjgrid', source: 'system' });
        expect(m.future.mock.calls.map(c => c[1].custom_field)).toEqual(['sjgrid', 'sjgrid', 'sjgrid']);
        expect(m.stock.mock.calls[0]![1].custom_field).toBe('sjgrid');
    });

    it('沒有標記時期貨委託不帶 custom_field', async () => {
        await trade.placeQuickOrder(fut, 'Buy', 100, 1, { account: f1 });
        expect(m.future.mock.calls[0]![1]).not.toHaveProperty('custom_field');
    });

    it('鋪單標記與零股單位帶到券商', async () => {
        await trade.submitOrderBatch(stock, 'Buy', [{ price: 100, quantity: 300 }], { account: s1, orderLot: 'IntradayOdd', customField: 'sjgrid', priceType: 'LMT', orderType: 'ROD' });
        expect(m.stock.mock.calls[0]![1]).toMatchObject({ order_lot: 'IntradayOdd', custom_field: 'sjgrid', price_type: 'LMT', order_type: 'ROD' });
    });
});
