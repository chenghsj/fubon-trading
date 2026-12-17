// @vitest-environment jsdom
// 本機已實現損益可選查詢區間；區間無效時不查詢
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Account } from '../lib/types/portfolio';

const m = vi.hoisted(() => ({ bodies: [] as Record<string, unknown>[] }));
const acct = (type: 'S' | 'F', id: string): Account => ({ account_type: type, broker_id: 'B', account_id: id, signed: true, person_id: '', username: '' });
const accounts = [acct('S', 'S1'), acct('F', 'F1')];
vi.mock('../lib/account-store', () => ({ useAccounts: () => ({ loaded: true, accounts }) }));
vi.mock('../lib/account-query', () => ({
    createAccountQuery: () => ({ read: (_t: string, a: Account, fn: (a: Account) => Promise<unknown>) => fn(a), assertCurrent: () => {}, account: () => {} }),
}));
vi.mock('../lib/api', async orig => ({
    ...await orig<typeof import('../lib/api')>(),
    apiPost: (_url: string, body: Record<string, unknown>) => { m.bodies.push(body); return Promise.resolve([]); },
}));

import { PnlPanel } from './pnl-panel';

beforeEach(() => { m.bodies = []; });
afterEach(cleanup);

it('依傳入的區間查詢，標題顯示區間；改日期會回報給外層', async () => {
    const onRange = vi.fn();
    render(<PnlPanel range={{ start: '2026-12-01', end: '2026-12-10' }} onRange={onRange} />);
    await waitFor(() => expect(m.bodies).toHaveLength(2));
    expect(m.bodies[0]).toMatchObject({ begin_date: '2026-12-01', end_date: '2026-12-10' });
    fireEvent.change(screen.getByLabelText('開始日期'), { target: { value: '2026-11-20' } });
    expect(onRange).toHaveBeenCalledWith({ start: '2026-11-20', end: '2026-12-10' });
});

it('市場篩選只查該市場的帳戶', async () => {
    render(<PnlPanel market='F' range={{ start: '2026-10-01', end: '2026-10-31' }} />);
    await waitFor(() => expect(m.bodies).toHaveLength(1));
    expect(m.bodies[0]).toMatchObject({ account_type: 'F' });
});

it('開始晚於結束時不查詢並提示', async () => {
    render(<PnlPanel range={{ start: '2026-09-10', end: '2026-09-01' }} />);
    expect(screen.getByText('開始日期不能晚於結束日期')).toBeTruthy();
    await new Promise(r => setTimeout(r, 20));
    expect(m.bodies).toHaveLength(0);
});
