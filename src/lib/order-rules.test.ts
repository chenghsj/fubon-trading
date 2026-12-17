import { describe, expect, it } from 'vitest';
import { checkOrder, checkPriceChange, orderOptions, type OrderIntent, type OrderRule } from './order-rules';
import type { ContractBase } from './types/contract';

// 2026-12-17 10:00 台北
const NOW = new Date('2026-12-17T02:00:00Z');
const TODAY = '2026-12-17';

type C = Omit<ContractBase, 'exchange' | 'target_code'> & Partial<Pick<ContractBase, 'exchange' | 'target_code'>> & Record<string, unknown>;
const stk: C = { code: '2330', security_type: 'STK', day_trade: 'Yes', limit_up: 1100, limit_down: 900, update_date: TODAY };
const noDaytrade: C = { ...stk, code: '1101', day_trade: 'No' };
const etf: C = { code: '0050', security_type: 'STK', limit_up: 220, limit_down: 180, update_date: TODAY };
const wrt: C = { code: '030001', security_type: 'WRT', limit_up: 20, limit_down: 1, update_date: TODAY };
const foreignWrt: C = { code: '03001F', security_type: 'WRT' };
const fut: C = { code: 'TXFL6', security_type: 'FUT', tick: 1 };
const futUnknownTick: C = { code: 'XXFL6', security_type: 'FUT', tick_rule: 'never_loaded_rule' };
const opt: C = { code: 'TXO22000L6', security_type: 'OPT', tick: 1 };
const ind: C = { code: 'TSE001', security_type: 'IND' };

const shioaji = { broker: 'shioaji' as const };
const fubon = { broker: 'fubon' as const };

const lmt = (price: number, over: Partial<OrderIntent> = {}): OrderIntent =>
    ({ action: 'Buy', priceType: 'LMT', price, quantity: 1, orderType: 'ROD', ...over });
const mkt = (over: Partial<OrderIntent> = {}): OrderIntent =>
    ({ action: 'Buy', priceType: 'MKT', price: null, quantity: 1, orderType: 'IOC', ...over });

const asContract = (c: C) => c as ContractBase;
const ruleOf = (c: C, intent: OrderIntent, info: object | null = shioaji) => checkOrder(asContract(c), intent, info, NOW)?.rule ?? null;

describe('下單規則：一筆下單意圖能不能送出', () => {
    const cases: [string, C, OrderIntent, object | null, OrderRule | null][] = [
        ['股票限價在檔位上', stk, lmt(1000), shioaji, null],
        ['股票市價', stk, mkt(), shioaji, null],
        ['指數不可下單', ind, lmt(100), shioaji, 'notTradable'],
        // 跳動檔位：不偷改價格
        ['股票 500–1000 元每檔 1 元：1000.5 不在檔位上', stk, lmt(1000.5), shioaji, 'offTick'],
        ['浮點誤差不算不在檔位（0.1+0.2 類）', { ...stk, limit_up: 0, limit_down: 0 }, lmt(10.1 + 0.2), shioaji, null],
        ['ETF 未滿 50 元每檔 0.01', { ...etf, limit_up: 0 }, lmt(45.01), shioaji, null],
        ['ETF 50 元以上每檔 0.05', etf, lmt(200.01), shioaji, 'offTick'],
        ['權證走自己的升降單位（12.05 不在 0.1 檔上）', wrt, lmt(12.05), shioaji, 'offTick'],
        ['權證 12.1 在檔位上', wrt, lmt(12.1), shioaji, null],
        ['期貨固定 tick', fut, lmt(23001), shioaji, null],
        ['期貨固定 tick：小數價不在檔位上', fut, lmt(23001.5), shioaji, 'offTick'],
        ['期貨級距表未載入：不確定就不擋', futUnknownTick, lmt(23001.37), shioaji, null],
        ['ETN 等本地表不確定的代號：不以跳動檔位擋', { code: '020012', security_type: 'STK' }, lmt(45.01), shioaji, null],
        // 漲跌停：只在今天的現貨資料才擋
        ['超出今日漲停', stk, lmt(1105), shioaji, 'outsideLimit'],
        ['低於今日跌停', stk, lmt(895), shioaji, 'outsideLimit'],
        ['漲跌停是昨天的資料：不擋', { ...stk, update_date: '2026-12-16' }, lmt(1105), shioaji, null],
        ['剛好在漲停（浮點誤差）：可送', { ...stk, limit_up: 1100.0000000001 }, lmt(1100), shioaji, null],
        ['ETF 不以漲跌停擋（可能含國外成分）', { ...etf, limit_up: 190 }, lmt(200), shioaji, null],
        ['漲跌停未知（0）：不擋', { ...stk, limit_up: 0, limit_down: 0 }, lmt(1105), shioaji, null],
        ['期貨不以漲跌停擋（夜盤歸屬不明）', { ...fut, limit_up: 100, limit_down: 50, update_date: TODAY }, lmt(23001), shioaji, null],
        ['限價沒有價格', stk, { ...lmt(0), price: null }, shioaji, 'limitPrice'],
        // 權證
        ['權證不能零股', wrt, lmt(12.1, { orderLot: 'IntradayOdd', quantity: 100 }), shioaji, 'warrant'],
        ['權證不能信用', wrt, lmt(12.1, { orderCond: 'MarginTrading' }), shioaji, 'warrant'],
        ['外國標的權證不收市價', foreignWrt, mkt(), shioaji, 'warrant'],
        // 零股
        ['零股不能市價', stk, mkt({ orderLot: 'IntradayOdd', quantity: 100 }), shioaji, 'oddLot'],
        ['零股只能 ROD', stk, lmt(1000, { orderLot: 'IntradayOdd', quantity: 100, orderType: 'IOC' }), shioaji, 'oddLot'],
        ['零股 1～999 股', stk, lmt(1000, { orderLot: 'IntradayOdd', quantity: 1000 }), shioaji, 'oddLot'],
        // 信用方向
        ['融券只能賣', stk, lmt(1000, { orderCond: 'ShortSelling' }), shioaji, 'credit'],
        ['買單帶當沖先賣：拒絕，不默默拿掉', stk, lmt(1000, { daytradeShort: true }), shioaji, 'credit'],
        ['不可當沖的股票不能當沖先賣', noDaytrade, lmt(1000, { action: 'Sell', daytradeShort: true }), shioaji, 'credit'],
        ['可當沖的股票賣出當沖先賣', stk, lmt(1000, { action: 'Sell', daytradeShort: true }), shioaji, null],
        ['期貨不能帶信用條件', fut, lmt(23001, { orderCond: 'MarginTrading' }), shioaji, 'futuresCredit'],
        ['股票不能範圍市價', stk, mkt({ priceType: 'MKP' }), shioaji, 'stockMkp'],
        ['期貨範圍市價', fut, mkt({ priceType: 'MKP' }), shioaji, null],
        // 券商能力（富邦）
        ['富邦不收信用委託', stk, lmt(1000, { orderCond: 'MarginTrading' }), fubon, 'brokerCredit'],
        ['富邦不收當沖先賣', stk, lmt(1000, { action: 'Sell', daytradeShort: true }), fubon, 'brokerDaytradeShort'],
        ['富邦不收市價 ROD', stk, mkt({ orderType: 'ROD' }), fubon, 'brokerMarketRod'],
        ['永豐收市價 ROD', stk, mkt({ orderType: 'ROD' }), shioaji, null],
        ['富邦市價 IOC', stk, mkt(), fubon, null],
        ['富邦選擇權唯讀', opt, lmt(100), fubon, 'brokerOptions'],
        ['永豐選擇權可下', opt, lmt(100), shioaji, null],
        ['尚未取得 /info：不以券商能力擋', stk, lmt(1000, { orderCond: 'MarginTrading' }), null, null],
    ];
    it.each(cases)('%s', (_name, c, intent, info, rule) => {
        expect(ruleOf(c, intent, info)).toBe(rule);
    });

    it('盤後、週末是下一個交易日的預約單：不以今天的漲跌停擋', () => {
        const evening = new Date('2026-12-17T10:00:00Z'); // 18:00 台北
        const saturday = new Date('2026-12-19T02:00:00Z'); // 週六 10:00，富邦 update_date 是抓取日
        expect(checkOrder(asContract(stk), lmt(1105), shioaji, evening)).toBeNull();
        expect(checkOrder(asContract({ ...stk, update_date: '2026-12-19' }), lmt(1105), shioaji, saturday)).toBeNull();
    });

    it('每個問題都附完整說明', () => {
        expect(checkOrder(asContract(stk), lmt(1000.5), shioaji, NOW)?.message).toContain('不在跳動檔位上');
        expect(checkOrder(asContract(stk), lmt(1105), shioaji, NOW)?.message).toContain('900～1,100');
    });
});

describe('改價', () => {
    it.each([
        ['檔位上', stk, {}, 995, null],
        ['不在檔位上', stk, {}, 1000.5, 'offTick'],
        ['超出漲停', stk, {}, 1200, 'outsideLimit'],
        ['零股不能改價', stk, { order_lot: 'IntradayOdd' }, 1001, 'oddLotPriceChange'],
        ['權證升降單位', wrt, {}, 12.15, 'offTick'],
        ['無效價格', stk, {}, 0, 'limitPrice'],
    ] as const)('%s', (_n, c, order, price, rule) => {
        expect(checkPriceChange(asContract(c), order, price, NOW)?.rule ?? null).toBe(rule);
    });
});

describe('介面上能選的選項', () => {
    it('永豐股票：信用、當沖先賣、市價 ROD 都可選', () => {
        const o = orderOptions(asContract(stk), shioaji);
        expect(o.blocked).toBeNull();
        expect(o.creditBlocked('MarginTrading')).toBeNull();
        expect(o.daytradeShortBlocked).toBeNull();
        expect(o.orderTypeBlocked('ROD', { priceType: 'MKT' })).toBeNull();
    });
    it('富邦股票：信用、當沖先賣、市價 ROD 停用並附原因；現股、限價 ROD 照常', () => {
        const o = orderOptions(asContract(stk), fubon);
        expect(o.creditBlocked('Cash')).toBeNull();
        expect(o.creditBlocked('MarginTrading')).toContain('富邦');
        expect(o.daytradeShortBlocked).toContain('富邦');
        expect(o.orderTypeBlocked('ROD', { priceType: 'MKT' })).toContain('IOC');
        expect(o.orderTypeBlocked('IOC', { priceType: 'MKT' })).toBeNull();
        expect(o.orderTypeBlocked('ROD', { priceType: 'LMT' })).toBeNull();
    });
    it('零股：只能限價 ROD', () => {
        const o = orderOptions(asContract(stk), shioaji);
        expect(o.priceTypeBlocked('MKT', 'IntradayOdd')).not.toBeNull();
        expect(o.priceTypeBlocked('LMT', 'IntradayOdd')).toBeNull();
        expect(o.orderTypeBlocked('IOC', { priceType: 'LMT', lot: 'IntradayOdd' })).not.toBeNull();
        expect(o.priceTypeBlocked('MKT', 'Common')).toBeNull();
    });
    it('權證：沒有信用與當沖先賣；外國標的不能市價', () => {
        const w = orderOptions(asContract(wrt), shioaji);
        expect(w.creditBlocked('MarginTrading')).not.toBeNull();
        expect(w.daytradeShortBlocked).not.toBeNull();
        expect(w.marketBlocked).toBeNull();
        const f = orderOptions(asContract(foreignWrt), shioaji);
        expect(f.marketBlocked).not.toBeNull();
        expect(f.priceTypeBlocked('MKT')).toBe(f.marketBlocked);
    });
    it('不可當沖的股票不能當沖先賣', () => {
        expect(orderOptions(asContract(noDaytrade), shioaji).daytradeShortBlocked).not.toBeNull();
    });
    it('富邦選擇權、指數不可下單', () => {
        expect(orderOptions(asContract(opt), fubon).blocked).not.toBeNull();
        expect(orderOptions(asContract(ind), shioaji).blocked).not.toBeNull();
        expect(orderOptions(asContract(opt), shioaji).blocked).toBeNull();
    });
    it('選項與送單規則一致：選項停用的組合，送單也被拒絕', () => {
        for (const info of [shioaji, fubon]) {
            const o = orderOptions(asContract(stk), info);
            for (const cond of ['MarginTrading', 'ShortSelling'] as const) {
                const action = cond === 'ShortSelling' ? 'Sell' : 'Buy';
                expect(!!o.creditBlocked(cond)).toBe(!!checkOrder(asContract(stk), lmt(1000, { action, orderCond: cond }), info, NOW));
            }
            expect(!!o.orderTypeBlocked('ROD', { priceType: 'MKT' })).toBe(!!checkOrder(asContract(stk), mkt({ orderType: 'ROD' }), info, NOW));
            expect(!!o.daytradeShortBlocked).toBe(!!checkOrder(asContract(stk), lmt(1000, { action: 'Sell', daytradeShort: true }), info, NOW));
        }
    });
});
