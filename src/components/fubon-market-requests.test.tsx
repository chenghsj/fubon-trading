// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MarketBar } from './market-bar';
import { TickTape } from './tick-tape';

const mocks = vi.hoisted(() => ({ ticks: vi.fn(), contract: vi.fn() }));
vi.mock('../lib/fubon-session', () => ({ fubonBridgeInstance: () => 'paper-bridge' }));
vi.mock('../lib/header-items', () => ({ useHeaderItems: () => ({ marketIndex: true, marketBasis: true }) }));
vi.mock('../lib/contracts-cache', () => ({ ensureContract: mocks.contract }));
vi.mock('../hooks/use-stream', () => ({ useQuote: () => undefined }));
vi.mock('../hooks/use-query', () => ({ useQuery: (load: () => void) => { load(); return {}; } }));
vi.mock('../lib/shioaji', () => ({ fetchLastTicks: mocks.ticks, fetchSnapshots: vi.fn() }));
vi.mock('../lib/stream', () => ({ onAnyTick: () => () => {} }));
vi.mock('../lib/quote-ownership', () => ({ retainQuote: () => () => {} }));
vi.mock('../lib/market-session', () => ({ useMarketSessionVersion: () => 0 }));

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
});

it('does not request the unsupported index for Fubon header chips', () => {
    render(<MarketBar />);
    expect(mocks.contract).not.toHaveBeenCalled();
});

it.each([
    ['10:40', undefined],
    ['01:00', undefined],
    ['15:00', '2026-12-16'],
])('preloads futures trades at %s Taipei without an extra date probe', async (time, nextDate) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(`2026-12-15T${time}:00+08:00`));
    mocks.ticks.mockResolvedValue({ datetime: ['2026-12-15T10:40:01'], close: [100], volume: [1], tick_type: [1] });
    render(<TickTape contract={{ code: 'TMFR1', security_type: 'FUT', target_code: null, exchange: 'TAIFEX' }} />);
    await screen.findByText('10:40:01.000000');
    expect(mocks.ticks).toHaveBeenCalledTimes(1);
    expect(mocks.ticks.mock.calls[0]?.[2]).toBe(nextDate);
});
