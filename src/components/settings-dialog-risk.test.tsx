// @vitest-environment jsdom
// 手動下單確認被強制開啟時，開關旁要直接寫出原因，不能只藏在 title。
// 何時強制開啟由 src/lib/risk-live-confirm.test.ts 驗證；這裡只驗畫面。
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => {
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
    };
    return { risk: {} as { confirmManualOrders?: boolean; manualConfirmationRequired?: true } };
});
vi.mock('../lib/risk', () => ({ getDailyPnl: () => 0, setRiskSettings: vi.fn(), useRiskSettings: () => fixture.risk }));

import { RiskSection } from './settings-dialog';

const NOTE = '正式交易／環境未確認時強制開啟';
let view: ReactTestRenderer | undefined;
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); });
afterEach(async () => { await act(async () => view?.unmount()); view = undefined; });

const render = async () => { await act(async () => { view = create(createElement(RiskSection)); }); };
const manualSwitch = () => view!.root.find(n => n.props['aria-label'] === '手動下單確認' && 'disabled' in n.props);

it('強制開啟時在開關旁顯示原因，且開關不可切換', async () => {
    fixture.risk = { confirmManualOrders: true, manualConfirmationRequired: true };
    await render();
    expect(JSON.stringify(view!.toJSON())).toContain(NOTE);
    expect(manualSwitch().props.disabled).toBe(true);
});

it('可自行切換時不顯示強制說明', async () => {
    fixture.risk = { confirmManualOrders: false };
    await render();
    expect(JSON.stringify(view!.toJSON())).not.toContain(NOTE);
    expect(manualSwitch().props.disabled).toBeFalsy();
});
