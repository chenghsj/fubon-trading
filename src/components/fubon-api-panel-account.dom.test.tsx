// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FubonAccountQuery, FubonApiPanel } from './fubon-api-panel';

const fetchNativeAccounts = vi.hoisted(() => vi.fn());
const queryNative = vi.hoisted(() => vi.fn());
vi.mock('../lib/native-panels', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/native-panels')>(),
    fetchNativeAccounts,
    queryNative,
    fetchNativeAttempts: () => Promise.resolve([]),
}));
vi.mock('../lib/server-info-store', async importOriginal => {
    const info = { broker: 'fubon', native_panel_api: 1, mode: 'paper', connected: true, instance_id: 'test' };
    return { ...await importOriginal<typeof import('../lib/server-info-store')>(), useServerInfo: () => info };
});
afterEach(cleanup);

const account = (type: 'S' | 'F', id: string) => ({ account_type: type, broker_id: '15000', account_id: id });
const select = () => screen.getByLabelText<HTMLSelectElement>('券商查詢帳戶');

it('只有一個符合的帳戶時直接選好', async () => {
    fetchNativeAccounts.mockResolvedValue([account('F', '111111'), account('S', '222222')]);
    render(<FubonApiPanel type="fubonaccount" />);
    await waitFor(() => expect(select().selectedOptions[0]?.textContent).toContain('證券'));
    expect(select().value).toBe('0');
});

it('有多個符合的帳戶時維持由使用者選擇', async () => {
    fetchNativeAccounts.mockResolvedValue([account('S', '111111'), account('S', '222222')]);
    render(<FubonApiPanel type="fubonaccount" />);
    await waitFor(() => expect(select().options).toHaveLength(3));
    expect(select().value).toBe('');
});

it('交割與損益的分頁分成證券、期權兩組，且每個分頁都在', () => {
    fetchNativeAccounts.mockResolvedValue([]);
    render(<FubonApiPanel type="fubonaccount" />);
    const names = (group: string) => within(screen.getByRole('group', { name: group }))
        .getAllByRole('button').map(button => button.textContent);
    expect(names('證券')).toEqual(['交割明細', '已實現', '信用維持率']);
    expect(names('期權')).toEqual(['目前持倉', '當日損益／權益', '成交明細', '平倉紀錄', '配對損益（估算）']);
});

it.each([
    ['有 1 口平倉紀錄找不到對應成交', 1],
    ['', 0],
])('查詢結果的資料警告獨立顯示（%s）', async (warning, alerts) => {
    fetchNativeAccounts.mockResolvedValue([account('S', '222222')]);
    queryNative.mockResolvedValue({ operation: 'settlements', source: 'fubon', fetched_at: 'now', columns: [], rows: [], detail_keys: [], summary: {}, summary_labels: {}, metadata: { warning }, note: '說明' });
    render(<FubonApiPanel type="fubonaccount" />);
    await waitFor(() => expect(select().value).toBe('0'));
    fireEvent.click(screen.getByRole('button', { name: '查詢資料' }));
    await screen.findByText('說明');
    expect(screen.queryAllByRole('alert').map(node => node.textContent)).toEqual(alerts ? [warning] : []);
});

const result = { operation: 'futopt_matched_pnl', source: 'fubon', fetched_at: 'now', columns: [], rows: [], detail_keys: [], summary: {}, summary_labels: {}, metadata: {}, note: '自動結果' };

it.each([1, 2, 4])('損益查詢頁（%i）帳戶就緒後自動查詢，改日期再查一次', async tab => {
    fetchNativeAccounts.mockResolvedValue([account(tab === 1 ? 'S' : 'F', '111111')]);
    queryNative.mockReset().mockResolvedValue(result);
    render(<FubonAccountQuery tab={tab} />);
    await screen.findByText('自動結果', {}, { timeout: 2000 });
    expect(queryNative).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('開始日期'), { target: { value: '2020-01-02' } });
    await waitFor(() => expect(queryNative).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(queryNative.mock.calls[1]![0]).toMatchObject({ start: '2020-01-02' });
});

it('起日晚於迄日時不自動查詢', async () => {
    fetchNativeAccounts.mockResolvedValue([account('F', '111111')]);
    queryNative.mockReset();
    render(<FubonAccountQuery tab={4} shared={{ start: '2020-01-05', end: '2020-01-02' }} />);
    await waitFor(() => expect(select().value).toBe('0'));
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(queryNative).not.toHaveBeenCalled();
});

it('多個帳戶還沒選時不自動查詢', async () => {
    fetchNativeAccounts.mockResolvedValue([account('F', '111111'), account('F', '222222')]);
    queryNative.mockReset();
    render(<FubonAccountQuery tab={4} />);
    await waitFor(() => expect(select().options).toHaveLength(3));
    await new Promise(resolve => setTimeout(resolve, 700));
    expect(queryNative).not.toHaveBeenCalled();
});

it('配對損益帶入費稅設定，改手續費後自動重查', async () => {
    fetchNativeAccounts.mockResolvedValue([account('F', '111111')]);
    queryNative.mockReset().mockResolvedValue(result);
    render(<FubonAccountQuery tab={4} />);
    await waitFor(() => expect(queryNative).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(queryNative.mock.calls[0]![0]).toMatchObject({ fee_micro_per_lot: 28, fee_stock_per_lot: 40, fee_per_lot: 28, tax_rate_pct: 0.002 });
    // 費稅欄位預設收合，只顯示目前費率摘要；展開後才能改
    expect(screen.queryByLabelText('股期手續費（元／口，來回）')).toBeNull();
    const toggle = screen.getByRole('button', { name: /手續費／期交稅/ });
    expect(toggle.textContent).toContain('股期 40');
    fireEvent.click(toggle);
    const fee = screen.getByLabelText('股期手續費（元／口，來回）');
    fireEvent.change(fee, { target: { value: '36' } });
    fireEvent.blur(fee);
    await waitFor(() => expect(queryNative).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(queryNative.mock.calls[1]![0]).toMatchObject({ fee_micro_per_lot: 28, fee_stock_per_lot: 36, fee_per_lot: 28, tax_rate_pct: 0.002 });
});

it('券商交割與損益的日期預設只查當天', async () => {
    fetchNativeAccounts.mockResolvedValue([account('S', '111111')]);
    queryNative.mockReset().mockResolvedValue(result);
    render(<FubonAccountQuery tab={1} />);
    const today = (await import('../lib/utils/date')).todayStr();
    expect(screen.getByLabelText<HTMLInputElement>('開始日期').value).toBe(today);
    expect(screen.getByLabelText<HTMLInputElement>('結束日期').value).toBe(today);
    await waitFor(() => expect(queryNative).toHaveBeenCalledTimes(1), { timeout: 2000 });
});
