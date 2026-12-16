// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FubonApiPanel } from './fubon-api-panel';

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
