// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BottomDock } from './bottom-dock';

const state = vi.hoisted(() => ({
    info: {} as Record<string, unknown>,
    funds: [] as unknown[],
    accounts: [] as unknown[],
    openOrders: null as null | (() => void),
    queries: [] as Record<string, unknown>[],
}));
const fut = (id: string) => ({ account_type: 'F', broker_id: 'LOCAL', account_id: id, signed: true, person_id: '', username: '' });
const stk = (id: string) => ({ ...fut(id), account_type: 'S' });
const funds = (id: string) => ({ account: fut(id), margin: { equity: 1_000_000, initial_margin: 0, risk_indicator: 0 } });

vi.mock('./bottom-dock-positions', () => ({ PositionsPane: () => <div>本機持倉內容</div> }));
vi.mock('./bottom-dock-orders', () => ({ OrdersPane: () => <div>本機委託內容</div> }));
vi.mock('./bottom-dock-account', () => ({ AccountPane: () => <div>本機資金內容</div> }));
const pnlProps = vi.hoisted(() => ({ current: null as null | { range: { start: string; end: string }; onRange: (r: { start: string; end: string }) => void } }));
const pnlRange = () => pnlProps.current;
vi.mock('./pnl-panel', () => ({
    defaultPnlRange: () => ({ start: '2026-11-17', end: '2026-12-17' }),
    PnlPanel: (props: NonNullable<typeof pnlProps.current>) => { pnlProps.current = props; return <div>本機損益內容</div>; },
}));
vi.mock('../lib/paper-display-funds', () => ({ paperDisplayFunds: (row: unknown) => row }));
vi.mock('../lib/dock-events', () => ({ useOpenOrdersTabRequest: (fn: () => void) => { state.openOrders = fn; } }));
vi.mock('../hooks/use-stream', () => ({ useStreamStatus: () => 'live' }));
vi.mock('../lib/trading-state', () => ({
    RECONCILE_REASON_LABELS: {},
    refreshTradingState: () => Promise.resolve(),
    useTradingState: () => {
        const q = { updatedAt: 1, error: null, needsReconcile: false, reasons: [] };
        return { loading: false, funds: state.funds, queries: { positions: q, orders: q, account: q } };
    },
}));
vi.mock('../lib/account-store', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/account-store')>(),
    ensureAccounts: () => {},
    useAccounts: () => ({ accounts: state.accounts, selectedStock: null, selectedFutures: state.accounts[0] ?? null }),
}));
vi.mock('../lib/server-info-store', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/server-info-store')>(),
    useServerInfo: () => state.info,
}));
vi.mock('../lib/native-panels', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/native-panels')>(),
    fetchNativeAccounts: () => Promise.resolve([
        { account_type: 'F', broker_id: '15000', account_id: '111111' },
        { account_type: 'S', broker_id: '96000', account_id: '222222' },
    ]),
    fetchNativeAttempts: () => Promise.resolve([]),
    queryNative: (body: Record<string, unknown>) => {
        state.queries.push(body);
        return Promise.resolve({ operation: body.operation, source: 'fubon', fetched_at: 'now', columns: [], rows: [], detail_keys: [], summary: {}, summary_labels: {}, metadata: {}, note: '' });
    },
}));

beforeEach(() => {
    localStorage.clear();
    state.info = { broker: 'fubon', native_panel_api: 1, mode: 'paper', connected: true, instance_id: 'test' };
    state.accounts = [fut('PAPER-F')];
    state.funds = [funds('PAPER-F')];
    state.queries = [];
    pnlProps.current = null;
});
afterEach(cleanup);

const show = () => render(<BottomDock positions={[]} trades={[]} onTradesChanged={() => {}} onSelectCode={() => {}} />);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const items = () => within(screen.getByRole('group', { name: '查詢項目' })).getAllByRole('button').map(b => b.textContent);
const both = () => { state.accounts = [fut('PAPER-F'), stk('PAPER-S')]; };

it('預設看本機即時資料，四個分頁；右上角沒有來源切換', () => {
    show();
    expect(screen.queryByRole('group', { name: '資料來源' })).toBeNull();
    expect(screen.getByRole('button', { name: '即時' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('本機持倉內容')).toBeTruthy();
    click(/^委託／成交/);
    expect(screen.getByText('本機委託內容')).toBeTruthy();
    click('資金');
    expect(screen.getByText('本機資金內容')).toBeTruthy();
    click('損益');
    expect(screen.getByText('本機損益內容')).toBeTruthy();
});

it.each([
    ['持倉', ['即時', '期貨持倉', '證券持倉']],
    ['委託／成交', ['即時', '期貨今日委託', '期貨成交明細', '證券今日委託', '證券成交明細']],
    ['資金', ['即時', '期權權益', '交割明細', '信用維持率']],
    ['損益', ['即時', '期權配對損益', '期權平倉紀錄', '證券已實現']],
])('全部市場・%s 的項目列', (tab, expected) => {
    both();
    show();
    click(new RegExp(`^${tab}`));
    expect(items()).toEqual(expected);
});

it.each([
    ['期貨', '損益', ['即時', '期權配對損益', '期權平倉紀錄']],
    ['證券', '損益', ['即時', '證券已實現']],
    ['證券', '資金', ['即時', '交割明細', '信用維持率']],
])('市場篩選 %s・%s 只列該市場的券商項目', (market, tab, expected) => {
    both();
    show();
    click(market);
    click(new RegExp(`^${tab}`));
    expect(items()).toEqual(expected);
});

it('只有期貨帳戶時不列證券的券商項目', () => {
    show();
    expect(items()).toEqual(['即時', '期貨持倉']);
});

it.each([
    ['持倉', '期貨持倉', 'broker_positions', 'F'],
    ['持倉', '證券持倉', 'broker_positions', 'S'],
    ['委託／成交', '期貨今日委託', 'today_orders', 'F'],
    ['委託／成交', '證券今日委託', 'today_orders', 'S'],
])('%s・%s 查詢 %s 並使用 %s 帳戶', async (tab, item, operation, type) => {
    both();
    show();
    click(new RegExp(`^${tab}`));
    click(item);
    expect(screen.queryByText(/本機.*內容/)).toBeNull();
    await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>('券商查詢帳戶').value).toBe('0'));
    click('查詢資料');
    await waitFor(() => expect(state.queries).toHaveLength(1));
    expect(state.queries[0]).toMatchObject({ operation, account: { account_type: type } });
    await act(async () => {});
});

it('日期區間在損益的項目之間共用，含本機即時', () => {
    both();
    show();
    click('損益');
    expect(pnlRange()).toBeTruthy();
    pnlRange()!.onRange({ start: '2026-12-01', end: '2026-12-10' });
    click('期權平倉紀錄');
    expect(screen.getByLabelText<HTMLInputElement>('開始日期').value).toBe('2026-12-01');
    fireEvent.change(screen.getByLabelText('結束日期'), { target: { value: '2026-12-12' } });
    click('證券已實現');
    expect(screen.getByLabelText<HTMLInputElement>('結束日期').value).toBe('2026-12-12');
    click('即時');
    expect(pnlRange()!.range).toEqual({ start: '2026-12-01', end: '2026-12-12' });
});

it('期貨成交明細不用選日盤夜盤，查詢不帶盤別', async () => {
    show();
    click(/^委託／成交/);
    click('期貨成交明細');
    expect(screen.queryByLabelText('盤別')).toBeNull();
    await waitFor(() => expect(screen.getByLabelText<HTMLSelectElement>('券商查詢帳戶').value).toBe('0'));
    click('查詢資料');
    await waitFor(() => expect(state.queries).toHaveLength(1));
    expect(state.queries[0]).toMatchObject({ operation: 'filled_history' });
    expect(state.queries[0]).not.toHaveProperty('session');
    await act(async () => {});
});

it('選券商項目時標明是真實帳戶查詢，且不顯示模擬權益與帳戶範圍', () => {
    show();
    expect(screen.getByText('期貨權益')).toBeTruthy();
    click('期貨持倉');
    expect(screen.getByText('富邦券商帳戶 · 唯讀查詢')).toBeTruthy();
    expect(screen.queryByText('期貨權益')).toBeNull();
    expect(screen.queryByTitle('帳戶範圍（選個別帳戶會同步下單面板）')).toBeNull();
});

it('非富邦服務沒有券商項目，也不顯示項目列', () => {
    state.info = { broker: 'shioaji' };
    show();
    expect(screen.queryByRole('group', { name: '查詢項目' })).toBeNull();
    expect(screen.getByText('本機持倉內容')).toBeTruthy();
});

it('live 模式的損益分頁沒有即時，直接看券商項目', () => {
    state.info = { ...state.info, mode: 'live' };
    show();
    click('損益');
    expect(screen.queryByText('本機損益內容')).toBeNull();
    expect(items()).toEqual(['期權配對損益', '期權平倉紀錄']);
    expect(screen.getByRole('button', { name: '期權配對損益' }).getAttribute('aria-pressed')).toBe('true');
});

it('「開啟委託查詢」會回到本機即時委託', () => {
    show();
    click(/^委託／成交/);
    click('期貨今日委託');
    act(() => state.openOrders!());
    expect(screen.getByText('本機委託內容')).toBeTruthy();
});

it('全部帳戶時期貨權益加總所有期貨帳戶並標明', () => {
    state.accounts = [fut('PAPER-F'), fut('PAPER-AUTO-F')];
    state.funds = [funds('PAPER-F'), funds('PAPER-AUTO-F')];
    show();
    expect(screen.getByText('期貨權益（2 個帳戶合計）')).toBeTruthy();
    expect(screen.getByText(/2,000,000/)).toBeTruthy();
});

it('只有期貨帳戶時不顯示市場篩選，舊的證券篩選偏好也不會把清單篩空', () => {
    localStorage.setItem('sj-pro-dock-market', 'S');
    show();
    expect(screen.queryByRole('group', { name: '市場篩選' })).toBeNull();
    expect(screen.getByText('期貨權益')).toBeTruthy();
});

it('多帳戶時「分帳戶」併進帳戶選單；單帳戶時沒有這個選項', () => {
    show();
    expect(screen.queryByText('全部帳戶（合併）')).toBeNull();
    cleanup();
    state.accounts = [fut('PAPER-F'), fut('PAPER-AUTO-F')];
    state.funds = [funds('PAPER-F'), funds('PAPER-AUTO-F')];
    show();
    expect(screen.queryByRole('button', { name: '分帳戶' })).toBeNull();
    expect(screen.getAllByText('全部帳戶（合併）').length).toBeGreaterThan(0);
});

it('模擬帳戶沒有保證金時不顯示風險指標', () => {
    show();
    expect(screen.queryByText('風險指標')).toBeNull();
});

it('狀態只顯示燈號與時間，細節在 tooltip', () => {
    show();
    const status = screen.getAllByRole('status').find(el => el.getAttribute('title')?.includes('查詢'))!;
    expect(status.textContent).not.toContain('即時估算');
    expect(status.getAttribute('title')).toContain('串流已連線');
});

it('持倉計數跟清單一致：同一部位拆成兩筆只算一列', () => {
    const p = (id: number) => ({ id, code: 'TMFA7', direction: 'Sell' as const, quantity: 1, price: 1, last_price: 1, pnl: 0, account: fut('PAPER-F') });
    render(<BottomDock positions={[p(1), p(2)]} trades={[]} onTradesChanged={() => {}} onSelectCode={() => {}} />);
    expect(screen.getByRole('button', { name: /^持倉/ }).textContent).toMatch(/\[1\+?\]/);
});
