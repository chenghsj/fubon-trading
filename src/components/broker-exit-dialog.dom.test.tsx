// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrokerExitDialog, type BrokerExitDraft } from './broker-exit-dialog';
import { getExitNoConfirm, setExitNoConfirm } from '../lib/broker-exit-prefs';
import { getExitValidity, setExitValidity } from '../lib/broker-exit-validity';
import { dateStrOffset } from '../lib/utils/kbars';

const m = vi.hoisted(() => ({
    accounts: vi.fn(), submit: vi.fn(), validate: vi.fn(), notify: vi.fn(), conflict: vi.fn(),
    info: { broker: 'fubon', mode: 'sandbox', instance_id: 'inst' } as Record<string, unknown>,
}));
vi.mock('../lib/native-panels', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/native-panels')>(),
    fetchNativeAccounts: m.accounts, submitNativeAction: m.submit, validateNativeDraft: m.validate,
}));
vi.mock('../lib/server-info-store', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/server-info-store')>(), useServerInfo: () => m.info,
}));
vi.mock('../lib/exit-conflict', () => ({ checkExitConflict: m.conflict }));
vi.mock('../lib/trade', () => ({ notify: m.notify }));

const account = (id: string) => ({ account_type: 'F', broker_id: '15000', account_id: id });
const draft: BrokerExitDraft = {
    kind: 'stop', market: 'F', plan: { side: 'Sell', comparison: 'LessThanOrEqual' },
    price: 95, quantity: 2, symbol: 'TXFL6', session: 'regular',
};
const onClose = vi.fn();
const show = (last = 100) => render(<BrokerExitDialog draft={draft} getLast={() => last} onClose={onClose} />);
const ready = async (name: RegExp) => {
    const button = screen.getByRole<HTMLButtonElement>('button', { name });
    await waitFor(() => expect(button.disabled).toBe(false));
    return button;
};

beforeEach(() => {
    vi.clearAllMocks();
    setExitNoConfirm(false); setExitValidity('week');
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T10:00:00+08:00') });
    m.info = { broker: 'fubon', mode: 'sandbox', instance_id: 'inst' };
    m.accounts.mockResolvedValue([account('111111')]);
    m.submit.mockResolvedValue({});
    m.conflict.mockResolvedValue(null);
    m.validate.mockResolvedValue({ message: '檢核通過', submitted: false });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('opening or cancelling sends nothing', async () => {
    show();
    await ready(/確認送出至 Sandbox/);
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(m.submit).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
});

it('confirm submits one closing condition and closes', async () => {
    show();
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(m.submit).toHaveBeenCalledTimes(1);
    expect(m.submit).toHaveBeenCalledWith(expect.objectContaining({
        operation: 'condition_exit', symbol: 'TXFL6', side: 'Sell', quantity: 2,
        price_type: 'Market', time_in_force: 'IOC', order_type: 'Close', instance_id: 'inst',
        triggers: [{ trigger: 'MatchedPrice', comparison: 'LessThanOrEqual', value: 95 }],
    }), 'sandbox');
});

it('defaults to an expiry one week in the future', async () => {
    show();
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    await waitFor(() => expect(m.submit).toHaveBeenCalled());
    const { start, end } = m.submit.mock.calls[0]![0] as { start: string; end: string };
    expect((Date.parse(end) - Date.parse(start)) / 86_400_000).toBe(7);
});

it.each(['paper', 'demo'])('%s only validates the draft', async mode => {
    m.info = { ...m.info, mode };
    show();
    fireEvent.click(await ready(/檢核內容/));
    await screen.findByText('檢核通過');
    expect(m.submit).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /確認送出/ })).toBeNull();
});

it('refuses to send once the price has already reached the trigger', async () => {
    show(94);
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    expect((await screen.findByRole('alert')).textContent).toMatch(/已達觸發條件/);
    expect(m.submit).not.toHaveBeenCalled();
});

it('refuses to send after the service restarted under the dialog', async () => {
    const view = show();
    await ready(/確認送出至 Sandbox/);
    m.info = { ...m.info, instance_id: 'other' };
    view.rerender(<BrokerExitDialog draft={draft} getLast={() => 100} onClose={onClose} />);
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    expect((await screen.findByRole('alert')).textContent).toMatch(/已變更/);
    expect(m.submit).not.toHaveBeenCalled();
});

it('does not guess between several broker accounts', async () => {
    m.accounts.mockResolvedValue([account('111111'), account('222222')]);
    show();
    await waitFor(() => expect(m.accounts).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /確認送出至 Sandbox/ }).disabled).toBe(true);
});

it('keeps the dialog open and shows the reason when the broker call fails', async () => {
    m.submit.mockRejectedValue(new Error('此帳戶有送出結果待核對'));
    show();
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    expect((await screen.findByRole('alert')).textContent).toMatch(/待核對/);
    expect(onClose).not.toHaveBeenCalled();
});

it('does not substitute the only broker account for a different chart account in live modes', async () => {
    render(<BrokerExitDialog draft={{ ...draft, account: { broker_id: '15000', account_id: '999999' } }} getLast={() => 100} onClose={onClose} />);
    await waitFor(() => expect(m.accounts).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /確認送出至 Sandbox/ }).disabled).toBe(true);
});

it('requires an explicit session when it could not be determined', async () => {
    render(<BrokerExitDialog draft={{ ...draft, session: '' }} getLast={() => 100} onClose={onClose} />);
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    expect((await screen.findByRole('alert')).textContent).toMatch(/請選擇盤別/);
    expect(m.submit).not.toHaveBeenCalled();
});

it('refuses without a last price for this contract', async () => {
    render(<BrokerExitDialog draft={draft} getLast={() => null} onClose={onClose} />);
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    expect((await screen.findByRole('alert')).textContent).toMatch(/尚未收到/);
    expect(m.submit).not.toHaveBeenCalled();
});

it('a backend validation rejection never reaches submit', async () => {
    m.validate.mockRejectedValue(new Error('委託數量超過本機單筆上限'));
    show();
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    expect((await screen.findByRole('alert')).textContent).toMatch(/上限/);
    expect(m.submit).not.toHaveBeenCalled();
});

it('shows a pending close and sends only when the user goes on', async () => {
    m.conflict.mockResolvedValue('已有 2 口掛單');
    show();
    const button = await screen.findByRole('button', { name: '仍要送出至 Sandbox' });
    expect(screen.getByRole('alert').textContent).toBe('已有 2 口掛單');
    expect(m.conflict).toHaveBeenCalledWith(expect.objectContaining({ account_id: '111111' }), { market: 'F', symbol: 'TXFL6', side: 'Sell', quantity: 2 });
    expect(m.submit).not.toHaveBeenCalled();
    m.conflict.mockResolvedValue('已有 3 口掛單'); // 已看過提醒：不再查、不再攔
    fireEvent.click(button);
    await waitFor(() => expect(m.submit).toHaveBeenCalledTimes(1));
    expect(m.conflict).toHaveBeenCalledTimes(1);
});

it('a pending close found only at the send stops that send once', async () => {
    show();
    const button = await ready(/確認送出至 Sandbox/);
    m.conflict.mockResolvedValue('已有 2 口掛單');
    fireEvent.click(button);
    expect((await screen.findByRole('status')).textContent).toMatch(/尚未送出/);
    expect(m.submit).not.toHaveBeenCalled();
    fireEvent.click(await ready(/仍要送出至 Sandbox/));
    await waitFor(() => expect(m.submit).toHaveBeenCalledTimes(1));
});

it('paper never asks the broker for pending closes', async () => {
    m.info = { ...m.info, mode: 'paper' };
    show();
    fireEvent.click(await ready(/檢核內容/));
    await screen.findByText('檢核通過');
    expect(m.conflict).not.toHaveBeenCalled();
});

const sent = () => m.submit.mock.calls[0]![0] as { start: string; end: string };
const pick = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('the chosen term is sent, and remembered only once the send succeeds', async () => {
    m.submit.mockRejectedValueOnce(new Error('x'));
    show();
    pick('30 天');
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    await screen.findByRole('alert');
    expect(getExitValidity()).toBe('week');
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(m.submit.mock.calls[1]![0].end).toBe(dateStrOffset(-30));
    expect(getExitValidity()).toBe('month');
});

it('a custom date is sent but not remembered', async () => {
    show();
    pick('自訂');
    const input = screen.getByLabelText<HTMLInputElement>('有效至');
    expect(input.value).toBe(dateStrOffset(-7));
    fireEvent.change(input, { target: { value: dateStrOffset(-3) } });
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(sent().end).toBe(dateStrOffset(-3));
    expect(getExitValidity()).toBe('week');
});

it('never outlives the contract, and refuses a custom date after settlement', async () => {
    const deliveryDate = dateStrOffset(-2);
    render(<BrokerExitDialog draft={{ ...draft, deliveryDate }} getLast={() => 100} onClose={onClose} />);
    expect(screen.getByText(/合約結算日/)).toBeTruthy();
    pick('自訂');
    fireEvent.change(screen.getByLabelText('有效至'), { target: { value: dateStrOffset(-5) } });
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    expect((await screen.findByRole('alert')).textContent).toMatch(/不可晚於合約結算日/);
    expect(m.submit).not.toHaveBeenCalled();
    pick('最長');
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    await waitFor(() => expect(m.submit).toHaveBeenCalled());
    expect(sent().end).toBe(deliveryDate);
});

it('"do not show again" takes effect only after that order was sent', async () => {
    m.submit.mockRejectedValueOnce(new Error('x'));
    show();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    await screen.findByRole('alert');
    expect(getExitNoConfirm()).toBe(false);
    fireEvent.click(await ready(/確認送出至 Sandbox/));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(getExitNoConfirm()).toBe(true);
    expect(m.notify.mock.calls[0]![0].body).toContain('免確認');
});

it('does not offer it when nothing is sent, or when it is already on', async () => {
    m.info = { ...m.info, mode: 'paper' };
    show();
    expect(screen.queryByRole('checkbox')).toBeNull();
    cleanup();
    m.info = { ...m.info, mode: 'live' };
    setExitNoConfirm(true);
    show();
    expect(screen.queryByRole('checkbox')).toBeNull();
});
