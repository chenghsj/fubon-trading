// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BottomDock } from './bottom-dock';
import type { AccountedPosition } from '../lib/types/portfolio';

const account = { account_type: 'F', broker_id: '15000', account_id: '1234567', signed: true, person_id: '', username: '' };
vi.mock('./bottom-dock-positions', () => ({ PositionsPane: () => null }));
vi.mock('../hooks/use-stream', () => ({ useStreamStatus: () => 'live' }));
vi.mock('../lib/contracts-cache', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/contracts-cache')>(),
    getCachedContract: (code: string) => ({ code, security_type: 'FUT', currency: 'TWD' }),
}));
vi.mock('../lib/trading-state', () => ({
    RECONCILE_REASON_LABELS: {},
    refreshTradingState: () => Promise.resolve(),
    useTradingState: () => {
        const q = { updatedAt: 1, error: null, needsReconcile: false, reasons: [] };
        return { loading: false, queries: { positions: q, orders: q, account: q }, funds: [{ account, updatedAt: 100,
            margin: { equity: 500_300, equity_amount: 500_300, initial_margin: 0, risk_indicator: 0 },
            equityBasis: [{ code: 'TMFL6', direction: 'Buy', price: 37500, quantity: 1, pnl: -2200 }] }] };
    },
}));
vi.mock('../lib/account-store', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/account-store')>(),
    ensureAccounts: () => {},
    useAccounts: () => ({ accounts: [account], selectedStock: null, selectedFutures: account }),
}));
vi.mock('../lib/server-info-store', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/server-info-store')>(),
    useServerInfo: () => ({ broker: 'fubon', native_panel_api: 1, mode: 'live', connected: true }),
}));
afterEach(cleanup);

it('正式帳戶的期貨權益跟著行情變動，並標明是估算', () => {
    const dock = (pnl: number, markedAt?: number) => <BottomDock trades={[]} onTradesChanged={() => {}} onSelectCode={() => {}}
        positions={[{ account, id: 1, code: 'TMFL6', direction: 'Buy', quantity: 1, price: 37500, last_price: 37280, pnl, markedAt } as AccountedPosition]} />;
    const { rerender } = render(dock(-2200));
    expect(screen.getByText('期貨權益')).toBeTruthy();
    expect(screen.getByText(/500,300/)).toBeTruthy();
    rerender(dock(-2000, 200));
    expect(screen.getByText('期貨權益（估）')).toBeTruthy();
    expect(screen.getByText(/500,500/)).toBeTruthy();
    rerender(dock(-2700, 300));
    expect(screen.getByText(/499,800/)).toBeTruthy();
});
