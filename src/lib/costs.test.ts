import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import golden from '../../server/tests/fixtures/costs.json';
import {
    DEFAULT_FEE_PER_SIDE, FEE_KEYS, futuresTax, INDEX_FUTURES_TAX_RATE, migrateLegacyCosts, roundHalfUp, sideFee,
    stockSellTax, stockTradeFee,
} from './costs';

// Python 以同一份 fixture 測 server/fubon_bridge/costs.py（tests/test_costs.py）
describe('shared golden cases', () => {
    it('defaults match Python', () => {
        expect(DEFAULT_FEE_PER_SIDE).toEqual(golden.defaults.fee_per_side);
        expect(INDEX_FUTURES_TAX_RATE).toBe(golden.defaults.index_futures_tax_rate);
        expect([...FEE_KEYS].sort()).toEqual(Object.keys(golden.defaults.fee_per_side).sort());
    });
    it.each(golden.round_half_up)('roundHalfUp($x)', ({ x, expected }) => expect(roundHalfUp(x)).toBe(expected));
    it('uses floor(x + .5), which differs from Math.round only at float edges', () => {
        expect(roundHalfUp(0.49999999999999994)).toBe(1);
        expect(Math.round(0.49999999999999994)).toBe(0);
    });
    it.each(golden.futures_tax)('futuresTax: $name', ({ price, multiplier, tax_rate, quantity, expected }) =>
        expect(futuresTax(price, multiplier, tax_rate, quantity)).toBe(expected));
    it.each(golden.futures_tax_pct)('trade review percent rate: $name', ({ price, multiplier, tax_rate_pct, expected }) =>
        expect(futuresTax(price, multiplier, tax_rate_pct / 100)).toBe(expected));
    it.each(golden.fee)('sideFee: $name', ({ fee_per_side, quantity, expected }) => expect(sideFee(fee_per_side, quantity)).toBe(expected));
    it.each(golden.stock_trade_fee)('stockTradeFee: $name', ({ notional_cents, odd, discount, min_fee, expected }) =>
        expect(stockTradeFee(notional_cents, { odd, discount, ...(min_fee === null ? {} : { minFee: min_fee }) })).toBe(expected));
    it.each(golden.stock_sell_tax)('stockSellTax: $name', ({ notional_cents, tax_rate, expected }) =>
        expect(stockSellTax(notional_cents, tax_rate)).toBe(expected));
});

describe('legacy settings migration', () => {
    const at = '2026-12-16T00:00:00.000Z';
    it('keeps statement fees and user-changed trade review values side by side', () => {
        const contractFees = { TMF: { product: 'TMF', feePerSide: 12, source: 'statement', updatedAt: '2026-11-15' } };
        const futuresCost = { fee_micro_per_lot: 30, fee_stock_per_lot: 36, fee_per_lot: 28, tax_rate_pct: 0.002 };
        expect(migrateLegacyCosts(contractFees, futuresCost, at)).toEqual({ fees: {
            TMF: { manual: { perSide: 15, updatedAt: at }, statement: { perSide: 12, updatedAt: '2026-11-15' } },
            STOCK_FUT: { manual: { perSide: 18, updatedAt: at } },
        } });
    });
    it('maps the old "other futures" fee to TXF, MXF and other futures, up to the backend 100,000 round-trip limit', () => {
        const migrated = migrateLegacyCosts(null, { fee_micro_per_lot: 28, fee_stock_per_lot: 100_000, fee_per_lot: 5000, tax_rate_pct: 0.003 }, at);
        expect(migrated.fees).toEqual({
            TXF: { manual: { perSide: 2500, updatedAt: at } },
            MXF: { manual: { perSide: 2500, updatedAt: at } },
            OTHER_FUT: { manual: { perSide: 2500, updatedAt: at } },
            STOCK_FUT: { manual: { perSide: 50_000, updatedAt: at } },
        });
        expect(migrated.reviewTaxRate).toBeCloseTo(0.00003, 12);
    });
    it('ignores malformed values', () => {
        expect(migrateLegacyCosts({ TMF: { product: 'MXF', feePerSide: 12, source: 'statement', updatedAt: 'x' } },
            { fee_per_lot: -2, fee_micro_per_lot: 'x', fee_stock_per_lot: 100_002, tax_rate_pct: 5 }, at)).toEqual({ fees: {} });
    });
});

describe('cost settings store', () => {
    let saved: Map<string, string>;
    const current = { info: { broker: 'fubon', mode: 'paper' } };
    beforeEach(() => {
        vi.resetModules(); saved = new Map();
        current.info = { broker: 'fubon', mode: 'paper' };
        vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    });
    afterEach(() => vi.unstubAllGlobals());

    it('migrates legacy keys once into the new key, leaving the old keys untouched', async () => {
        const legacy = JSON.stringify({ MXF: { product: 'MXF', feePerSide: 16, source: 'statement', updatedAt: '2026-11-15' } });
        saved.set('fubon.contract-fees.v1', legacy);
        const costs = await import('./costs');
        expect(costs.planFee('MXF')).toEqual({ perSide: 16, source: 'statement' });
        expect(saved.get('fubon.contract-fees.v1')).toBe(legacy);
        expect(JSON.parse(saved.get('fubon.costs.v2')!).fees.MXF.statement.perSide).toBe(16);
        saved.set('fubon.contract-fees.v1', '{}');
        vi.resetModules();
        expect((await import('./costs')).planFee('MXF').perSide).toBe(16);
    });
    it('recovers settings saved in the single-slot v1 format of #58, filling gaps from the legacy keys', async () => {
        const v1 = JSON.stringify({ fees: {
            TMF: { perSide: 12, source: 'statement', updatedAt: '2026-12-16T12:00:00Z' },
            MXF: { perSide: 13, source: 'manual', updatedAt: '2026-12-16T12:00:00Z' },
            TXF: { perSide: 2000, source: 'statement', updatedAt: 'x' },
        }, taxRate: 0.00003 });
        saved.set('fubon.costs.v1', v1);
        // v1 曾以對帳單值蓋掉微台手動值；手動值由舊鍵補回
        saved.set('fubon.futuresCost.v1', JSON.stringify({ fee_micro_per_lot: 30, fee_stock_per_lot: 40, fee_per_lot: 28, tax_rate_pct: 0.002 }));
        const costs = await import('./costs');
        expect(costs.planFee('TMF')).toEqual({ perSide: 12, source: 'statement' });
        expect(costs.reviewFee('TMF')).toEqual({ perSide: 15, source: 'manual' });
        expect(costs.reviewFee('MXF')).toEqual({ perSide: 13, source: 'manual' });
        expect(costs.planFee('MXF')).toEqual({ perSide: 14, source: 'default' });
        expect(costs.planFee('TXF')).toEqual({ perSide: 14, source: 'default' });
        expect(costs.reviewTaxRate()).toBe(0.00003);
        expect(saved.get('fubon.costs.v1')).toBe(v1);
        expect(JSON.parse(saved.get('fubon.costs.v2')!).fees.TMF).toMatchObject({ statement: { perSide: 12 }, manual: { perSide: 15 } });
    });
    it('still migrates the legacy keys when v1 holds nothing usable', async () => {
        saved.set('fubon.costs.v1', JSON.stringify({ fees: { TMF: { perSide: 'x', source: 'statement' } } }));
        saved.set('fubon.contract-fees.v1', JSON.stringify({ TMF: { product: 'TMF', feePerSide: 11, source: 'statement', updatedAt: '2026-11-15' } }));
        const costs = await import('./costs');
        expect(costs.planFee('TMF')).toEqual({ perSide: 11, source: 'statement' });
    });
    it('keeps statement and trade review fees separate', async () => {
        const costs = await import('./costs');
        expect(costs.statementFee('TMF')).toBeNull();
        expect(costs.planFee('TMF')).toEqual({ perSide: 14, source: 'default' });
        expect(costs.reviewFee('TMF')).toEqual({ perSide: 14, source: 'default' });
        costs.setStatementFee('TMF', 12);
        expect(costs.statementFee('TMF')).toMatchObject({ perSide: 12 });
        expect(costs.reviewFee('TMF')).toEqual({ perSide: 14, source: 'default' });
        costs.setManualFee('TMF', 15);
        // 交易檢討欄位不會覆寫對帳單核對值
        expect(costs.planFee('TMF')).toEqual({ perSide: 12, source: 'statement' });
        expect(costs.reviewFee('TMF')).toEqual({ perSide: 15, source: 'manual' });
        vi.resetModules();
        const reloaded = await import('./costs');
        expect(reloaded.planFee('TMF')).toEqual({ perSide: 12, source: 'statement' });
        reloaded.resetManualFee('TMF');
        expect(reloaded.reviewFee('TMF')).toEqual({ perSide: 14, source: 'default' });
        expect(reloaded.statementFee('TMF')?.perSide).toBe(12);
        expect(reloaded.statementFee('MXF')).toBeNull();
    });
    it('rejects invalid fees and keeps the previous value when saving fails', async () => {
        const costs = await import('./costs');
        costs.setStatementFee('TMF', 12);
        expect(() => costs.setStatementFee('TMF', NaN)).toThrow('有效');
        expect(() => costs.setStatementFee('TMF', 1001)).toThrow('有效');
        expect(() => costs.setStatementFee('TX' as never, 12)).toThrow('有效');
        expect(() => costs.setManualFee('TMF', 50_001)).toThrow('有效');
        costs.setManualFee('TMF', 50_000);
        vi.stubGlobal('localStorage', { setItem: () => { throw new Error('storage unavailable'); } });
        expect(() => costs.setStatementFee('TMF', 16)).toThrow('storage unavailable');
        expect(costs.statementFee('TMF')?.perSide).toBe(12);
    });
    it('sends statement or default costs with the statutory tax rate to paper orders only', async () => {
        const costs = await import('./costs');
        costs.setStatementFee('TMF', 12);
        costs.setManualFee('TXF', 18);
        costs.setReviewTaxRate(0.00003);
        expect(costs.paperCostPayload({ code: 'TMFK6', security_type: 'FUT' }, current.info)).toEqual({ paper_cost: { fee_per_side: 12, tax_rate: .00002, fee_source: 'statement' } });
        expect(costs.paperCostPayload({ code: 'MXFK6', security_type: 'FUT' }, current.info)).toEqual({ paper_cost: { fee_per_side: 14, tax_rate: .00002, fee_source: 'assumed' } });
        // 交易檢討的手動費率與稅率不進 paper
        expect(costs.paperCostPayload({ code: 'TXFK6', security_type: 'FUT' }, current.info)).toEqual({ paper_cost: { fee_per_side: 14, tax_rate: .00002, fee_source: 'assumed' } });
        for (const mode of ['sandbox', 'live', 'demo']) {
            current.info.mode = mode;
            expect(costs.paperCostPayload({ code: 'TMFK6', security_type: 'FUT' }, current.info)).toEqual({});
        }
        current.info = { broker: 'shioaji', mode: 'paper' };
        expect(costs.paperCostPayload({ code: 'TMFK6', security_type: 'FUT' }, current.info)).toEqual({});
        current.info = { broker: 'fubon', mode: 'paper' };
        expect(costs.paperCostPayload({ code: '2330', security_type: 'STK' }, current.info)).toEqual({});
        expect(costs.paperCostPayload({ code: 'TXO12345K6', security_type: 'OPT' }, current.info)).toEqual({});
    });
    it('builds the round-trip trade review payload from manual fees, ignoring statement fees', async () => {
        const costs = await import('./costs');
        expect(costs.tradeReviewCostPayload()).toEqual({
            fee_per_lot: 28, fee_micro_per_lot: 28, fee_stock_per_lot: 40,
            fee_index_per_lot: { TXF: 28, MXF: 28, TMF: 28 }, tax_rate_pct: 0.002,
        });
        costs.setStatementFee('TMF', 12);
        costs.setManualFee('MXF', 13);
        costs.setReviewTaxRate(0.00003);
        expect(costs.tradeReviewCostPayload()).toMatchObject({ fee_micro_per_lot: 28, fee_index_per_lot: { TMF: 28, MXF: 26 } });
        expect(costs.tradeReviewCostPayload().tax_rate_pct).toBeCloseTo(0.003, 12);
    });
});

describe('auto trading defaults', () => {
    beforeEach(() => {
        vi.resetModules();
        const saved = new Map<string, string>();
        vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) });
    });
    afterEach(() => vi.unstubAllGlobals());
    it('use the statement fee or default and the statutory tax, never trade review settings', async () => {
        const costs = await import('./costs');
        costs.setManualFee('TMF', 40);
        costs.setReviewTaxRate(0.0001);
        const { initialAutoConfig } = await import('./auto-trading');
        expect(initialAutoConfig()).toMatchObject({ fee_per_side: 14, fee_source: 'assumed', tax_rate: .00002 });
        costs.setStatementFee('TMF', 12);
        expect(initialAutoConfig()).toMatchObject({ fee_per_side: 12, fee_source: 'statement', tax_rate: .00002 });
    });
});
