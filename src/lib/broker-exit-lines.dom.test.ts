// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    fetch: vi.fn(), events: new Map<string, (raw: string) => void>(), status: 'live', statusListener: () => {},
}));
vi.mock('./shioaji', () => ({ fetchConditionLines: m.fetch }));
vi.mock('./server-info-store', () => ({ knownServerInfo: () => ({ instance_id: 'i', mode: 'live' }) }));
vi.mock('./stream', () => ({
    onStreamEvent: (name: string, cb: (raw: string) => void) => { m.events.set(name, cb); return () => m.events.delete(name); },
    getStreamStatus: () => m.status,
    subscribeStatusStore: (cb: () => void) => { m.statusListener = cb; return () => {}; },
}));

import { announceConditionChange } from './condition-change';
import { exitLineRow, exitLineTitle, exitLinesSummary, getExitLines, knownNoExitLines, refreshExitLines, subscribeExitLines, type BrokerExitLine, type ExitLinesTarget } from './broker-exit-lines';

const target = (code = 'TMFL6', environment = 'live'): ExitLinesTarget => ({ environment, code, account: { account_type: 'F', broker_id: 'B', account_id: '1' } });
const line = (over: Partial<BrokerExitLine> = {}): BrokerExitLine => ({
    id: 'G1:0', guid: 'G1', kind: 'stop', basis: '成交價', comparison: '<=', price: 22280, combined: false,
    side: 'Sell', quantity: 2, unit: '口', session: 'regular', state: 'comparing', status: '洗價中(Y)', ...over,
});
const result = (over = {}) => ({ conditions: [line()], unreadable: 0, failed: [], fetched_at: '', ...over });
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
let stops: (() => void)[] = [];
const open = (t = target()) => { const stop = subscribeExitLines(t, () => {}); stops.push(stop); return stop; };

beforeEach(() => { vi.useFakeTimers(); m.fetch.mockReset().mockResolvedValue(result()); m.status = 'live'; });
afterEach(() => { stops.forEach(s => s()); stops = []; vi.useRealTimers(); });

it('charts of the same contract share one read, and nothing polls', async () => {
    open(); open();
    await settle();
    expect(m.fetch).toHaveBeenCalledTimes(1);
    expect(getExitLines(target()).result?.conditions).toHaveLength(1);
    await settle(30 * 60_000);
    expect(m.fetch).toHaveBeenCalledTimes(1);
});

it('switching contract reads the new one and ignores the late answer for the old one', async () => {
    let late!: (v: unknown) => void;
    m.fetch.mockReturnValueOnce(new Promise(r => { late = r; }));
    const stop = open(target('TMFL6'));
    open(target('TMFA7'));
    stop();
    late(result());
    await settle();
    expect(getExitLines(target('TMFL6')).result).toBeNull();
    expect(m.fetch).toHaveBeenLastCalledWith(target().account, 'TMFA7');
});

it('a submission and a burst of broker reports are coalesced', async () => {
    open(); await settle(); m.fetch.mockClear();
    announceConditionChange();
    for (let i = 0; i < 10; i++) m.events.get('fubon_reconcile_required')!('{"reason":"broker_order"}');
    await settle(1000);
    expect(m.fetch).toHaveBeenCalledTimes(1);
    await settle(20_000);
    expect(m.fetch).toHaveBeenCalledTimes(2); // 一次補查，之後停止
});

it('a failed read drops the lines, says unknown, and retries with backoff', async () => {
    open(); await settle();
    m.fetch.mockRejectedValue(new Error('流量控管'));
    refreshExitLines(target()); await settle();
    const view = getExitLines(target());
    expect(view.result).toBeNull();
    expect(exitLinesSummary(view, true)).toEqual({ text: '富邦條件單：未知（查詢失敗）', unknown: true });
    m.fetch.mockClear().mockResolvedValue(result({ conditions: [] }));
    await settle(5000);
    expect(m.fetch).toHaveBeenCalledTimes(1);
    expect(exitLinesSummary(getExitLines(target()), true).text).toMatch(/^富邦條件單：無/);
    await settle(10 * 60_000);
    expect(m.fetch).toHaveBeenCalledTimes(1);
});

it('reconnecting after a gap reads again', async () => {
    open(); await settle(); m.fetch.mockClear();
    m.status = 'down'; m.statusListener();
    m.status = 'live'; m.statusListener();
    await settle(1000);
    expect(m.fetch).toHaveBeenCalledTimes(1);
});

it('returning to the window reads again only when the answer is old', async () => {
    open(); await settle(); m.fetch.mockClear();
    window.dispatchEvent(new Event('focus')); await settle(2000);
    expect(m.fetch).not.toHaveBeenCalled();
    await settle(60_000);
    window.dispatchEvent(new Event('focus')); await settle(2000);
    expect(m.fetch).toHaveBeenCalledTimes(1);
});

it('a read that hangs turns into unknown instead of leaving the old lines', async () => {
    open(); await settle();
    m.fetch.mockReturnValue(new Promise(() => {}));
    refreshExitLines(target());
    await settle(20_000);
    expect(getExitLines(target())).toMatchObject({ result: null, error: '富邦太久沒有回覆' });
});

it('a malformed answer (older service) is unknown, not none', async () => {
    m.fetch.mockResolvedValue({});
    open(); await settle();
    expect(exitLinesSummary(getExitLines(target()), true).unknown).toBe(true);
});

it('partial knowledge never reads as none', () => {
    const view = (over: object) => ({ loading: false, error: null, at: null, result: result({ conditions: [], ...over }) });
    const night = { session: 'afterhours' as const, message: 'x' };
    expect(exitLinesSummary(view({ failed: [night] }), true)).toEqual({ text: '富邦條件單：已知 0 張 · 夜盤未知（查詢失敗）', unknown: true });
    expect(exitLinesSummary(view({ failed: [night, { session: 'regular', message: 'x' }] }), true).text).toBe('富邦條件單：未知（查詢失敗）');
    expect(exitLinesSummary(view({ failed: [{ session: 'regular', message: 'x' }] }), false).text).toBe('富邦條件單：未知（查詢失敗）');
    expect(exitLinesSummary(view({ unreadable: 2 }), true)).toEqual({ text: '富邦條件單：已知 0 張 · 2 張無法判讀', unknown: true });
    expect(exitLinesSummary(view({}), true)).toEqual({ text: '富邦條件單：無', unknown: false });
});

it('line text states direction, quantity, session and doubt', () => {
    expect(exitLineTitle(line(), true)).toBe('富邦停損 ≤ 賣2口 日盤');
    vi.setSystemTime(new Date('2026-12-26T10:00:00+08:00'));
    expect(exitLineRow(line({ end: '2027-01-02' }), true)).toBe('富邦停損 ≤22,280 賣2口 日盤 至1/2');
    expect(exitLineTitle(line({ end: '2026-12-26' }), true)).toContain('至12/26（最後一天）');
    expect(exitLineTitle(line({ end: '2026-12-25' }), true)).toContain('至12/25（已過期）');
    expect(exitLineRow(line({ kind: 'take', comparison: '>=', session: 'afterhours', state: 'pending' }), true)).toBe('富邦停利 ≥22,280 賣2口 夜盤 未生效');
    expect(exitLineTitle(line({ unit: '張', kind: 'other', side: null, quantity: null, combined: true, basis: '買進價' }), false)).toBe('富邦條件單 買進價 ≤ 方向不明數量不明 另有條件');
    expect(exitLineTitle(line({ session: null, state: 'unknown', status: '處理中' }), true)).toBe('富邦停損 ≤ 賣2口 盤別不明 待確認（處理中）');
});

it('only a complete, settled answer counts as known to have none', async () => {
    const t = target('TMFL6', JSON.stringify(['i', 'live']));
    const known = () => knownNoExitLines(t.account, 'TMFL6');
    vi.setSystemTime(Date.now() + 86_400_000); // 前面測試的條件單異動已過
    expect(known()).toBe(false); // 沒有圖表在看
    m.fetch.mockResolvedValue(result({ conditions: [] }));
    open(t);
    expect(known()).toBe(false); // 查詢中
    await settle();
    expect(known()).toBe(true);
    for (const other of [result(), result({ conditions: [], unreadable: 1 }), result({ conditions: [], failed: [{ session: 'regular', message: 'x' }] })]) {
        m.fetch.mockResolvedValue(other);
        refreshExitLines(t);
        await settle();
        expect(known()).toBe(false);
    }
});

it('right after a condition is sent, an earlier or too early "none" is not trusted', async () => {
    const t = target('TMFL6', JSON.stringify(['i', 'live']));
    const known = () => knownNoExitLines(t.account, 'TMFL6');
    m.fetch.mockResolvedValue(result({ conditions: [] }));
    vi.setSystemTime(Date.now() + 2 * 86_400_000); // 前面測試的條件單異動已過
    open(t);
    await settle();
    expect(known()).toBe(true);
    announceConditionChange();
    expect(known()).toBe(false);
    await settle(1000); // 第一次重查，富邦可能還沒列出
    expect(m.fetch).toHaveBeenCalledTimes(2);
    expect(known()).toBe(false);
    await settle(20_000);
    expect(known()).toBe(true);
    await settle(60_000); // 手機可能已設定條件單，這裡不會收到通知
    expect(known()).toBe(false);
});
