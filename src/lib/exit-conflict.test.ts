import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ trades: vi.fn(), positions: vi.fn() }));
vi.mock('./shioaji', () => ({ fetchTrades: m.trades, fetchPositions: m.positions }));

import { checkExitConflict, EXIT_CONFLICT_UNKNOWN, exitConflictText, pendingExitQuantity, type ExitTarget } from './exit-conflict';
import type { Trade } from './types/order';

const account = { account_type: 'F' as const, broker_id: 'B', account_id: 'A' };
const target: ExitTarget = { market: 'F', symbol: 'TMFA7', side: 'Buy', quantity: 2 };
function trade(order: Record<string, unknown> = {}, status: Record<string, unknown> = {}, code = 'TMFA7'): Trade {
    return {
        contract: { code, security_type: 'FUT' }, order: { action: 'Buy', octype: 'Cover', order_lot: 'Common', ...order },
        status: { status: 'Submitted', order_quantity: 2, deal_quantity: 0, cancel_quantity: 0, ...status },
    } as unknown as Trade;
}
const short = (quantity: number) => [{ code: 'TMFA7', direction: 'Sell', quantity }];

beforeEach(() => { vi.clearAllMocks(); m.trades.mockResolvedValue([]); m.positions.mockResolvedValue(short(2)); });
afterEach(() => vi.useRealTimers());

describe('pendingExitQuantity', () => {
    it('counts the open part of working closes on the same contract and side', () => {
        expect(pendingExitQuantity([trade(), trade({ octype: 'Auto' }, { status: 'PartFilled', order_quantity: 3, deal_quantity: 1, cancel_quantity: 1 })], target)).toBe(3);
    });
    it.each([
        ['other side', trade({ action: 'Sell' })], ['new position', trade({ octype: 'New' })], ['other month', trade({}, {}, 'TMFB7')],
        ...['Filled', 'Cancelled', 'Failed'].map(status => [status, trade({}, { status })] as const),
    ] as const)('ignores %s', (_, row) => expect(pendingExitQuantity([row], target)).toBe(0));
    it('counts stocks in shares, round and odd lots together', () => {
        const stock = { market: 'S', symbol: '2330', side: 'Sell' } as const;
        const row = (lot: string, quantity: number) => trade({ action: 'Sell', octype: undefined, order_lot: lot }, { order_quantity: quantity }, '2330');
        expect(pendingExitQuantity([row('Common', 1), row('IntradayOdd', 50)], stock)).toBe(1050);
    });
});

describe('exitConflictText', () => {
    it('stays quiet when enough of the position is left', () => {
        expect(exitConflictText(0, 0, target)).toBeNull();
        expect(exitConflictText(2, 4, target)).toBeNull();
        expect(exitConflictText(2, 3, target)).toContain('2 口買進掛單');
    });
    it('names stock quantities in 張 or 股', () => {
        const stock: ExitTarget = { market: 'S', symbol: '2330', side: 'Sell', quantity: 1 };
        expect(exitConflictText(1000, 1000, stock)).toContain('1 張賣出掛單');
        expect(exitConflictText(1050, 1000, stock)).toContain('1050 股賣出掛單');
        expect(exitConflictText(1000, 2000, stock)).toBeNull();
    });
});

describe('checkExitConflict', () => {
    it('reads the positions only when something is pending', async () => {
        expect(await checkExitConflict(account, target)).toBeNull();
        expect(m.trades).toHaveBeenCalledWith('F', { broker_id: 'B', account_id: 'A' });
        expect(m.positions).not.toHaveBeenCalled();
    });
    it('warns when a pending close holds the whole position', async () => {
        m.trades.mockResolvedValue([trade()]);
        expect(await checkExitConflict(account, target)).toContain('TMFA7 已有 2 口買進掛單');
    });
    it('warns on a pending close when the positions cannot be read', async () => {
        m.trades.mockResolvedValue([trade()]);
        m.positions.mockRejectedValue(new Error('x'));
        expect(await checkExitConflict(account, target)).toContain('2 口');
    });
    it('says so when the orders cannot be read', async () => {
        m.trades.mockRejectedValue(new Error('x'));
        expect(await checkExitConflict(account, target)).toBe(EXIT_CONFLICT_UNKNOWN);
    });
    it('does not hold a stop back when the broker does not answer', async () => {
        vi.useFakeTimers();
        m.trades.mockReturnValue(new Promise(() => {}));
        const result = checkExitConflict(account, target);
        await vi.advanceTimersByTimeAsync(6000);
        expect(await result).toBe(EXIT_CONFLICT_UNKNOWN);
    });
});
