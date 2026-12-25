// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import type { Trade } from './types/order';

const m = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('./trade', () => ({ notify: m.notify }));

const reason = '超過客戶可平倉口數(後檯)[8481301]';
const event = (changes: Record<string, unknown> = {}) => JSON.stringify({ id: 'B:A:2026/12/16:S9', code: 'TMFL6', action: 'Buy', quantity: 2, unit: '口', reason, ...changes });
const failed = (order: Record<string, unknown> = {}, status = 'Failed') => ({
    contract: { code: 'TMFL6', security_type: 'FUT' },
    order: { id: 'B:A:2026/12/16:S9', action: 'Buy', quantity: 2, custom_field: 'G00001', ...order }, status: { status, msg: reason },
}) as unknown as Trade;
let lib: typeof import('./condition-failure');

beforeEach(async () => { vi.clearAllMocks(); localStorage.clear(); vi.resetModules(); lib = await import('./condition-failure'); });

it('tells the user the stop did not go out, with the broker reason', () => {
    lib.onConditionFailedEvent(event());
    expect(m.notify).toHaveBeenCalledTimes(1);
    const notice = m.notify.mock.calls[0]![0] as { kind: string; title: string; body: string };
    expect(notice).toMatchObject({ kind: 'err', title: '條件單已觸發，但委託失敗' });
    expect(notice.body).toContain('TMFL6 買進 2 口');
    expect(notice.body).toContain(reason);
    expect(notice.body).toContain('平倉掛單占用');
});
it('reports one order once across the push, the order list and a reload', async () => {
    lib.onConditionFailedEvent(event());
    lib.reportConditionFailures([failed()]);
    vi.resetModules();
    (await import('./condition-failure')).reportConditionFailures([failed()]);
    expect(m.notify).toHaveBeenCalledTimes(1);
});
it('a live failure shows in every open window, the order list only once', async () => {
    lib.onConditionFailedEvent(event());
    vi.resetModules();
    const other = await import('./condition-failure');
    other.onConditionFailedEvent(event());
    other.reportConditionFailures([failed()]);
    expect(m.notify).toHaveBeenCalledTimes(2);
});
it('reports two different orders separately', () => {
    lib.onConditionFailedEvent(event());
    lib.onConditionFailedEvent(event({ id: 'B:A:2026/12/16:S10' }));
    expect(m.notify).toHaveBeenCalledTimes(2);
});
it('catches a failure that happened while the page was closed', () => {
    lib.reportConditionFailures([failed()]);
    expect((m.notify.mock.calls[0]![0] as { body: string }).body).toContain('今日稍早');
});
it('ignores other failed orders and condition orders that went out', () => {
    lib.reportConditionFailures([failed({ custom_field: 'FubonWeb' }), failed({ custom_field: undefined }), failed({}, 'Filled'), failed({}, 'Submitted')]);
    expect(m.notify).not.toHaveBeenCalled();
});
it.each(['', 'x', 'null', '{}', '{"id":3}'])('ignores an unreadable event %j', raw => {
    lib.onConditionFailedEvent(raw);
    expect(m.notify).not.toHaveBeenCalled();
});
