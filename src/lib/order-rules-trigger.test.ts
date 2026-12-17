import { describe, expect, it } from 'vitest';

import { checkTriggerOrder, type TriggerIntent } from './order-rules';
import type { ContractBase } from './types/contract';

const stk = { code: '2330', security_type: 'STK', exchange: 'TSE', day_trade: 'Yes', limit_up: 1100, limit_down: 900, update_date: '2026-12-17' } as unknown as ContractBase;
const base: TriggerIntent = { price: 950, action: 'Sell', quantity: 1, kind: 'stop' };
const shioaji = { broker: 'shioaji' as const };
const fubon = { broker: 'fubon' as const };
const check = (t: TriggerIntent, info: object = shioaji) => checkTriggerOrder(stk, t, info)?.message ?? null;

describe('觸價單建立時以下單規則檢查觸發後要送的單', () => {
    it('觸價後限價、價格不偏移：觸發價要在跳動檔位上', () => {
        expect(check({ ...base, send: { type: 'LMT', ticks: 0 }, price: 950.5 })).toContain('跳動檔位');
        expect(check({ ...base, send: { type: 'LMT', ticks: 0 }, price: 950 })).toBeNull();
    });
    it('偏移幾檔的限價、市價：觸發時才算價格，建立時不以價格擋', () => {
        expect(check({ ...base, send: { type: 'LMT', ticks: 2 }, price: 950.5 })).toBeNull();
        expect(check({ ...base, price: 950.5 })).toBeNull();
    });
    it('觸發可能在別天：漲跌停不在建立時擋', () => {
        expect(check({ ...base, send: { type: 'LMT', ticks: 0 }, price: 1200 })).toBeNull();
    });
    it('富邦：信用、當沖先賣的觸價單建立時就擋', () => {
        expect(check({ ...base, orderCond: 'MarginTrading', action: 'Buy' }, fubon)).toContain('富邦');
        expect(check({ ...base, daytradeShort: true }, fubon)).toContain('富邦');
        expect(check(base, fubon)).toBeNull();
    });
    it('零股的二擇一「成交量」模式仍以限價 ROD 送出，建立時不擋', () => {
        expect(check({ ...base, orderLot: 'IntradayOdd', quantity: 300, group: 'g', ocoMode: 'fill' })).toBeNull();
    });
    it('到價警示不檢查', () => {
        expect(check({ ...base, kind: 'alert', price: 950.5, send: { type: 'LMT', ticks: 0 } })).toBeNull();
    });
});
