// 下單規則（CONTEXT.md「下單規則」「下單意圖」「券商能力」）：一筆下單意圖
// 能不能送出，以及介面上能選哪些選項。只看商品、意圖與券商能力，不查詢
// 任何東西（信用額度、風控、帳戶狀態留在 trade.ts 的送單流程裡）。
//
// 送單前一律經過 check：trade.ts 的 runSubmission、shioaji.ts 送到券商前的
// 最後一道、改價。不偷改使用者的價格：對不上跳動檔位或超出漲跌停就拒絕並
// 說明（圖表點價、拖委託線本來就先取整，送到這裡時已對齊）。
import { brokerCapabilities, type CapabilityInfo } from './broker-capabilities';
import { isForeignUnderlyingWarrant, isWarrantContract } from './contract-market';
import { CREDIT_TEXT, isOddLot, ODD_LOT_NO_PRICE_UPDATE, ODD_LOT_TEXT, stockOrderProblem } from './odd-lot';
import { futuresOrderProblem } from './order-conditions';
import type { ContractBase, ContractInfo } from './types/contract';
import type { Action, FuturesOCType, FuturesPriceType, OrderType, StockOrderCond, StockOrderLot } from './types/order';
import { fmtPrice } from './utils/format';
import { isOnTick, knownTickFor } from './utils/ticksize';
import { warrantOrderProblem, WARRANT_TEXT } from './warrant-rules';

/** 使用者想下的一筆單（不含帳戶狀態與風控） */
export type OrderIntent = {
    action: Action;
    priceType: FuturesPriceType;
    /** 限價的價格；市價／範圍市價為 null */
    price: number | null;
    /** 整股為張、零股為股、期權為口 */
    quantity: number;
    orderType: OrderType;
    orderLot?: StockOrderLot;
    orderCond?: StockOrderCond;
    daytradeShort?: boolean;
    ocType?: FuturesOCType;
};

export type OrderRule =
    | 'notTradable'
    | 'brokerOptions'
    | 'brokerCredit'
    | 'brokerDaytradeShort'
    | 'brokerMarketRod'
    | 'futuresCredit'
    | 'futuresCondition'
    | 'stockMkp'
    | 'warrant'
    | 'oddLot'
    | 'credit'
    | 'limitPrice'
    | 'offTick'
    | 'outsideLimit'
    | 'oddLotPriceChange';

export type OrderRuleProblem = { rule: OrderRule; message: string };

export const ORDER_RULE_TEXT = {
    notTradable: '指數商品僅提供行情，不可下單',
    brokerOptions: '富邦選擇權交易級距尚未完成；此商品目前僅供唯讀行情',
    brokerCredit: '富邦目前只支援現股委託，不能融資、融券或借券',
    brokerDaytradeShort: '富邦目前不支援現股當沖先賣',
    brokerMarketRod: '市價單只能用 IOC 或 FOK（富邦不收市價 ROD）',
    futuresCredit: '信用條件（融資、融券、當沖先賣）只適用股票',
    stockMkp: '範圍市價（MKP）只適用期貨',
    limitPrice: '限價單需要有效價格',
} as const;

export const STOCK_QTY_CHANGE_UNSUPPORTED = '股票改量尚未驗證，請使用刪單後重新委託';

type RuleContract = ContractBase & Partial<Pick<ContractInfo, 'tick_rule' | 'tick' | 'underlying_kind' | 'day_trade' | 'limit_up' | 'limit_down' | 'update_date'>>;

const problem = (rule: OrderRule, message: string): OrderRuleProblem => ({ rule, message });

const isFutures = (c: { security_type?: string | null }) => c.security_type === 'FUT' || c.security_type === 'OPT';

// 台北時間；update_date 有 2026-09-24 與 2026/09/24 兩種寫法
const taipei = (now: Date) => new Date(now.getTime() + 8 * 3600_000);
const dayOf = (v: string | undefined) => (v ?? '').replace(/\D/g, '').slice(0, 8);
const fx = (v: number) => Math.round(v * 10_000);

/**
 * 今天的漲跌停價；不確定就回 null（不擋）。只在確定是今天盤中的資料時用：
 * - 只用一般股票（4 碼）：期貨夜盤歸屬不明；ETF（可能含國外成分、無漲跌幅）
 *   與權證的漲跌停由交易所另算，不拿來擋
 * - 只在平日 08:30–13:30（台北）：盤後、週末送的是下一個交易日的預約單，
 *   漲跌停會換；合約快取不會過期，富邦的 update_date 是抓取日不是資料日
 */
function todaysLimits(c: RuleContract, now: Date): { up: number; down: number } | null {
    if (isFutures(c) || isWarrantContract(c) || !/^\d{4}$/.test(c.code) || c.code.startsWith('00')) return null;
    const up = Number(c.limit_up);
    const down = Number(c.limit_down);
    if (!(up > 0) || !(down > 0) || up < down) return null;
    const t = taipei(now);
    const minutes = t.getUTCHours() * 60 + t.getUTCMinutes();
    if (t.getUTCDay() === 0 || t.getUTCDay() === 6 || minutes < 8 * 60 + 30 || minutes > 13 * 60 + 30) return null;
    if (dayOf(c.update_date) !== t.toISOString().slice(0, 10).replace(/-/g, '')) return null;
    return { up, down };
}

/** 價格本身（跳動檔位、漲跌停）；新單與改價共用 */
function priceProblem(c: RuleContract, price: number, now: Date): OrderRuleProblem | null {
    const tick = knownTickFor(c, price);
    if (tick !== undefined && !isOnTick(price, tick)) {
        return problem('offTick', isWarrantContract(c)
            ? WARRANT_TEXT.offTick
            : `價格 ${fmtPrice(price)} 不在跳動檔位上（此價位每檔 ${fmtPrice(tick)}），未送出`);
    }
    const limits = todaysLimits(c, now);
    if (limits && (fx(price) > fx(limits.up) || fx(price) < fx(limits.down))) {
        return problem('outsideLimit', `價格 ${fmtPrice(price)} 超出今日漲跌停（${fmtPrice(limits.down)}～${fmtPrice(limits.up)}），未送出`);
    }
    return null;
}

/** 下單規則：一筆下單意圖能不能送出。可以送回 null。 */
export function checkOrder(
    contract: RuleContract,
    intent: OrderIntent,
    info: CapabilityInfo | null | undefined,
    now: Date = new Date(),
): OrderRuleProblem | null {
    const caps = brokerCapabilities(info);
    if (contract.security_type === 'IND') return problem('notTradable', ORDER_RULE_TEXT.notTradable);
    if (contract.security_type === 'OPT' && !caps.optionOrders) return problem('brokerOptions', ORDER_RULE_TEXT.brokerOptions);
    const futures = isFutures(contract);
    const credit = !!intent.orderCond && intent.orderCond !== 'Cash';
    const market = intent.priceType !== 'LMT';

    if (futures) {
        if (credit || intent.daytradeShort) return problem('futuresCredit', ORDER_RULE_TEXT.futuresCredit);
        const p = futuresOrderProblem({ price_type: intent.priceType, order_type: intent.orderType, octype: intent.ocType ?? 'Auto' });
        if (p) return problem('futuresCondition', p);
    } else {
        if (intent.priceType === 'MKP') return problem('stockMkp', ORDER_RULE_TEXT.stockMkp);
        if (credit && !caps.creditOrders) return problem('brokerCredit', ORDER_RULE_TEXT.brokerCredit);
        if (intent.daytradeShort && !caps.daytradeShortOrders) return problem('brokerDaytradeShort', ORDER_RULE_TEXT.brokerDaytradeShort);
        const lot = intent.orderLot ?? 'Common';
        const shape = {
            price_type: intent.priceType,
            order_lot: lot,
            order_cond: credit ? intent.orderCond : undefined,
            daytrade_short: intent.daytradeShort === true,
        };
        const w = warrantOrderProblem(contract, shape);
        if (w) return problem('warrant', w);
        const s = stockOrderProblem({
            ...shape,
            quantity: intent.quantity,
            order_type: intent.orderType,
            action: intent.action,
            day_trade: contract.day_trade,
        });
        if (s) return problem(isOddLot(lot) ? 'oddLot' : 'credit', s);
    }
    if (market && intent.orderType === 'ROD' && !caps.marketRodOrders) return problem('brokerMarketRod', ORDER_RULE_TEXT.brokerMarketRod);
    if (!market) {
        if (intent.price === null || !Number.isFinite(intent.price) || intent.price <= 0) return problem('limitPrice', ORDER_RULE_TEXT.limitPrice);
        return priceProblem(contract, intent.price, now);
    }
    return null;
}

/** 改價：新價格能不能送出。零股不能改價；新價格同樣要在跳動檔位、漲跌停內。 */
export function checkPriceChange(
    contract: RuleContract,
    order: { order_lot?: string | null; price_type?: string | null },
    price: number,
    now: Date = new Date(),
): OrderRuleProblem | null {
    if (isOddLot(order.order_lot)) return problem('oddLotPriceChange', ODD_LOT_NO_PRICE_UPDATE);
    if (!Number.isFinite(price) || price <= 0) return problem('limitPrice', ORDER_RULE_TEXT.limitPrice);
    return priceProblem(contract, price, now);
}

/**
 * 介面上能選的下單選項（各下單面板依此停用按鈕並以原因當提示；送單時再以
 * checkOrder 擋）。每個 *Blocked 回不能選的原因，可以選回 null。
 */
export type OrderOptions = {
    /** 此商品不可下單的原因 */
    blocked: string | null;
    priceTypes: readonly FuturesPriceType[];
    /** 價別：零股只能限價、外國標的權證不收市價 */
    priceTypeBlocked: (priceType: FuturesPriceType, lot?: StockOrderLot) => string | null;
    /** 效期：零股只能 ROD；富邦市價只能 IOC／FOK */
    orderTypeBlocked: (orderType: OrderType, o: { priceType: FuturesPriceType; lot?: StockOrderLot }) => string | null;
    /** 信用條件（現股永遠可選）：期權、權證、富邦不可 */
    creditBlocked: (cond: StockOrderCond) => string | null;
    /** 現股當沖先賣：期權、權證、富邦、不可當沖的股票不可 */
    daytradeShortBlocked: string | null;
    /** 現股當沖先賣在此商品或券商根本不能用（不含「此股票今天不可當沖」）；
     *  閃電與圖表的設定跨商品保留，只在這種情況停用開關 */
    daytradeShortUnsupported: string | null;
    /** 市價（含觸價後市價、市價出場）不可用的原因 */
    marketBlocked: string | null;
};

export function orderOptions(contract: RuleContract, info: CapabilityInfo | null | undefined): OrderOptions {
    const caps = brokerCapabilities(info);
    const futures = isFutures(contract);
    const warrant = isWarrantContract(contract);
    const blocked = contract.security_type === 'IND' ? ORDER_RULE_TEXT.notTradable
        : contract.security_type === 'OPT' && !caps.optionOrders ? ORDER_RULE_TEXT.brokerOptions
            : null;
    const marketBlocked = warrant && isForeignUnderlyingWarrant(contract.code) ? WARRANT_TEXT.foreignMarket : null;
    const noCredit = futures ? ORDER_RULE_TEXT.futuresCredit : warrant ? WARRANT_TEXT.credit : null;
    return {
        blocked,
        priceTypes: futures ? ['LMT', 'MKT', 'MKP'] : ['LMT', 'MKT'],
        priceTypeBlocked: (pt, lot) => {
            if (pt === 'LMT') return null;
            if (!futures && isOddLot(lot)) return ODD_LOT_TEXT.priceType;
            return marketBlocked;
        },
        orderTypeBlocked: (ot, o) => {
            if (!futures && isOddLot(o.lot) && ot !== 'ROD') return ODD_LOT_TEXT.orderType;
            if (o.priceType !== 'LMT' && ot === 'ROD' && !caps.marketRodOrders) return ORDER_RULE_TEXT.brokerMarketRod;
            return null;
        },
        creditBlocked: cond => cond === 'Cash' ? null : noCredit ?? (caps.creditOrders ? null : ORDER_RULE_TEXT.brokerCredit),
        daytradeShortUnsupported: noCredit ?? (caps.daytradeShortOrders ? null : ORDER_RULE_TEXT.brokerDaytradeShort),
        daytradeShortBlocked: noCredit
            ?? (caps.daytradeShortOrders ? null : ORDER_RULE_TEXT.brokerDaytradeShort)
            ?? (contract.day_trade === 'Yes' ? null : CREDIT_TEXT.daytradeStock),
        marketBlocked,
    };
}

/** 觸價單觸發後要送的單（只列規則要看的欄位） */
export type TriggerIntent = {
    kind: 'stop' | 'take' | 'alert';
    action: Action;
    price: number;
    quantity: number;
    orderLot?: StockOrderLot;
    orderCond?: StockOrderCond;
    daytradeShort?: boolean;
    octype?: FuturesOCType;
    send?: { type: 'MKT' | 'MKP' } | { type: 'LMT'; ticks: number };
    group?: string;
    ocoMode?: string;
    time?: unknown;
};

/**
 * 觸價單建立時就檢查觸發後要送的單：券商能力、信用方向、零股、限價在跳動
 * 檔位上。觸發時送單流程會再以 checkOrder 檢查一次。觸發可能在別天：漲跌停
 * 不在建立時擋；零股與觸價後偏移幾檔的限價要到觸發時才算得出來，不檢查價格。
 */
export function checkTriggerOrder(
    contract: RuleContract,
    t: TriggerIntent,
    info: CapabilityInfo | null | undefined,
): OrderRuleProblem | null {
    if (t.kind === 'alert') return null;
    const odd = isOddLot(t.orderLot);
    const send = t.send ?? { type: 'MKT' as const };
    const limit = odd || send.type === 'LMT';
    const knownPrice = !odd && send.type === 'LMT' && send.ticks === 0 && !t.time ? t.price : null;
    const problem = checkOrder(contract, {
        action: t.action,
        priceType: limit ? 'LMT' : send.type,
        price: knownPrice,
        quantity: t.quantity,
        // 零股一律限價 ROD（二擇一的「成交量」模式也是）；整股的「成交量」模式送 IOC
        orderType: limit ? (!odd && t.group && t.ocoMode === 'fill' ? 'IOC' : 'ROD') : 'IOC',
        ...(isFutures(contract) ? { ocType: t.octype ?? 'Auto' } : { orderLot: t.orderLot ?? 'Common' }),
        ...(t.orderCond ? { orderCond: t.orderCond } : {}),
        ...(t.daytradeShort ? { daytradeShort: true } : {}),
    }, info);
    if (!problem || problem.rule === 'outsideLimit' || problem.rule === 'limitPrice') return null;
    return problem;
}

/** 方便測試與呼叫端：同一個商品、券商的規則 */
export function orderRules(contract: RuleContract, info: CapabilityInfo | null | undefined) {
    return {
        options: orderOptions(contract, info),
        check: (intent: OrderIntent, now?: Date) => checkOrder(contract, intent, info, now),
        checkPriceChange: (order: { order_lot?: string | null; price_type?: string | null }, price: number, now?: Date) =>
            checkPriceChange(contract, order, price, now),
    };
}

