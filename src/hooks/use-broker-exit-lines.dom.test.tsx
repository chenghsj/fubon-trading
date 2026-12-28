// @vitest-environment jsdom
import { cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ContractBase } from '../lib/types/contract';
import type { Account } from '../lib/types/portfolio';

const m = vi.hoisted(() => ({ fetch: vi.fn(), info: {} as Record<string, unknown> }));
vi.mock('../lib/shioaji', () => ({ fetchConditionLines: m.fetch, cancelOrder: vi.fn() }));
vi.mock('../lib/server-info-store', async original => ({ ...await original<typeof import('../lib/server-info-store')>(), useServerInfo: () => m.info }));

import { ChartOrderList } from '../components/candle-chart-order-list';
import { useBrokerExitPriceLines, type ExitLineHandle } from './use-chart-price-lines';
import { useBrokerExitLines } from './use-broker-exit-lines';

const fut = { code: 'TMFR1', target_code: 'TMFL6', security_type: 'FUT', exchange: 'TAIFEX' } as ContractBase;
const account = { account_type: 'F', broker_id: 'B', account_id: '1' } as Account;
const line = { id: 'G:0', guid: 'G', kind: 'stop', basis: '成交價', comparison: '<=', price: 22280, combined: false, side: 'Sell', quantity: 2, unit: '口', session: 'regular', state: 'comparing', status: '洗價中(Y)' } as const;

beforeEach(() => {
    m.fetch.mockReset().mockResolvedValue({ conditions: [line], unreadable: 0, failed: [], fetched_at: '' });
    m.info = { broker: 'fubon', mode: 'live', instance_id: 'i' };
});
afterEach(cleanup);

it('asks for the actual contract month and lists what it found', async () => {
    const { result } = renderHook(() => useBrokerExitLines(fut, account, false));
    await waitFor(() => expect(result.current?.view.result?.conditions).toHaveLength(1));
    expect(m.fetch).toHaveBeenCalledWith(account, 'TMFL6');
    render(<ChartOrderList hint={null} workingOrders={[]} triggers={[]} brokerExits={result.current} onOrdersChangedRef={{ current: undefined }} />);
    screen.getByText('富邦停損 ≤22,280 賣2口 日盤');
    // 唯讀：只有重新查詢，沒有取消
    expect(screen.getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual(['重新查詢富邦條件單']);
});

it.each([
    ['paper', { broker: 'fubon', mode: 'paper' }, fut, false],
    ['demo', { broker: 'fubon', mode: 'demo' }, fut, false],
    ['another broker', { mode: 'live' }, fut, false],
    ['unknown mode', undefined, fut, false],
    ['a combo', { broker: 'fubon', mode: 'live' }, fut, true],
    ['an index', { broker: 'fubon', mode: 'live' }, { ...fut, security_type: 'IND' } as ContractBase, false],
])('does not ask for %s', (_name, info, contract, combo) => {
    m.info = info as Record<string, unknown>;
    expect(renderHook(() => useBrokerExitLines(contract, account, combo)).result.current).toBeNull();
    expect(m.fetch).not.toHaveBeenCalled();
});

it('without an account it says nothing was asked, not none and not a failure', () => {
    const { result } = renderHook(() => useBrokerExitLines(fut, undefined, false));
    render(<ChartOrderList hint={null} workingOrders={[]} triggers={[]} brokerExits={result.current} onOrdersChangedRef={{ current: undefined }} />);
    expect(screen.getByRole('status').textContent).toBe('富邦條件單：未查詢（沒有可用的下單帳號）');
    expect(m.fetch).not.toHaveBeenCalled();
});

it('losing the service turns shown lines into unknown; paper stays silent', async () => {
    const { result, rerender } = renderHook(() => useBrokerExitLines(fut, account, false));
    await waitFor(() => expect(result.current?.view.result).not.toBeNull());
    m.info = undefined as never; rerender();
    expect(result.current?.view).toMatchObject({ result: null, error: expect.any(String) });
    m.info = { broker: 'fubon', mode: 'paper' }; rerender();
    expect(result.current).toBeNull();
    m.info = undefined as never; rerender();
    expect(result.current).toBeNull();
});

const draw = (lines: object[], orderLineLock = false) => {
    const series = { createPriceLine: vi.fn((o: object) => o), removePriceLine: vi.fn() };
    const handlesRef = { current: [] as readonly ExitLineHandle[] };
    const hook = renderHook(() => useBrokerExitPriceLines({ seriesRef: { current: series as never }, lines: lines as never, themeKey: 't', contract: fut, colors: { crosshair: '#fff' } as never, handlesRef, orderLineLock }));
    return { series, handlesRef, ...hook };
};

it('draws one line per condition and removes them', () => {
    const { series, handlesRef, unmount } = draw([line]);
    expect(series.createPriceLine).toHaveBeenCalledWith(expect.objectContaining({ price: 22280, title: '富邦停損 ≤ 賣2口 日盤' }));
    // 後端沒說可以照原樣重建：只畫線，不能拖
    expect(handlesRef.current).toEqual([]);
    unmount();
    expect(series.removePriceLine).toHaveBeenCalledTimes(1);
});

it('marks the lines that can be dragged and hands them to the drag hook', () => {
    const fixed = { ...line, id: 'H:0', guid: 'H', price: 22300 };
    const { series, handlesRef, unmount } = draw([{ ...line, adjustable: true }, fixed]);
    expect(series.createPriceLine.mock.calls.map(([o]) => (o as { title: string }).title)).toEqual(['富邦停損 ≤ 賣2口 日盤 ⠿', '富邦停損 ≤ 賣2口 日盤']);
    expect(handlesRef.current.map(h => [h.exit.guid, (h.line as unknown as { price: number }).price])).toEqual([['G', 22280]]);
    unmount();
    expect(handlesRef.current).toEqual([]);
});

it('防拖 leaves every condition line fixed', () => {
    const { series, handlesRef } = draw([{ ...line, adjustable: true }], true);
    expect(series.createPriceLine).toHaveBeenCalledWith(expect.objectContaining({ title: '富邦停損 ≤ 賣2口 日盤' }));
    expect(handlesRef.current).toEqual([]);
});
