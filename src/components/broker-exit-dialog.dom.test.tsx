// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrokerExitDialog, type BrokerExitDraft } from './broker-exit-dialog';
import { getExitNoConfirm, setExitNoConfirm } from '../lib/broker-exit-prefs';
import { getExitValidity, setExitValidity } from '../lib/broker-exit-validity';
import { dateStrOffset } from '../lib/utils/kbars';

const m = vi.hoisted(() => ({
    accounts: vi.fn(), submit: vi.fn(), validate: vi.fn(), notify: vi.fn(), conflict: vi.fn(), finish: vi.fn(),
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
vi.mock('../lib/broker-exit-adjust', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/broker-exit-adjust')>(), finishExitReplace: m.finish,
}));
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

// ---- 調整既有條件單（拖曳圖上的條件單線） ----

const replaces = { guid: 'OLD', session: 'regular', price: 93, end: '2026-12-28' } as const;
const adjust: BrokerExitDraft = { ...draft, account: { broker_id: '15000', account_id: '111111' }, replaces };
const showAdjust = (props: Partial<Parameters<typeof BrokerExitDialog>[0]> = {}) =>
    render(<BrokerExitDialog draft={adjust} getLast={() => 100} onClose={onClose} {...props} />);
const CONFIRM = /確認調整，送出至 Sandbox/;

it('adjusting keeps the account, session and last day of the old condition', async () => {
    showAdjust();
    await ready(CONFIRM);
    expect(screen.getByRole('heading').textContent).toBe('調整停損條件單 · TXFL6');
    expect(screen.getByText(/觸發價由 ≤ 93\.00 改為 ≤ 95\.00。富邦不能直接修改條件單/)).toBeTruthy();
    expect(screen.getByLabelText<HTMLButtonElement>('券商帳戶').disabled).toBe(true);
    expect(screen.getByLabelText<HTMLButtonElement>('盤別').disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('有效至').value).toBe('2026-12-28');
    // 免確認只管點價建立，調整一律確認
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(m.submit).not.toHaveBeenCalled();
});

it('sends the new condition first, then hands over to cancel the old one', async () => {
    const created = { rows: [{ guid: 'NEW' }] };
    m.submit.mockResolvedValue(created);
    m.finish.mockResolvedValue({ ok: true, text: '新條件單已開始比對，原條件單已取消。' });
    showAdjust();
    fireEvent.click(await ready(CONFIRM));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(m.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        operation: 'condition_exit', symbol: 'TXFL6', side: 'Sell', quantity: 2, price_type: 'Market', session: 'regular', end: '2026-12-28',
        triggers: [{ trigger: 'MatchedPrice', comparison: 'LessThanOrEqual', value: 95 }],
    }), 'sandbox');
    expect(m.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        created, replaces, account: expect.objectContaining({ account_id: '111111' }), symbol: 'TXFL6', instanceId: 'inst', mode: 'sandbox', oldText: '≤ 93.00',
    }));
    expect(m.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'ok', title: '停損條件單已調整' }));
    expect(m.notify.mock.calls[0]![0].body).toContain('觸發價 ≤ 93.00 → ≤ 95.00');
    // 沿用原本的期限：不改掉使用者平常的選擇
    expect(getExitValidity()).toBe('week');
});

it('when the old one was not cancelled the dialog stays, explains, and cannot send again', async () => {
    m.submit.mockResolvedValue({ rows: [{ guid: 'NEW' }] });
    m.finish.mockResolvedValue({ ok: false, text: '新條件單已送出，但還不能確認它已開始比對。原條件單（≤ 93）沒有取消，現在可能有兩張。' });
    showAdjust();
    fireEvent.click(await ready(CONFIRM));
    expect((await screen.findByRole('alert')).textContent).toContain('現在可能有兩張');
    expect(onClose).not.toHaveBeenCalled();
    expect(m.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'err', title: '停損條件單調整未完成' }));
    expect(screen.queryByRole('button', { name: CONFIRM })).toBeNull();
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    expect(onClose).toHaveBeenCalled();
    expect(m.submit).toHaveBeenCalledTimes(1);
});

it('when the new one is refused the old one is never touched', async () => {
    m.submit.mockRejectedValue(new Error('409：對應市場行情尚未連線，拒絕新增券商委託'));
    showAdjust();
    fireEvent.click(await ready(CONFIRM));
    expect((await screen.findByRole('alert')).textContent).toBe('409：對應市場行情尚未連線，拒絕新增券商委託。原條件單沒有變動');
    expect(m.finish).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
});

it('refuses when the old condition has left the broker list', async () => {
    showAdjust({ replaced: 'gone' });
    await waitFor(() => expect(m.accounts).toHaveBeenCalled());
    expect((await screen.findByRole('alert')).textContent).toMatch(/已不在富邦的清單上/);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: CONFIRM }).disabled).toBe(true);
    expect(m.submit).not.toHaveBeenCalled();
});

it('waits for the re-query started by the drop before it can be sent', async () => {
    const view = showAdjust({ replaced: 'checking' });
    await waitFor(() => expect(m.accounts).toHaveBeenCalled());
    expect((await screen.findByText('正在向富邦確認原條件單還在…')).getAttribute('role')).toBe('status');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: CONFIRM }).disabled).toBe(true);
    view.rerender(<BrokerExitDialog draft={adjust} getLast={() => 100} onClose={onClose} replaced="ok" />);
    expect((await ready(CONFIRM)).disabled).toBe(false);
});

it('refuses when the broker list cannot be read: the old one is not assumed to be there', async () => {
    showAdjust({ replaced: 'unknown' });
    await waitFor(() => expect(m.accounts).toHaveBeenCalled());
    expect((await screen.findByRole('alert')).textContent).toMatch(/查不到富邦的條件單清單，無法確認原條件單還在/);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: CONFIRM }).disabled).toBe(true);
});

it('does not send when the old condition leaves the list while the draft is being checked', async () => {
    let checked!: (value: { message: string; submitted: boolean }) => void;
    m.validate.mockReturnValue(new Promise(resolve => { checked = resolve; }));
    const view = showAdjust();
    fireEvent.click(await ready(CONFIRM));
    await waitFor(() => expect(m.validate).toHaveBeenCalled());
    view.rerender(<BrokerExitDialog draft={adjust} getLast={() => 100} onClose={onClose} replaced="gone" />);
    checked({ message: '檢核通過', submitted: false });
    await waitFor(() => expect(screen.getAllByRole('alert').some(a => /已不在富邦的清單上.*原條件單沒有變動/.test(a.textContent ?? ''))).toBe(true));
    expect(m.submit).not.toHaveBeenCalled();
});

it('refuses a trigger price equal to the old one', async () => {
    showAdjust();
    fireEvent.change(screen.getByLabelText('觸發價'), { target: { value: '93' } });
    fireEvent.click(await ready(CONFIRM));
    expect((await screen.findByRole('alert')).textContent).toMatch(/和原本相同/);
    expect(m.submit).not.toHaveBeenCalled();
});

it('never cancels on another account than the one the old condition is on', async () => {
    m.accounts.mockResolvedValue([account('222222')]);
    showAdjust();
    expect((await screen.findByRole('alert')).textContent).toMatch(/沒有原條件單的帳戶/);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: CONFIRM }).disabled).toBe(true);
});

it.each([['expired', '2026-12-20'], ['unreadable', null]])('an %s last day falls back to the usual term', async (_name, end) => {
    m.submit.mockResolvedValue({ rows: [{ guid: 'NEW' }] });
    m.finish.mockResolvedValue({ ok: true, text: '' });
    render(<BrokerExitDialog draft={{ ...adjust, replaces: { ...replaces, end } }} getLast={() => 100} onClose={onClose} />);
    fireEvent.click(await ready(CONFIRM));
    await waitFor(() => expect(m.submit).toHaveBeenCalled());
    expect(sent().end).toBe(dateStrOffset(-7));
});

