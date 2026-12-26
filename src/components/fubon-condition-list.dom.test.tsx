// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FubonApiPanel } from './fubon-api-panel';
import type { ConditionRecord } from '../lib/condition-list';

const mocks = vi.hoisted(() => ({
    accounts: vi.fn(), post: vi.fn(), submit: vi.fn(), query: vi.fn(), attempts: vi.fn(),
    info: { broker: 'fubon', native_panel_api: 1, mode: 'live', connected: true, instance_id: 'test', session: 'regular' } as Record<string, unknown>,
    selected: { selectedStock: null, selectedFutures: null } as Record<string, unknown>,
    stream: new Map<string, (raw: string) => void>(),
}));
vi.mock('../lib/native-panels', async original => ({
    ...await original<typeof import('../lib/native-panels')>(),
    fetchNativeAccounts: mocks.accounts, submitNativeAction: mocks.submit, queryNative: mocks.query, fetchNativeAttempts: mocks.attempts,
}));
vi.mock('../lib/fubon-api-detail', async original => ({ ...await original<typeof import('../lib/fubon-api-detail')>(), fubonPost: mocks.post }));
vi.mock('../lib/server-info-store', async original => ({ ...await original<typeof import('../lib/server-info-store')>(), useServerInfo: () => mocks.info }));
vi.mock('../lib/account-store', async original => ({ ...await original<typeof import('../lib/account-store')>(), useAccounts: () => mocks.selected, ensureAccounts: () => {} }));
vi.mock('../lib/stream', async original => ({
    ...await original<typeof import('../lib/stream')>(),
    onStreamEvent: (name: string, listener: (raw: string) => void) => { mocks.stream.set(name, listener); return () => mocks.stream.delete(name); },
}));

const account = (type: 'S' | 'F', id: string) => ({ account_type: type, broker_id: '15000', account_id: id, label: '', environment: 'production-readonly' });
const record = (guid: string, extra: Partial<ConditionRecord> = {}): ConditionRecord => ({
    guid, state: 'comparing', status: '洗價中(Y)', side: 'Sell', side_text: '賣', action: '平倉',
    triggers: [{ on: guid, basis: '成交價', comparison: '<=', price: 20000 }], content: '', price_text: '市價(IOC)', quantity: 1, unit: '口', volume_text: '1口', filled: 0,
    start: '2026/11/10', end: '2026/11/17', error: '', session: 'regular', query_session: 'regular', trail: false, type: '', symbol: 'TMF202611', name: guid,
    created: '2026-11-10 09:00:00', attached: [], active: true, ...extra,
});
const reply = (records: ConditionRecord[], failed: unknown[] = []) => ({ records, failed, fetched_at: '2026-11-10T10:00:00+08:00' });
let lists: Record<string, unknown>;
const items = () => within(screen.getByRole('list', { name: '條件單清單' })).queryAllByRole('listitem');
const show = async () => { render(<FubonApiPanel type='fuboncondition' />); await waitFor(() => expect(screen.getByRole('button', { name: /^重查/ })).toHaveProperty('disabled', false)); };

beforeEach(() => {
    for (const mock of [mocks.accounts, mocks.post, mocks.submit, mocks.query, mocks.attempts]) mock.mockReset();
    mocks.info.mode = 'live';
    Object.assign(mocks.selected, { selectedStock: null, selectedFutures: null });
    mocks.accounts.mockResolvedValue([account('F', '111111'), account('S', '222222')]);
    mocks.attempts.mockResolvedValue([]);
    lists = { F: reply([record('日盤單'), record('夜盤單', { session: 'afterhours', query_session: 'afterhours' })]), S: reply([]) };
    mocks.post.mockImplementation((_path: string, body: { account_type: string }) => {
        const answer = lists[body.account_type];
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    });
});
afterEach(cleanup);

it('打開面板就列出期貨與股票帳戶的條件單並標明盤別', async () => {
    lists.S = reply([record('台積電', { symbol: '2330', unit: '張' })]);
    await show();
    expect(items()).toHaveLength(3);
    expect(items().map(item => /期貨日盤|期貨夜盤|股票/.exec(item.textContent!)?.[0]).sort()).toEqual(['期貨夜盤', '期貨日盤', '股票'].sort());
    expect(items()[0]!.textContent).toContain('成交價 ≤ 20,000');
    expect(mocks.post.mock.calls.map(([path, body]) => [path, body.account_type])).toEqual([['/api/v1/native/conditions', 'F'], ['/api/v1/native/conditions', 'S']]);
});

it('有多個帳戶時用目前的下單帳戶', async () => {
    mocks.accounts.mockResolvedValue([account('F', '111111'), account('F', '333333')]);
    mocks.selected.selectedFutures = account('F', '333333');
    await show();
    expect(mocks.post.mock.calls.map(([, body]) => body.account_id)).toEqual(['333333']);
});

it('多個帳戶又對不上下單帳戶時不猜，請使用者選', async () => {
    mocks.accounts.mockResolvedValue([account('F', '111111'), account('F', '333333')]);
    render(<FubonApiPanel type='fuboncondition' />);
    expect((await screen.findByText(/有多個期權帳戶，請先選擇/)).textContent).toContain('尚未查詢期貨條件單');
    expect(mocks.post).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('期權帳戶'), { target: { value: screen.getByLabelText<HTMLSelectElement>('期權帳戶').options[2]!.value } });
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0]![1].account_id).toBe('333333');
});

it('預設只看仍可能觸發的，可切換看全部', async () => {
    lists.F = reply([record('有效'), record('已刪', { state: 'ended', status: '條件單已刪除(C)', active: false })]);
    await show();
    expect(items()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '全部 2' }));
    expect(items()).toHaveLength(2);
    expect(within(items()[1]!).queryByRole('button', { name: /^取消/ })).toBeNull();
});

it('單盤失敗要明講，其餘照列', async () => {
    lists.F = reply([record('日盤單')], [{ session: 'afterhours', trail: false, message: '流量控管' }]);
    await show();
    expect(screen.getByRole('alert').textContent).toMatch(/期貨夜盤條件單查詢失敗.*不代表沒有條件單.*流量控管/);
    expect(items()).toHaveLength(1);
});

it('失敗且沒有任何列時，不說沒有條件單', async () => {
    lists.F = new Error('連線中斷');
    await show();
    expect(screen.getByRole('alert').textContent).toContain('期貨日盤、夜盤條件單查詢失敗');
    expect(screen.getByText('已查到的部分沒有符合的條件單；查詢失敗的部分未知。')).toBeTruthy();
    expect(screen.queryByText(/沒有仍可能觸發的條件單/)).toBeNull();
});

it('重查失敗時移除舊的列', async () => {
    await show();
    expect(items()).toHaveLength(2);
    lists.F = new Error('連線中斷');
    fireEvent.click(screen.getByRole('button', { name: /^重查/ }));
    await screen.findByRole('alert');
    expect(items()).toHaveLength(0);
});

it('夜盤條件單要核對後才送出，並帶夜盤盤別', async () => {
    mocks.submit.mockResolvedValue({ rows: [{ advisory: '成功筆數:1,失敗筆數:0!' }] });
    await show();
    fireEvent.click(screen.getByRole('button', { name: /^取消 夜盤單/ }));
    expect(mocks.submit).not.toHaveBeenCalled();
    const review = screen.getByRole('region', { name: '取消條件單前核對' });
    expect(review.textContent).toMatch(/正式券商請求.*期貨夜盤 · 夜盤單 · 賣出 平倉 1 口 · 成交價 ≤ 20,000/);
    fireEvent.click(within(review).getByRole('button', { name: '確認取消條件單' }));
    await screen.findByText(/富邦回覆取消成功/);
    expect(mocks.submit).toHaveBeenCalledTimes(1);
    expect(mocks.submit.mock.calls[0]).toMatchObject([{ operation: 'condition_cancel', guid: '夜盤單', session: 'afterhours', account: { account_type: 'F', account_id: '111111' }, instance_id: 'test' }, 'live']);
});

it('富邦回覆失敗筆數時不當成已取消', async () => {
    mocks.submit.mockResolvedValue({ rows: [{ advisory: '成功筆數:0,失敗筆數:1!' }] });
    await show();
    fireEvent.click(screen.getByRole('button', { name: /^取消 日盤單/ }));
    fireEvent.click(screen.getByRole('button', { name: '確認取消條件單' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/沒有成功.*可能仍會觸發/);
});

it('核對期間條件單已結束就關閉核對，不能再送出', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: /^取消 日盤單/ }));
    lists.F = reply([record('日盤單', { state: 'ended', active: false })]);
    fireEvent.click(screen.getByRole('button', { name: /^重查/ }));
    await screen.findByText(/已關閉取消核對/);
    expect(screen.queryByRole('button', { name: '確認取消條件單' })).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();
});

it('Paper 可查看但不能取消', async () => {
    mocks.info.mode = 'paper';
    await show();
    for (const button of screen.getAllByRole('button', { name: /^取消 / })) expect(button).toHaveProperty('disabled', true);
});

it('帳戶有結果待核對時鎖住取消', async () => {
    mocks.attempts.mockImplementation((selected: { account_type: string }) => Promise.resolve(selected.account_type === 'F'
        ? [{ request_id: 'r1', operation: 'condition_exit', created_at: '', status: 'uncertain' }] : []));
    await show();
    await screen.findByRole('region', { name: '送出結果待核對' });
    expect(screen.getByRole('button', { name: /^取消 日盤單/ })).toHaveProperty('disabled', true);
});

it('主單已成交但附掛的停損停利仍在：列在預設清單，同單號只給一個取消', async () => {
    const child = record('附掛', { guid: 'CHILD', state: 'pending', status: '未生效(W)' });
    lists.F = reply([record('進場單', { state: 'ended', status: '全部成交', attached: [child, child] })]);
    mocks.submit.mockResolvedValue({ rows: [] });
    await show();
    expect(items()[0]!.textContent).toContain('附掛：賣出 平倉 1 口');
    fireEvent.click(within(items()[0]!).getByRole('button', { name: /^取消/ }));
    fireEvent.click(screen.getByRole('button', { name: '確認取消條件單' }));
    await waitFor(() => expect(mocks.submit.mock.calls[0]![0]).toMatchObject({ guid: 'CHILD' }));
});

it('連續回報合併，從最後一次起算 1 秒後查，再補查一次', async () => {
    await show();
    vi.useFakeTimers();
    try {
        mocks.post.mockClear();
        const report = () => mocks.stream.get('fubon_reconcile_required')!('{}'); // mock 只留最後註冊的帳戶
        report();
        await act(() => vi.advanceTimersByTimeAsync(900));
        report();
        await act(() => vi.advanceTimersByTimeAsync(900));
        expect(mocks.post).toHaveBeenCalledTimes(0);
        await act(() => vi.advanceTimersByTimeAsync(200));
        expect(mocks.post).toHaveBeenCalledTimes(1);
        await act(() => vi.advanceTimersByTimeAsync(60_000));
        expect(mocks.post).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
});

it('隱藏時的回報，切回來就查，即使另一次查詢還沒回來', async () => {
    await show();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    vi.useFakeTimers();
    try {
        let finish = (_: unknown) => {};
        mocks.post.mockClear().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        mocks.stream.get('fubon_reconcile_required')!('{}');
        await act(() => vi.advanceTimersByTimeAsync(1100));
        visibility.mockReturnValue('hidden');
        mocks.stream.get('fubon_reconcile_required')!('{}');
        visibility.mockReturnValue('visible');
        act(() => { window.dispatchEvent(new Event('focus')); });
        await act(() => vi.advanceTimersByTimeAsync(1100));
        expect(mocks.post).toHaveBeenCalledTimes(1);
        await act(async () => { finish(reply([])); await vi.advanceTimersByTimeAsync(0); });
        expect(mocks.post).toHaveBeenCalledTimes(2);
    } finally { visibility.mockRestore(); vi.useRealTimers(); }
});

it('核對期間主單成交：附掛的仍有效，也要關閉主單的取消核對', async () => {
    const child = record('附掛', { guid: 'CHILD', state: 'pending' });
    lists.F = reply([record('進場單', { attached: [child] })]);
    await show();
    fireEvent.click(screen.getByRole('button', { name: /^取消 進場單/ }));
    lists.F = reply([record('進場單', { state: 'ended', attached: [child] })]);
    fireEvent.click(screen.getByRole('button', { name: /^重查/ }));
    await screen.findByText(/已關閉取消核對/);
    expect(screen.queryByRole('button', { name: '確認取消條件單' })).toBeNull();
});

it('盤別不明的條件單，核對時寫明會以哪一盤送出', async () => {
    lists.F = reply([record('兩盤都有', { session: null })]);
    await show();
    fireEvent.click(screen.getByRole('button', { name: /^取消 兩盤都有/ }));
    expect(screen.getByRole('region', { name: '取消條件單前核對' }).textContent).toContain('將以期貨日盤送出取消');
});

it('進階查詢保留單號與歷史查詢，夜盤單號取消帶夜盤', async () => {
    mocks.query.mockResolvedValue({ operation: 'condition_by_id', source: 'fubon', fetched_at: 'now', columns: [], rows: [], detail_keys: [], summary: {}, metadata: {}, note: '查完' });
    await show();
    fireEvent.change(screen.getByLabelText('盤別'), { target: { value: '夜盤' } });
    fireEvent.change(screen.getByLabelText('條件單號'), { target: { value: 'ABC-1' } });
    fireEvent.click(screen.getByRole('button', { name: '依單號查詢' }));
    await screen.findByText('查完');
    expect(mocks.query.mock.calls[0]![0]).toMatchObject({ operation: 'condition_by_id', guid: 'ABC-1', session: 'afterhours', account: { account_type: 'F' } });
    fireEvent.click(screen.getByRole('button', { name: '移動鎖利歷史' }));
    await waitFor(() => expect(mocks.query.mock.calls[1]![0]).toMatchObject({ operation: 'trail_history', start: expect.any(String), end: expect.any(String) }));
    fireEvent.click(screen.getByRole('button', { name: '取消此單號' }));
    mocks.submit.mockResolvedValue({ rows: [] });
    fireEvent.click(screen.getByRole('button', { name: '確認取消條件單' }));
    await waitFor(() => expect(mocks.submit.mock.calls[0]![0]).toMatchObject({ guid: 'ABC-1', session: 'afterhours' }));
});

it('建立頁預設期貨、可改選股票，不另設期貨分頁', async () => {
    await show();
    const nav = screen.getByRole('navigation', { name: '條件單管理功能' });
    expect(within(nav).getAllByRole('button').map(button => button.textContent)).toEqual(['我的條件單', '單一／多條件', '停損停利', '移動鎖利']);
    for (const name of ['單一／多條件', '停損停利', '移動鎖利']) {
        fireEvent.click(within(nav).getByRole('button', { name }));
        expect(screen.getByLabelText('條件商品')).toHaveProperty('value', 'F');
        expect(screen.getByLabelText('具體月份契約')).toHaveProperty('placeholder', '例如 TMFK6');
        expect(screen.getByLabelText('口數')).toHaveProperty('value', '1');
    }
    fireEvent.click(within(nav).getByRole('button', { name: '單一／多條件' }));
    fireEvent.change(await screen.findByLabelText('具體月份契約'), { target: { value: 'tmfa7' } });
    await waitFor(() => expect(screen.getByLabelText('券商查詢帳戶')).toHaveProperty('value', '0'));
    fireEvent.change(screen.getByLabelText('委託價格'), { target: { value: '20000' } });
    fireEvent.change(screen.getByLabelText('門檻'), { target: { value: '20010' } });
    fireEvent.click(screen.getByRole('button', { name: '核對券商送出內容' }));
    const review = screen.getByRole('region', { name: '券商送出前核對' }).textContent!;
    for (const text of ['condition_create', '"account_type": "F"', 'TMFA7', '"session": "regular"', '"order_type": "New"']) expect(review).toContain(text);

    fireEvent.change(screen.getByLabelText('條件商品'), { target: { value: 'S' } });
    expect(screen.getByLabelText('股票代號')).toHaveProperty('value', '2330');
    expect(screen.queryByLabelText('盤別')).toBeNull();
    expect(screen.queryByRole('region', { name: '券商送出前核對' })).toBeNull();
});
