import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ trades: vi.fn(), positions: vi.fn(), lines: vi.fn(), none: vi.fn(), info: {} as unknown }));
vi.mock('./shioaji', () => ({ fetchTrades: m.trades, fetchPositions: m.positions, fetchConditionLines: m.lines }));
vi.mock('./server-info-store', () => ({ knownServerInfo: () => m.info }));
vi.mock('./stream', () => ({ getStreamStatus: () => 'live', onStreamEvent: () => () => {}, subscribeStatusStore: () => () => {} }));
vi.mock('./broker-exit-lines', async original => ({ ...await original<typeof import('./broker-exit-lines')>(), knownNoExitLines: m.none }));

import type { BrokerExitLine, ConditionLinesResult } from './broker-exit-lines';
import { checkCloseConflict, CLOSE_CONFLICT_UNKNOWN, closeConflictText, mayHoldCloseQuantity } from './close-order-conflict';
import type { ExitTarget } from './exit-conflict';

const account = { account_type: 'F' as const, broker_id: 'B', account_id: 'A' };
const target: ExitTarget = { market: 'F', symbol: 'TMFA7', side: 'Sell', quantity: 1 };
const line = (over: Partial<BrokerExitLine> = {}): BrokerExitLine => ({
    id: 'g:0', guid: 'g', kind: 'stop', basis: '成交價', comparison: '<=', price: 100, combined: false,
    side: 'Sell', quantity: 1, unit: '口', session: 'regular', state: 'comparing', status: '洗價中(Y)', ...over,
});
const result = (conditions: BrokerExitLine[] = [], over: Partial<ConditionLinesResult> = {}): ConditionLinesResult =>
    ({ conditions, unreadable: 0, failed: [], fetched_at: '', ...over });
const long = (quantity: number, code = 'TMFA7') => [{ code, direction: 'Buy', quantity }];

beforeEach(() => {
    vi.clearAllMocks();
    m.info = { broker: 'fubon', mode: 'live' };
    m.none.mockReturnValue(false);
    m.trades.mockResolvedValue([]); m.positions.mockResolvedValue(long(1)); m.lines.mockResolvedValue(result([line()]));
});
afterEach(() => vi.useRealTimers());

describe('mayHoldCloseQuantity', () => {
    const fut = { security_type: 'FUT' } as const, stock = { security_type: 'STK' } as const;
    const rod = { action: 'Sell', priceType: 'LMT', orderType: 'ROD' } as const;
    it.each([
        ['期貨自動', fut, rod, true], ['期貨平倉', fut, { ...rod, ocType: 'Cover' }, true],
        ['期貨新倉', fut, { ...rod, ocType: 'New' }, false], ['期貨當沖', fut, { ...rod, ocType: 'DayTrade' }, false],
        ['市價', fut, { ...rod, priceType: 'MKT', orderType: 'IOC' }, false], ['限價 IOC', fut, { ...rod, orderType: 'IOC' }, false],
        ['現股賣', stock, rod, true], ['現股買', stock, { ...rod, action: 'Buy' }, false],
        ['融券賣', stock, { ...rod, orderCond: 'ShortSelling' }, false], ['現沖先賣', stock, { ...rod, daytradeShort: true }, false],
        ['選擇權', { security_type: 'OPT' } as const, rod, false],
    ] as const)('%s', (_, contract, order, expected) => expect(mayHoldCloseQuantity(contract, order)).toBe(expected));
    it.each([undefined, { broker: 'fubon', mode: 'paper' }, { broker: 'fubon', mode: 'demo' }, { broker: 'other', mode: 'live' }])('不適用的服務 %j 不查', info => {
        m.info = info;
        expect(mayHoldCloseQuantity(fut, rod)).toBe(false);
    });
});

describe('closeConflictText', () => {
    it('口數足夠就不提醒', () => {
        expect(closeConflictText(target, 2, 0, result([line()]))).toBeNull();
        expect(closeConflictText(target, 2, 1, result([line()]))).toContain('TMFA7 已有富邦停損 ≤100');
    });
    it('停損與停利取較大的一張，不加總', () => {
        const take = line({ id: 'h:0', guid: 'h', kind: 'take', comparison: '>=', price: 120 });
        expect(closeConflictText(target, 2, 0, result([line(), take]))).toBeNull();
        const text = closeConflictText(target, 1, 0, result([line(), take]));
        expect(text).toContain('停損 ≤100');
        expect(text).toContain('停利 ≥120');
    });
    it('相反方向的條件單無關；方向不明要算', () => {
        expect(closeConflictText(target, 1, 0, result([line({ side: 'Buy' })]))).toBeNull();
        expect(closeConflictText(target, 1, 0, result([line({ side: null })]))).not.toBeNull();
    });
    it('部位或委託查不到時，有條件單就提醒', () => {
        expect(closeConflictText(target, null, 0, result([line()]))).not.toBeNull();
        expect(closeConflictText(target, 9, null, result([line()]))).not.toBeNull();
        expect(closeConflictText(target, null, null, result())).toBeNull();
    });
    it('股票把張換成股再比', () => {
        const t: ExitTarget = { market: 'S', symbol: '2330', side: 'Sell', quantity: 1000 };
        expect(closeConflictText(t, 2000, 0, result([line({ unit: '張' })]))).toBeNull();
        expect(closeConflictText(t, 1999, 0, result([line({ unit: '張' })]))).not.toBeNull();
        expect(closeConflictText(t, 2000, 0, result([line({ unit: '股', quantity: 1000 })]))).toBeNull();
    });
    it('單盤失敗或有無法判讀的條件單，不能當成沒有', () => {
        expect(closeConflictText(target, 1, 0, result([], { failed: [{ session: 'afterhours', message: 'x' }] }))).toBe(CLOSE_CONFLICT_UNKNOWN);
        expect(closeConflictText(target, 1, 0, result([], { unreadable: 1 }))).toBe(CLOSE_CONFLICT_UNKNOWN);
    });
});

describe('checkCloseConflict', () => {
    it('沒有反向部位就是建倉：只查一次部位', async () => {
        for (const rows of [[], long(1, 'TMFB7'), [{ code: 'TMFA7', direction: 'Sell', quantity: 1 }]]) {
            m.positions.mockResolvedValue(rows);
            expect(await checkCloseConflict(account, target)).toBeNull();
        }
        expect(m.lines).not.toHaveBeenCalled();
        expect(m.trades).not.toHaveBeenCalled();
    });
    it('持有部位且條件單需要同一批口數時提醒', async () => {
        expect(await checkCloseConflict(account, target)).toContain('條件單觸發時富邦會拒絕出場');
        expect(m.lines).toHaveBeenCalledWith(account, 'TMFA7');
    });
    it('條件單查詢失敗回傳無法確認，不丟錯', async () => {
        m.lines.mockRejectedValue(new Error('x'));
        expect(await checkCloseConflict(account, target)).toBe(CLOSE_CONFLICT_UNKNOWN);
    });
    it('部位查不到仍查條件單', async () => {
        m.positions.mockRejectedValue(new Error('x'));
        expect(await checkCloseConflict(account, target)).toContain('富邦停損');
        m.lines.mockResolvedValue(result());
        expect(await checkCloseConflict(account, target)).toBeNull();
    });
    it('太久沒回應時不一直等', async () => {
        vi.useFakeTimers();
        m.positions.mockReturnValue(new Promise(() => {}));
        const check = checkCloseConflict(account, target);
        await vi.advanceTimersByTimeAsync(4000);
        expect(await check).toBe(CLOSE_CONFLICT_UNKNOWN);
    });
    it('只有免確認才信任圖表剛確認的「沒有條件單」', async () => {
        m.none.mockReturnValue(true);
        expect(await checkCloseConflict(account, target, { trustChart: true })).toBeNull();
        expect(m.positions).not.toHaveBeenCalled();
        expect(await checkCloseConflict(account, target)).not.toBeNull();
    });
});
