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
    it('keeps statement fees and only user-changed trade review values', () => {
        const contractFees = { TMF: { product: 'TMF', feePerSide: 12, source: 'statement', updatedAt: '2026-11-15' } };
        const futuresCost = { fee_micro_per_lot: 30, fee_stock_per_lot: 36, fee_per_lot: 28, tax_rate_pct: 0.002 };
        expect(migrateLegacyCosts(contractFees, futuresCost, at)).toEqual({ fees: {
            TMF: { perSide: 12, source: 'statement', updatedAt: '2026-11-15' },
            STOCK_FUT: { perSide: 18, source: 'manual', updatedAt: at },
        } });
    });
    it('maps the old "other futures" fee to TXF, MXF and other futures', () => {
        const migrated = migrateLegacyCosts(null, { fee_micro_per_lot: 28, fee_stock_per_lot: 40, fee_per_lot: 50, tax_rate_pct: 0.003 }, at);
        expect(migrated.fees).toEqual({
            TXF: { perSide: 25, source: 'manual', updatedAt: at },
            MXF: { perSide: 25, source: 'manual', updatedAt: at },
            OTHER_FUT: { perSide: 25, source: 'manual', updatedAt: at },
        });
        expect(migrated.taxRate).toBeCloseTo(0.00003, 12);
    });
    it('ignores malformed values', () => {
        expect(migrateLegacyCosts({ TMF: { product: 'MXF', feePerSide: 12, source: 'statement', updatedAt: 'x' } },
            { fee_per_lot: -2, fee_micro_per_lot: 'x', tax_rate_pct: 5 }, at)).toEqual({ fees: {} });
    });
});

describe('cost settings store', () => {
    let saved: Map<string, string>;
    const current = vi.hoisted(() => ({ info: { broker: 'fubon', mode: 'paper' } as { broker: string; mode: string } }));
    vi.mock('./server-info-store', () => ({ knownServerInfo: () => current.info }));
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
        expect(costs.feeSetting('MXF')).toEqual({ perSide: 16, source: 'statement' });
        expect(saved.get('fubon.contract-fees.v1')).toBe(legacy);
        expect(JSON.parse(saved.get('fubon.costs.v1')!).fees.MXF.perSide).toBe(16);
        saved.set('fubon.contract-fees.v1', '{}');
        vi.resetModules();
        expect((await import('./costs')).feeSetting('MXF').perSide).toBe(16);
    });
    it('persists statement fees per product and resets to defaults', async () => {
        const costs = await import('./costs');
        expect(costs.statementFee('TMF')).toBeNull();
        expect(costs.feeSetting('TMF')).toEqual({ perSide: 14, source: 'default' });
        costs.setFeePerSide('TMF', 12, 'statement');
        expect(costs.statementFee('TMF')).toMatchObject({ perSide: 12, source: 'statement' });
        expect(costs.statementFee('MXF')).toBeNull();
        vi.resetModules();
        const reloaded = await import('./costs');
        expect(reloaded.statementFee('TMF')?.perSide).toBe(12);
        reloaded.setFeePerSide('TMF', 13, 'manual');
        expect(reloaded.statementFee('TMF')).toBeNull();
        expect(reloaded.feeSetting('TMF')).toEqual({ perSide: 13, source: 'manual' });
        reloaded.resetFee('TMF');
        expect(reloaded.feeSetting('TMF')).toEqual({ perSide: 14, source: 'default' });
    });
    it('rejects invalid fees and keeps the previous value when saving fails', async () => {
        const costs = await import('./costs');
        costs.setFeePerSide('TMF', 12, 'statement');
        expect(() => costs.setFeePerSide('TMF', NaN, 'statement')).toThrow('有效');
        expect(() => costs.setFeePerSide('TMF', 1001, 'statement')).toThrow('有效');
        expect(() => costs.setFeePerSide('TX' as never, 12, 'statement')).toThrow('有效');
        vi.stubGlobal('localStorage', { setItem: () => { throw new Error('storage unavailable'); } });
        expect(() => costs.setFeePerSide('TMF', 16, 'statement')).toThrow('storage unavailable');
        expect(costs.statementFee('TMF')?.perSide).toBe(12);
    });
    it('sends saved or default per-product costs to paper orders only', async () => {
        const costs = await import('./costs');
        costs.setFeePerSide('TMF', 12, 'statement');
        expect(costs.paperCostPayload({ code: 'TMFK6', security_type: 'FUT' })).toEqual({ paper_cost: { fee_per_side: 12, tax_rate: .00002, fee_source: 'statement' } });
        expect(costs.paperCostPayload({ code: 'MXFK6', security_type: 'FUT' })).toEqual({ paper_cost: { fee_per_side: 14, tax_rate: .00002, fee_source: 'assumed' } });
        costs.setFeePerSide('TXF', 18, 'manual');
        expect(costs.paperCostPayload({ code: 'TXFK6', security_type: 'FUT' }).paper_cost).toMatchObject({ fee_per_side: 18, fee_source: 'assumed' });
        for (const mode of ['sandbox', 'live', 'demo']) {
            current.info.mode = mode;
            expect(costs.paperCostPayload({ code: 'TMFK6', security_type: 'FUT' })).toEqual({});
        }
        current.info = { broker: 'shioaji', mode: 'paper' };
        expect(costs.paperCostPayload({ code: 'TMFK6', security_type: 'FUT' })).toEqual({});
        current.info = { broker: 'fubon', mode: 'paper' };
        expect(costs.paperCostPayload({ code: '2330', security_type: 'STK' })).toEqual({});
        expect(costs.paperCostPayload({ code: 'TXO12345K6', security_type: 'OPT' })).toEqual({});
    });
    it('builds the round-trip trade review payload from the same settings', async () => {
        const costs = await import('./costs');
        expect(costs.tradeReviewCostPayload()).toEqual({
            fee_per_lot: 28, fee_micro_per_lot: 28, fee_stock_per_lot: 40,
            fee_index_per_lot: { TXF: 28, MXF: 28, TMF: 28 }, tax_rate_pct: 0.002,
        });
        costs.setFeePerSide('TMF', 12, 'statement');
        costs.setFuturesTaxRate(0.00003);
        expect(costs.tradeReviewCostPayload()).toMatchObject({ fee_micro_per_lot: 24, fee_index_per_lot: { TMF: 24 } });
        expect(costs.tradeReviewCostPayload().tax_rate_pct).toBeCloseTo(0.003, 12);
    });
});
