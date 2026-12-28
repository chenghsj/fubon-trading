import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrokerExitLine, ConditionLinesResult } from './broker-exit-lines';

const m = vi.hoisted(() => ({ lines: vi.fn(), submit: vi.fn() }));
vi.mock('./shioaji', () => ({ fetchConditionLines: m.lines }));
vi.mock('./native-panels', () => ({ submitNativeAction: m.submit }));

import { adjustExitDraft, awaitExitComparing, exitAdjustProblem, exitCancelBody, exitLineDraggable, exitLineLots, exitReplaceCheck, finishExitReplace } from './broker-exit-adjust';

const take: BrokerExitLine = {
    id: 'G:0', guid: 'G', kind: 'take', basis: '成交價', comparison: '>=', price: 22400, combined: false, side: 'Sell',
    quantity: 2, unit: '口', session: 'regular', state: 'comparing', status: '洗價中(Y)', end: '2027-01-15', adjustable: true,
};
const stock: BrokerExitLine = { ...take, comparison: '<=', kind: 'stop', price: 95, unit: '張' };
const account = { account_type: 'F', broker_id: '15000', account_id: '111111' } as const;
const listed = (...conditions: Partial<BrokerExitLine>[]): ConditionLinesResult => ({ conditions: conditions as BrokerExitLine[], unreadable: 0, failed: [], fetched_at: '' });

describe('which lines can be dragged', () => {
    it('only what the backend says the App can place again', () => {
        expect(exitLineDraggable(take, true)).toBe(true);
        expect(exitLineDraggable(stock, false)).toBe(true);
        // 舊版後端沒有這個欄位
        expect(exitLineDraggable({ ...take, adjustable: undefined }, true)).toBe(false);
    });

    it.each<[string, Partial<BrokerExitLine>, boolean]>([
        ['移動鎖利', { kind: 'trail' }, true],
        ['不是出場', { kind: 'other' }, true],
        ['方向不明', { side: null }, true],
        ['嚴格大於', { comparison: '>' }, true],
        ['盤別不明', { session: null }, true],
        ['沒有單號', { guid: '' }, true],
        ['數量不明', { quantity: null }, true],
        ['期貨卻不是口', { unit: '張' }, true],
        ['股票買進', { side: 'Buy' }, false],
        ['股票不是整張', { unit: '股', quantity: 500 }, false],
    ])('%s 不能拖', (_name, change, futures) => {
        expect(exitLineDraggable({ ...(futures ? take : stock), ...change }, futures)).toBe(false);
    });

    it('reads stock quantities in 張', () => {
        expect(exitLineLots(stock, false)).toBe(2);
        expect(exitLineLots({ ...stock, unit: '股', quantity: 3000 }, false)).toBe(3);
        expect(exitLineLots({ ...stock, unit: '股', quantity: 3000 }, true)).toBeNull();
    });
});

describe('dropping a line', () => {
    it('refuses a price the market has already reached, or when the price is unknown', () => {
        expect(exitAdjustProblem(take, 22450, 22300)).toBeNull();
        expect(exitAdjustProblem(take, 22250, 22300)).toContain('已達新的觸發價（≥ 22,250）');
        expect(exitAdjustProblem(take, 22300, 22300)).toContain('立刻出場');
        expect(exitAdjustProblem({ ...take, comparison: '<=', kind: 'stop' }, 22350, 22300)).toContain('≤ 22,350');
        expect(exitAdjustProblem(take, 22450, null)).toContain('尚未收到');
    });

    it('builds the same exit with only the trigger price changed', () => {
        expect(adjustExitDraft(take, 22450, { futures: true, symbol: 'TMFA7', name: '微型臺指', account: { broker_id: '15000', account_id: '111111' }, deliveryDate: '2027-01-20' })).toEqual({
            kind: 'take', market: 'F', plan: { side: 'Sell', comparison: 'GreaterThanOrEqual' }, price: 22450, quantity: 2,
            symbol: 'TMFA7', name: '微型臺指', account: { broker_id: '15000', account_id: '111111' }, session: 'regular', deliveryDate: '2027-01-20',
            replaces: { guid: 'G', session: 'regular', price: 22400, end: '2027-01-15' },
        });
        expect(adjustExitDraft({ ...stock, end: undefined }, 96, { futures: false, symbol: '2330' })).toEqual({
            kind: 'stop', market: 'S', plan: { side: 'Sell', comparison: 'LessThanOrEqual' }, price: 96, quantity: 2,
            symbol: '2330', session: 'regular', replaces: { guid: 'G', session: 'regular', price: 95, end: null },
        });
        expect(adjustExitDraft({ ...take, adjustable: false }, 22450, { futures: true, symbol: 'TMFA7' })).toBeNull();
    });

    it('lets the old condition be replaced only when the latest query still lists it', () => {
        const replaces = { guid: 'G', session: 'regular', price: 22400, end: null } as const;
        const view = (result: ConditionLinesResult | null, loading = false) => ({ loading, result });
        expect(exitReplaceCheck(replaces, view(listed(take)))).toBe('ok');
        // 放開時才開始的重查還沒回來：舊的清單不能當成現在的
        expect(exitReplaceCheck(replaces, view(listed(take), true))).toBe('checking');
        expect(exitReplaceCheck(replaces, view(listed({ ...take, guid: 'other' })))).toBe('gone');
        expect(exitReplaceCheck(replaces, view(listed({ ...take, adjustable: false })))).toBe('gone');
        // 查不到不是「還在」，也不是「不在了」
        expect(exitReplaceCheck(replaces, view({ ...listed(take), failed: [{ session: 'regular', message: 'x' }] }))).toBe('unknown');
        expect(exitReplaceCheck(replaces, view(null))).toBe('unknown');
        expect(exitReplaceCheck(replaces, null)).toBe('unknown');
        expect(exitReplaceCheck(undefined, null)).toBe('ok');
    });

    it('cancels in the session the old condition was found in; stocks have none', () => {
        const replaces = { guid: 'G', session: 'afterhours', price: 1, end: null } as const;
        expect(exitCancelBody(replaces, account, 'inst')).toMatchObject({ operation: 'condition_cancel', guid: 'G', instance_id: 'inst', account, session: 'afterhours' });
        expect(exitCancelBody(replaces, { ...account, account_type: 'S' }, 'inst')).not.toHaveProperty('session');
    });
});

describe('after the new condition is sent', () => {
    const replaces = { guid: 'OLD', session: 'regular', price: 22400, end: null } as const;
    const finish = (rows: Record<string, unknown>[] = [{ guid: 'NEW' }]) => finishExitReplace({
        created: { rows }, replaces, account, symbol: 'TMFA7', instanceId: 'inst', mode: 'live', oldText: '≥ 22,400', delays: [0, 0],
    });
    const cancelled = { rows: [{ advisory: '成功筆數:1,失敗筆數:0!' }] };

    beforeEach(() => {
        m.lines.mockReset().mockResolvedValue(listed({ guid: 'NEW', state: 'comparing' }));
        m.submit.mockReset().mockResolvedValue(cancelled);
    });
    afterEach(() => vi.useRealTimers());

    it('cancels the old one only after the new one is seen comparing', async () => {
        const stages: string[] = [];
        m.lines.mockImplementation(async () => { stages.push('read'); return listed({ guid: 'NEW', state: 'comparing' }); });
        m.submit.mockImplementation(async () => { stages.push('cancel'); return cancelled; });
        expect(await finish()).toEqual({ ok: true, text: '新條件單已開始比對，原條件單已取消。' });
        expect(stages).toEqual(['read', 'cancel']);
        expect(m.lines).toHaveBeenCalledWith(account, 'TMFA7');
        expect(m.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operation: 'condition_cancel', guid: 'OLD', session: 'regular' }), 'live');
    });

    it('keeps looking while the broker has not listed it yet', async () => {
        m.lines.mockResolvedValueOnce(listed()).mockResolvedValueOnce(listed({ guid: 'NEW', state: 'comparing' }));
        expect((await finish()).ok).toBe(true);
        expect(m.lines).toHaveBeenCalledTimes(2);
    });

    it.each<[string, () => void, string]>([
        ['never listed', () => m.lines.mockResolvedValue(listed({ guid: 'OLD', state: 'comparing' })), '富邦的清單上還看不到它'],
        ['not in effect yet', () => m.lines.mockResolvedValue(listed({ guid: 'NEW', state: 'pending' })), '富邦顯示它尚未生效'],
        ['unreadable status', () => m.lines.mockResolvedValue(listed({ guid: 'NEW', state: 'unknown' })), '狀態無法判讀'],
        ['the list cannot be read', () => m.lines.mockRejectedValue(new Error('timeout')), '查不到富邦的條件單清單'],
        ['one session failed', () => m.lines.mockResolvedValue({ ...listed(), failed: [{ session: 'regular', message: 'x' }] }), '查不到富邦的條件單清單'],
    ])('%s: the old condition is left alone', async (_name, arrange, reason) => {
        arrange();
        const outcome = await finish();
        expect(outcome.ok).toBe(false);
        expect(outcome.text).toContain(reason);
        expect(outcome.text).toContain('原條件單（≥ 22,400）沒有取消，現在可能有兩張');
        expect(m.submit).not.toHaveBeenCalled();
    });

    it('without a reply id nothing is read or cancelled', async () => {
        const outcome = await finish([{}]);
        expect(outcome).toMatchObject({ ok: false });
        expect(outcome.text).toContain('沒有回傳單號');
        expect(m.lines).not.toHaveBeenCalled();
        expect(m.submit).not.toHaveBeenCalled();
    });

    it.each<[string, () => void, string]>([
        ['the broker says the cancel failed', () => m.submit.mockResolvedValue({ rows: [{ advisory: '成功筆數:0,失敗筆數:1!' }] }), '富邦回覆取消沒有成功'],
        ['the cancel request fails', () => m.submit.mockRejectedValue(new Error('422：取消前查不到這張條件單')), '取消前查不到這張條件單'],
    ])('%s: says both may exist', async (_name, arrange, reason) => {
        arrange();
        const outcome = await finish();
        expect(outcome.ok).toBe(false);
        expect(outcome.text).toContain(reason);
        expect(outcome.text).toContain('取消舊的那一張');
    });

    it('waits before the first look: the backend shares reads made within a second', async () => {
        vi.useFakeTimers();
        const seen = awaitExitComparing(account, 'TMFA7', 'NEW');
        await vi.advanceTimersByTimeAsync(1100);
        expect(m.lines).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(200);
        expect(await seen).toBe('comparing');
    });

    it('does not wait forever for a query the service never answers', async () => {
        vi.useFakeTimers();
        m.lines.mockReset().mockReturnValue(new Promise(() => {}));
        const seen = awaitExitComparing(account, 'TMFA7', 'NEW', [10, 10], 500);
        await vi.advanceTimersByTimeAsync(10 + 500 + 10 + 500);
        expect(await seen).toBe('unread');
        expect(m.lines).toHaveBeenCalledTimes(2);
    });
});
