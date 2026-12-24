import { expect, it, vi } from 'vitest';
import { displayFunds, equityBasis } from './display-funds';
import type { Account, AccountFunds, AccountedPosition, Margin } from './types/portfolio';

vi.mock('./contracts-cache', () => ({ getCachedContract: (code: string) => ({
    TMFL6: { code, security_type: 'FUT', currency: 'TWD' },
    TXFL6: { code, security_type: 'FUT', currency: 'NTD' },
    GDFL6: { code, security_type: 'FUT', currency: 'USD' },
    TXO28000L6: { code, security_type: 'OPT', currency: 'TWD' },
} as Record<string, unknown>)[code] }));

const account = { broker_id: 'LOCAL', account_type: 'F', account_id: 'PAPER-F' } as Account;
const strategy = { ...account, account_id: 'PAPER-AUTO-F' };
const row: AccountFunds = { account, updatedAt: 100,
    margin: { today_balance: 999900, equity: 999920, future_open_position: 20 } as Margin };
const position: AccountedPosition = { account, id: 1, code: 'TMFL6', direction: 'Buy',
    price: 37400, last_price: 37410, quantity: 1, pnl: 100, markedAt: 101 };

it('replaces the old open P&L once, keeping separate manual and strategy equity', () => {
    const positions = [position, { ...position, account: strategy, pnl: -70 }];
    expect(displayFunds(row, positions).margin).toMatchObject({
        equity: 1000000, equity_amount: 1000000, available_margin: 1000000, future_open_position: 100,
    });
    expect(displayFunds({ ...row, account: strategy }, positions).margin?.equity).toBe(999830);
    expect(row.margin?.equity).toBe(999920);
});

it('keeps snapshots for broker funds without a basis, errors, stale marks and empty accounts', () => {
    expect(displayFunds(row, [])).toBe(row);
    expect(displayFunds(row, [{ ...position, markedAt: 99 }])).toBe(row);
    const broker = { ...account, broker_id: 'FUBON' };
    const live = { ...row, account: broker };
    expect(displayFunds(live, [{ ...position, account: broker }])).toBe(live);
    const failed = { ...row, error: 'offline' };
    expect(displayFunds(failed, [position])).toBe(failed);
});

const live = { ...account, broker_id: '15000', account_id: '1234567' };
const at = (pnl: number, more: Partial<AccountedPosition> = {}) => ({ ...position, account: live, pnl, ...more }) as AccountedPosition;
const read = (positions: AccountedPosition[]): AccountFunds => ({ account: live, updatedAt: 100, equityBasis: equityBasis(positions, live),
    margin: { today_balance: 501500, equity: 500300, equity_amount: 500300, future_open_position: -2200, available_margin: 40000 } as Margin });

it('moves broker equity by the open P&L change since it was read, leaving margin figures as read', () => {
    const row = read([at(-2200)]);
    expect(displayFunds(row, [at(-2000)]).margin).toMatchObject({ equity: 500500, equity_amount: 500500, available_margin: 40000 });
    expect(displayFunds(row, [at(-2500)]).margin?.equity).toBe(500000);
    expect(row.margin?.equity).toBe(500300);
});

it('treats NTD as TWD', () => {
    const txf = (pnl: number) => at(pnl, { code: 'TXFL6' });
    expect(displayFunds(read([txf(0)]), [txf(200)]).margin?.equity).toBe(500500);
});

it('keeps estimating broker equity during a refresh, while paper waits for its new cash', () => {
    expect(displayFunds(read([at(-2200)]), [at(-2000)], true).margin?.equity).toBe(500500);
    expect(displayFunds(row, [position], true)).toBe(row);
});

it('ignores other accounts, options and non-TWD futures', () => {
    const option = (pnl: number) => at(pnl, { code: 'TXO28000L6' });
    const gold = (pnl: number) => at(pnl, { code: 'GDFL6' });
    const row = read([at(-2200), option(0), gold(0)]);
    expect(displayFunds(row, [at(-2100), option(5000), gold(70), { ...position, pnl: 9999 }]).margin?.equity).toBe(500400);
    const onlyOption = read([option(0)]);
    expect(displayFunds(onlyOption, [option(5000)])).toBe(onlyOption);
});

it('merges split rows of one holding but keeps the broker figure once holdings differ', () => {
    const row = read([at(-600), at(-600)]);
    expect(displayFunds(row, [at(-1000, { quantity: 2 })]).margin?.equity).toBe(500500);
    for (const now of [
        [at(-500)], // part closed
        [at(-600), at(-600), at(0, { price: 37500 })], // added at another price
        [at(0, { quantity: 2, price: 37500 })], // closed and reopened
        [at(0, { quantity: 2, direction: 'Sell' })], // reversed
    ]) expect(displayFunds(row, now)).toBe(row);
});

it('keeps the zero equity a simulated broker account answers with', () => {
    const row = read([at(0)]);
    row.margin!.equity = 0;
    expect(displayFunds(row, [at(500)])).toBe(row);
});
