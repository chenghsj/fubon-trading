// 可否融資券（credit_enquire）在送單流程裡檢查，所有入口（下單面板、閃電、
// K 線圖、Agent）共用：確定是 0 才擋、查不到不擋；確認之後不用快取再查；
// 確認視窗跨日、換伺服器都不送。All broker I/O is mocked: no order is sent.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Account } from './types/portfolio';
import type { ContractBase } from './types/contract';

const m = vi.hoisted(() => ({
    confirm: vi.fn(), stock: vi.fn(), post: vi.fn(), base: 'http://a.invalid',
    accounts: [] as Account[], onConfirm: undefined as undefined | (() => void), sent: 0,
}));
vi.mock('./runtime', () => ({ getApiBase: () => m.base }));
vi.mock('./api', () => ({ apiPost: m.post }));
vi.mock('./account-store', () => ({ getAccountState: () => ({ accounts: m.accounts, selectedStock: m.accounts[0], selectedFutures: undefined }) }));
vi.mock('./activity', () => ({ trackActivity: vi.fn() }));
vi.mock('./order-confirm', () => ({ requestOrderConfirm: m.confirm, accountConfirmLabel: (a: Account) => a.account_id }));
vi.mock('./risk', () => ({ checkOrderAllowed: () => null, getRiskSettings: () => ({ confirmManualOrders: true }) }));
vi.mock('./stream', () => ({ getStreamStatus: () => 'live' }));
vi.mock('./trading-mirror-lease', () => ({ getTradingMirrorFresh: () => true }));
vi.mock('./shioaji', () => ({ placeStockOrder: m.stock, placeFuturesOrder: vi.fn(), fetchTrades: vi.fn(), cancelOrders: vi.fn() }));
import { placeQuickOrder } from './trade';
import { resetCreditEnquireCache } from './credit-eligibility';

const account = { account_type: 'S', account_id: 'a', broker_id: 'b', signed: true, person_id: '', username: '' } as Account;
const stock = { code: '2330', name: '台積電', security_type: 'STK', exchange: 'TSE', target_code: null, day_trade: 'Yes' } as ContractBase;
const row = (o: Partial<{ margin_unit: number; short_unit: number; margin_loan_ratio: number; short_margin_ratio: number }> = {}) =>
    [{ stock_id: '2330', system: 'HE', update_time: '', margin_unit: 1000, short_unit: 1000, margin_loan_ratio: 60, short_margin_ratio: 90, ...o }];

beforeEach(() => {
    vi.clearAllMocks();
    resetCreditEnquireCache();
    m.base = 'http://a.invalid';
    m.accounts = [account];
    m.onConfirm = undefined;
    m.confirm.mockImplementation(async () => { m.onConfirm?.(); return true; });
    // 真的傳輸層在送出前一刻呼叫 beforeDispatch（呼叫端與送單流程的最後檢查）
    m.sent = 0;
    m.stock.mockImplementation(async (_c: unknown, _o: unknown, _a: unknown, t?: { beforeDispatch?: () => void }) => {
        t?.beforeDispatch?.();
        m.sent++;
        return { status: { status: 'PendingSubmit' } };
    });
    m.post.mockResolvedValue(row());
});
afterEach(() => { vi.useRealTimers(); });

it('融資買進：成數為 0 確認前就擋，什麼都沒送；融資賣出（償還）照送', async () => {
    m.post.mockResolvedValue(row({ margin_loan_ratio: 0 }));
    await expect(placeQuickOrder(stock, 'Buy', 100, 1, { account, orderCond: 'MarginTrading', source: 'ticket' }))
        .rejects.toMatchObject({ mutationNotStarted: true, message: expect.stringContaining('不能融資買進') });
    expect(m.confirm).not.toHaveBeenCalled();
    await placeQuickOrder(stock, 'Sell', 100, 1, { account, orderCond: 'MarginTrading' });
    expect(m.stock).toHaveBeenCalledOnce();
});

it('融券賣出：單位為 0 就擋', async () => {
    m.post.mockResolvedValue(row({ short_unit: 0 }));
    await expect(placeQuickOrder(stock, 'Sell', 100, 1, { account, orderCond: 'ShortSelling' }))
        .rejects.toMatchObject({ mutationNotStarted: true, message: expect.stringContaining('不能融券賣出') });
    expect(m.stock).not.toHaveBeenCalled();
});

it('查詢失敗或沒有資料：不擋，由券商端決定', async () => {
    m.post.mockRejectedValue(new Error('down'));
    await placeQuickOrder(stock, 'Buy', 100, 1, { account, orderCond: 'MarginTrading' });
    m.post.mockResolvedValue([]);
    await placeQuickOrder(stock, 'Buy', 100, 1, { account, orderCond: 'MarginTrading' });
    expect(m.stock).toHaveBeenCalledTimes(2);
});

it('現股委託不查可否融資券', async () => {
    await placeQuickOrder(stock, 'Buy', 100, 1, { account });
    expect(m.post).not.toHaveBeenCalled();
    expect(m.stock).toHaveBeenCalledOnce();
});

it('快取的 0 不會擋一整天：點下去時重查，已恢復就送出', async () => {
    m.post.mockResolvedValueOnce(row({ margin_loan_ratio: 0 })).mockResolvedValue(row());
    await placeQuickOrder(stock, 'Buy', 100, 1, { account, orderCond: 'MarginTrading' });
    expect(m.post).toHaveBeenCalledTimes(3); // 快取 0 → 重查已恢復 → 確認後再查
    expect(m.stock).toHaveBeenCalledOnce();
});

it('確認之後不用快取再查一次：確認期間變成 0 就不送', async () => {
    m.post.mockResolvedValueOnce(row()).mockResolvedValue(row({ margin_loan_ratio: 0 }));
    await expect(placeQuickOrder(stock, 'Buy', 100, 1, { account, orderCond: 'MarginTrading' }))
        .rejects.toMatchObject({ mutationNotStarted: true, message: expect.stringContaining('不能融資買進') });
    expect(m.confirm).toHaveBeenCalledOnce();
    expect(m.post).toHaveBeenCalledTimes(2);
    expect(m.stock).not.toHaveBeenCalled();
});

it('沒有確認視窗（觸價單觸發）：確認後不再重查', async () => {
    await placeQuickOrder(stock, 'Buy', 100, 1, { account, orderCond: 'MarginTrading', source: 'system' });
    expect(m.confirm).not.toHaveBeenCalled();
    expect(m.post).toHaveBeenCalledOnce();
    expect(m.sent).toBe(1);
});

it('查詢逾時當作無法確認：不擋', async () => {
    m.post.mockImplementation(async (_p: string, _b: unknown, o?: { timeoutMs?: number }) => {
        expect(o?.timeoutMs).toBeGreaterThan(0);
        throw new Error('timeout');
    });
    await placeQuickOrder(stock, 'Buy', 100, 1, { account, orderCond: 'MarginTrading' });
    expect(m.sent).toBe(1);
});

it('查詢期間換了伺服器：不送', async () => {
    m.post.mockImplementation(async () => { m.base = 'http://b.invalid'; return row(); });
    await expect(placeQuickOrder(stock, 'Buy', 100, 1, { account, orderCond: 'MarginTrading' })).rejects.toMatchObject({ mutationNotStarted: true });
    expect(m.stock).not.toHaveBeenCalled();
});

it('伺服器模式在點下去時固定（查詢之前）：查詢期間模式變了就不送', async () => {
    let same = true;
    m.post.mockImplementation(async () => { same = false; return row(); });
    await expect(placeQuickOrder(stock, 'Buy', 100, 1, { account, orderCond: 'MarginTrading', serverMode: Object.assign(() => same, { rebaseIfUnknown: () => undefined, snapshot: () => undefined, rebaseTo: () => undefined }) as never }))
        .rejects.toMatchObject({ mutationNotStarted: true });
    expect(m.sent).toBe(0);
});

it.each([
    ['融資買進', 'Buy', { orderCond: 'MarginTrading' as const }],
    ['現沖先賣', 'Sell', { daytradeShort: true }],
] as const)('%s：確認視窗開著跨過台北午夜，送出前擋下（新的一天要重新確認）', async (_n, action, opts) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T15:59:00Z')); // 23:59 台北
    m.onConfirm = () => { vi.setSystemTime(new Date('2026-12-17T16:01:00Z')); };
    await expect(placeQuickOrder(stock, action, 100, 1, { account, ...opts })).rejects.toMatchObject({ mutationNotStarted: true, message: expect.stringContaining('跨日') });
    expect(m.sent).toBe(0);
});
