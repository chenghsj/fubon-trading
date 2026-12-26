import { describe, expect, it } from 'vitest';
import type { BlockType } from './workspace';
import { panelGate } from './panel-gate';

const shioaji = { broker: 'shioaji' } as const;
const fubon = { broker: 'fubon', native_panel_api: 1, mode: 'paper' } as const;
const STK = { security_type: 'STK' };
const IND = { security_type: 'IND' };
const WRT = { security_type: 'WRT' };
const OPT = { security_type: 'OPT' };
const COMBO = { security_type: 'FUT', combo: {} };

describe('panelGate：面板可用性', () => {
    it('服務功能還沒讀到：一律讀取中', () => {
        expect(panelGate('chart', null, STK)).toEqual({ kind: 'loading' });
        expect(panelGate('fubonaccount', undefined, null)).toEqual({ kind: 'loading' });
    });

    it('富邦原生 API 面板交給面板自己顯示，不論券商與商品', () => {
        expect(panelGate('fubonaccount', shioaji, IND)).toEqual({ kind: 'fubonApi', panel: 'fubonaccount' });
        expect(panelGate('fuboncredit', fubon, COMBO)).toEqual({ kind: 'fubonApi', panel: 'fuboncredit' });
    });

    it('條件單管理：富邦開券商條件單，其他券商用 App 內的面板', () => {
        expect(panelGate('conditional', fubon, IND)).toEqual({ kind: 'fubonApi', panel: 'fuboncondition' });
        expect(panelGate('conditional', shioaji, STK)).toBeNull();
        expect(panelGate('conditional', null, STK)).toEqual({ kind: 'loading' });
    });

    it.each([
        ['warrants', fubon, STK, '尚未轉接完整權證清單與標的篩選'],
        ['pnl', { broker: 'fubon', mode: 'live' }, null, '尚未支援完整的券商證券／期貨歷史損益；請使用券商帳務查詢'],
        ['autotrade', { broker: 'fubon', mode: 'live' }, null, '自動交易只支援 Paper／Sandbox'],
        ['ticket', fubon, OPT, '富邦選擇權交易級距尚未完成；此商品目前僅供唯讀行情'],
    ] as const)('%s：券商／模式不支援', (type, info, contract, message) => {
        expect(panelGate(type, info, contract)).toEqual({ kind: 'unavailable', message });
    });

    it.each([
        ['depth', '指數 Quote 行情不含五檔委託資料'],
        ['depthmap', '指數 Quote 行情不含五檔委託資料'],
        ['tape', '指數沒有即時 Tick 串流，此面板不支援盤中更新'],
        ['volprofile', '指數沒有即時 Tick 串流，此面板不支援盤中更新'],
        ['flash', '指數商品不可下單'],
        ['grid', '指數商品不可下單'],
        ['oddspread', '指數商品不可下單'],
    ] as const)('指數商品的 %s：%s', (type, message) => {
        expect(panelGate(type, shioaji, IND)).toEqual({ kind: 'index', message });
    });

    it('權證：沒有整零價差與網格', () => {
        expect(panelGate('oddspread', shioaji, WRT)).toMatchObject({ kind: 'quickOrder' });
        expect(panelGate('grid', shioaji, WRT)).toMatchObject({ kind: 'quickOrder' });
        expect(panelGate('flash', shioaji, WRT)).toBeNull();
    });

    it('組合商品：下單面板導向組合單', () => {
        for (const type of ['ticket', 'grid', 'flash', 'oddspread'] as const) {
            expect(panelGate(type, shioaji, COMBO)).toEqual({ kind: 'combo', message: '組合商品請使用「組合單」面板下單' });
        }
        expect(panelGate('chart', shioaji, COMBO)).toBeNull();
    });

    it('順序：券商不支援優先於商品限制（富邦整零價差在指數上報券商原因）', () => {
        expect(panelGate('oddspread', fubon, IND)).toMatchObject({ kind: 'unavailable' });
    });

    it('沒有商品時只看券商：行情與帳務面板可用', () => {
        expect(panelGate('chart', shioaji, null)).toBeNull();
        expect(panelGate('dock', fubon, null)).toBeNull();
    });

    it('彈出視窗先處理、不需要商品的面板，在任何商品下都不會被商品限制擋下（兩個視窗的順序一致）', () => {
        const contracts = [STK, IND, WRT, OPT, COMBO];
        for (const type of ['pnl', 'holdingmap', 'optchain', 'combo', 'combolist'] as BlockType[]) {
            for (const c of contracts) {
                const gate = panelGate(type, shioaji, c);
                expect(gate === null || gate.kind === 'unavailable').toBe(true);
            }
        }
    });
});
