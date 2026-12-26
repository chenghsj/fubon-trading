// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrokerExitDraft } from '../components/broker-exit-dialog';

const m = vi.hoisted(() => ({
    accounts: vi.fn(), submit: vi.fn(), validate: vi.fn(), notify: vi.fn(), conflict: vi.fn(),
    info: {} as Record<string, unknown>,
}));
vi.mock('./native-panels', () => ({ fetchNativeAccounts: m.accounts, submitNativeAction: m.submit, validateNativeDraft: m.validate }));
vi.mock('./server-info-store', () => ({ knownServerInfo: () => m.info }));
vi.mock('./exit-conflict', () => ({ checkExitConflict: m.conflict }));
vi.mock('./trade', () => ({ notify: m.notify }));

import { trySendBrokerExit } from './broker-exit-direct';
import { getExitNoConfirm, setExitNoConfirm } from './broker-exit-prefs';
import { setExitValidity } from './broker-exit-validity';
import { dateStrOffset } from './utils/kbars';

const account = { account_type: 'F', broker_id: 'B', account_id: 'A' };
const draft: BrokerExitDraft = {
    kind: 'stop', market: 'F', plan: { side: 'Sell', comparison: 'LessThanOrEqual' },
    price: 95, quantity: 2, symbol: 'TXFL6', session: 'regular', account: { broker_id: 'B', account_id: 'A' },
};
const ctx = { getLast: () => 100 as number | null, isCurrent: () => true };

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T10:00:00+08:00') });
    m.info = { mode: 'live', instance_id: 'inst' };
    m.accounts.mockResolvedValue([account]);
    m.validate.mockResolvedValue({});
    m.submit.mockResolvedValue({});
    m.conflict.mockResolvedValue(null);
    setExitNoConfirm(true);
});

describe('trySendBrokerExit', () => {
    it('is off until the user turns it on', () => {
        setExitNoConfirm(false);
        expect(getExitNoConfirm()).toBe(false);
        expect(localStorage.getItem('sj-fubon-exit-no-confirm')).toBeNull();
    });
    it.each(['live', 'sandbox'])('sends once in %s', async mode => {
        m.info.mode = mode;
        expect(await trySendBrokerExit(draft, ctx)).toBe(true);
        expect(m.submit).toHaveBeenCalledTimes(1);
        expect(m.submit).toHaveBeenCalledWith(expect.objectContaining({
            operation: 'condition_exit', price_type: 'Market', order_type: 'Close', quantity: 2,
        }), mode);
    });
    it('uses the remembered term, capped at settlement; an expired contract is not sent', async () => {
        setExitValidity('month');
        await trySendBrokerExit(draft, ctx);
        expect(m.submit.mock.calls[0]![0].end).toBe(dateStrOffset(-30));
        await trySendBrokerExit({ ...draft, deliveryDate: dateStrOffset(-2) }, ctx);
        expect(m.submit.mock.calls[1]![0].end).toBe(dateStrOffset(-2));
        await trySendBrokerExit({ ...draft, deliveryDate: dateStrOffset(1) }, ctx);
        expect(m.submit).toHaveBeenCalledTimes(2);
        expect(m.notify.mock.lastCall![0].body).toContain('結算日');
        setExitValidity('week');
    });
    it('falls back to the dialog when switched off', async () => {
        setExitNoConfirm(false);
        expect(await trySendBrokerExit(draft, ctx)).toBe(false);
        expect(m.accounts).not.toHaveBeenCalled();
    });
    it.each(['paper', 'demo', undefined])('falls back to the dialog in %s', async mode => {
        m.info.mode = mode;
        expect(await trySendBrokerExit(draft, ctx)).toBe(false);
        expect(m.submit).not.toHaveBeenCalled();
    });
    it('falls back when the futures session is unknown', async () => {
        expect(await trySendBrokerExit({ ...draft, session: '' }, ctx)).toBe(false);
    });
    it('falls back when the chart account is not a broker account, never picking another', async () => {
        m.accounts.mockResolvedValue([{ ...account, account_id: 'OTHER' }]);
        expect(await trySendBrokerExit(draft, ctx)).toBe(false);
        expect(m.submit).not.toHaveBeenCalled();
    });
    it('says so when nothing was sent because the context changed during the account lookup', async () => {
        m.accounts.mockResolvedValue([]);
        expect(await trySendBrokerExit(draft, { ...ctx, isCurrent: () => false })).toBe(true);
        expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'err', body: expect.stringContaining('未送出') }));
    });
    it('does not send when the price reached the trigger during validation', async () => {
        let last = 100;
        m.validate.mockImplementation(async () => { last = 94; return {}; });
        expect(await trySendBrokerExit(draft, { ...ctx, getLast: () => last })).toBe(true);
        expect(m.submit).not.toHaveBeenCalled();
        expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'err', body: expect.stringContaining('已達觸發價') }));
    });
    it('does not send without a last price', async () => {
        await trySendBrokerExit(draft, { ...ctx, getLast: () => null });
        expect(m.submit).not.toHaveBeenCalled();
    });
    it('does not send after the chart context changed', async () => {
        await trySendBrokerExit(draft, { ...ctx, isCurrent: () => false });
        expect(m.submit).not.toHaveBeenCalled();
    });
    it('does not send after the service restarted', async () => {
        m.validate.mockImplementation(async () => { m.info = { mode: 'live', instance_id: 'other' }; return {}; });
        await trySendBrokerExit(draft, ctx);
        expect(m.submit).not.toHaveBeenCalled();
    });
    it('opens the dialog instead of sending over a pending close', async () => {
        m.conflict.mockResolvedValue('已有 2 口掛單');
        expect(await trySendBrokerExit(draft, ctx)).toBe(false);
        expect(m.submit).not.toHaveBeenCalled();
        expect(m.notify).not.toHaveBeenCalled();
    });
    it('reports a broker failure without retrying or opening the dialog', async () => {
        m.submit.mockRejectedValue(new Error('券商逾時'));
        expect(await trySendBrokerExit(draft, ctx)).toBe(true);
        expect(m.submit).toHaveBeenCalledTimes(1);
        expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'err', body: '券商逾時' }));
    });
});
