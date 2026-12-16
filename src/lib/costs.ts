// src/lib/costs.ts — 費稅估算的唯一來源：期貨手續費／期交稅、台股手續費／證交稅，
// 以及使用者保存的手續費設定。Python 對應實作為 server/fubon_bridge/costs.py，
// 兩邊都以 server/tests/fixtures/costs.json 測試，修改計算規則時兩邊一起改。

import { useSyncExternalStore } from 'react';
import type { ContractInfo } from './types/contract';
import { brokerCapabilities } from './broker-capabilities';

// ---- 期貨手續費設定 ----

/** 手續費設定鍵：臺指、小台、微台各自一組；股票期貨與其他期貨各一組。 */
export type FeeKey = 'TXF' | 'MXF' | 'TMF' | 'STOCK_FUT' | 'OTHER_FUT';
export const FEE_KEYS: readonly FeeKey[] = ['TXF', 'MXF', 'TMF', 'STOCK_FUT', 'OTHER_FUT'];
export const INDEX_FUTURES = ['TXF', 'MXF', 'TMF'] as const;
export type IndexFuture = (typeof INDEX_FUTURES)[number];
export const isIndexFuture = (root: string): root is IndexFuture => (INDEX_FUTURES as readonly string[]).includes(root);

/**
 * 每口單邊手續費預設值（元）。依 d48a2ac7「期貨手續費依商品分別設定」的
 * 來回微台 28／股期 40／其他期貨 28 換算單邊；使用者保存的值優先。
 */
export const DEFAULT_FEE_PER_SIDE: Readonly<Record<FeeKey, number>> = { TXF: 14, MXF: 14, TMF: 14, STOCK_FUT: 20, OTHER_FUT: 14 };
/** 股價類期貨期交稅率（單邊，契約價值比例）。 */
export const INDEX_FUTURES_TAX_RATE = 0.00002;
/** 對帳單核對費率（每口單邊）上限，與後端 paper／自動交易驗證一致。 */
export const MAX_FEE_PER_SIDE = 1000;
/** 交易檢討手動費率（每口單邊）上限：後端以來回計，上限 100,000。 */
export const MAX_MANUAL_FEE_PER_SIDE = 50_000;
/** 期交稅率上限（1%）。 */
export const MAX_FUTURES_TAX_RATE = 0.01;

/**
 * 每個商品保存兩個互不覆寫的值：
 * - statement：依對帳單核對的費率，paper 下單、自動交易與策略研究使用；
 * - manual：帳務／交易檢討「費稅設定」欄位輸入的費率，只用於配對損益與 AI 交易檢討。
 * 兩者未保存時都使用同一組預設值，因此預設情況下 paper 與交易檢討一致。
 */
export type SavedFee = { perSide: number; updatedAt: string };
export type FeeSetting = { perSide: number; source: 'statement' | 'manual' | 'default' };
export type CostSettings = {
    fees: Partial<Record<FeeKey, { statement?: SavedFee; manual?: SavedFee }>>;
    /** 交易檢討使用的期交稅率；paper／自動交易一律用法定稅率。 */
    reviewTaxRate?: number;
};

const KEY = 'fubon.costs.v2';
// 舊版設定（遷移後保留原值，不刪除）。v1 是 #58 的單一來源格式：{ fees: { TMF: { perSide, source, updatedAt } }, taxRate }
const V1 = 'fubon.costs.v1';
const LEGACY_CONTRACT_FEES = 'fubon.contract-fees.v1';
const LEGACY_FUTURES_COST = 'fubon.futuresCost.v1';
const LEGACY_ROUND_TRIP_DEFAULT = 28, LEGACY_STOCK_ROUND_TRIP_DEFAULT = 40, LEGACY_TAX_PCT_DEFAULT = 0.002;

const validFee = (value: unknown, max: number): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;
const validTaxRate = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= MAX_FUTURES_TAX_RATE;

function readJson(key: string): unknown {
    try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; }
}

function parseSaved(raw: unknown, max: number): SavedFee | undefined {
    const entry = raw as Partial<SavedFee> | null | undefined;
    return entry && validFee(entry.perSide, max) && typeof entry.updatedAt === 'string' ? { perSide: entry.perSide, updatedAt: entry.updatedAt } : undefined;
}

function parseSettings(raw: unknown): CostSettings | null {
    if (!raw || typeof raw !== 'object') return null;
    const { fees, reviewTaxRate } = raw as { fees?: unknown; reviewTaxRate?: unknown };
    const result: CostSettings = { fees: {} };
    if (fees && typeof fees === 'object') for (const key of FEE_KEYS) {
        const entry = (fees as Record<string, { statement?: unknown; manual?: unknown } | null | undefined>)[key];
        const statement = parseSaved(entry?.statement, MAX_FEE_PER_SIDE), manual = parseSaved(entry?.manual, MAX_MANUAL_FEE_PER_SIDE);
        if (statement || manual) result.fees[key] = { ...(statement ? { statement } : {}), ...(manual ? { manual } : {}) };
    }
    if (validTaxRate(reviewTaxRate)) result.reviewTaxRate = reviewTaxRate;
    return result;
}

/**
 * 從兩份舊設定組出新設定：對帳單費率成為 statement，費稅設定（來回）除以 2
 * 成為 manual，兩者並存。費稅設定只遷移與舊預設不同的值 — 舊版每次修改都
 * 寫入整份物件，等於舊預設的欄位分不出是否為使用者輸入，而新預設本就相同。
 */
export function migrateLegacyCosts(contractFees: unknown, futuresCost: unknown, now = new Date().toISOString()): CostSettings {
    const result: CostSettings = { fees: {} };
    const legacy = (futuresCost && typeof futuresCost === 'object' ? futuresCost : {}) as Record<string, unknown>;
    const roundTrip = (field: string, legacyDefault: number) => {
        const value = legacy[field];
        return typeof value === 'number' && value !== legacyDefault && validFee(value / 2, MAX_MANUAL_FEE_PER_SIDE) ? value / 2 : undefined;
    };
    const manual: Partial<Record<FeeKey, number | undefined>> = {
        TMF: roundTrip('fee_micro_per_lot', LEGACY_ROUND_TRIP_DEFAULT),
        STOCK_FUT: roundTrip('fee_stock_per_lot', LEGACY_STOCK_ROUND_TRIP_DEFAULT),
        // 舊「其他期貨」同時涵蓋臺指與小台
        TXF: roundTrip('fee_per_lot', LEGACY_ROUND_TRIP_DEFAULT),
        MXF: roundTrip('fee_per_lot', LEGACY_ROUND_TRIP_DEFAULT),
        OTHER_FUT: roundTrip('fee_per_lot', LEGACY_ROUND_TRIP_DEFAULT),
    };
    for (const key of FEE_KEYS) {
        const value = manual[key];
        if (value !== undefined) result.fees[key] = { manual: { perSide: value, updatedAt: now } };
    }
    if (contractFees && typeof contractFees === 'object') for (const product of INDEX_FUTURES) {
        const p = (contractFees as Record<string, unknown>)[product] as { product?: unknown; feePerSide?: unknown; source?: unknown; updatedAt?: unknown } | null | undefined;
        if (p?.product === product && validFee(p.feePerSide, MAX_FEE_PER_SIDE) && p.source === 'statement' && typeof p.updatedAt === 'string')
            result.fees[product] = { ...result.fees[product], statement: { perSide: p.feePerSide, updatedAt: p.updatedAt } };
    }
    const pct = legacy.tax_rate_pct;
    if (typeof pct === 'number' && pct !== LEGACY_TAX_PCT_DEFAULT && validTaxRate(pct / 100)) result.reviewTaxRate = pct / 100;
    return result;
}

/**
 * 把 #58 的 v1 設定疊在舊鍵遷移結果上（v1 較新，同欄位以 v1 為準）：
 * source statement → statement、manual → manual、taxRate → reviewTaxRate。
 * v1 只有一格，曾讓對帳單值蓋掉手動值；疊加後被蓋掉的手動值可由舊鍵補回。
 */
export function overlayV1Costs(base: CostSettings, v1: unknown): CostSettings {
    if (!v1 || typeof v1 !== 'object') return base;
    const { fees, taxRate } = v1 as { fees?: unknown; taxRate?: unknown };
    const result: CostSettings = { ...base, fees: { ...base.fees } };
    if (fees && typeof fees === 'object') for (const key of FEE_KEYS) {
        const entry = (fees as Record<string, { perSide?: unknown; source?: unknown; updatedAt?: unknown } | null | undefined>)[key];
        if (entry?.source !== 'statement' && entry?.source !== 'manual') continue;
        const saved = parseSaved(entry, entry.source === 'statement' ? MAX_FEE_PER_SIDE : MAX_MANUAL_FEE_PER_SIDE);
        if (saved) result.fees[key] = { ...result.fees[key], [entry.source]: saved };
    }
    if (validTaxRate(taxRate)) result.reviewTaxRate = taxRate;
    return result;
}

const listeners = new Set<() => void>();
let cache: CostSettings | undefined;

function load(): CostSettings {
    const saved = parseSettings(readJson(KEY));
    if (saved) return saved;
    const migrated = overlayV1Costs(migrateLegacyCosts(readJson(LEGACY_CONTRACT_FEES), readJson(LEGACY_FUTURES_COST)), readJson(V1));
    try { localStorage.setItem(KEY, JSON.stringify(migrated)); } catch { /* 下次載入再遷移 */ }
    return migrated;
}

export const getCostSettings = (): CostSettings => (cache ??= load());

function save(next: CostSettings) {
    localStorage.setItem(KEY, JSON.stringify(next)); // 存不了就丟出，讓呼叫端顯示錯誤，設定保持原狀
    cache = next;
    listeners.forEach(fn => fn());
}

const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
    if (event.key === KEY || event.key === null) { cache = undefined; listeners.forEach(fn => fn()); }
});

export const useCostSettings = () => useSyncExternalStore(subscribe, getCostSettings, getCostSettings);

/** 已依對帳單核對的費率；未核對回 null。 */
export const statementFee = (key: FeeKey, settings = getCostSettings()): SavedFee | null => settings.fees[key]?.statement ?? null;
export const useStatementFee = (key: FeeKey) => statementFee(key, useCostSettings());

/** paper 下單、自動交易與策略研究的費率：對帳單核對值，否則預設值。 */
export function planFee(key: FeeKey, settings = getCostSettings()): FeeSetting {
    const saved = statementFee(key, settings);
    return saved ? { perSide: saved.perSide, source: 'statement' } : { perSide: DEFAULT_FEE_PER_SIDE[key], source: 'default' };
}

/** 配對損益／AI 交易檢討的費率：費稅設定欄位的手動值，否則預設值（與舊版相同，不套用對帳單值）。 */
export function reviewFee(key: FeeKey, settings = getCostSettings()): FeeSetting {
    const saved = settings.fees[key]?.manual;
    return saved ? { perSide: saved.perSide, source: 'manual' } : { perSide: DEFAULT_FEE_PER_SIDE[key], source: 'default' };
}

/** 交易檢討使用的期交稅率（未設定時為法定稅率）。 */
export const reviewTaxRate = (settings = getCostSettings()) => settings.reviewTaxRate ?? INDEX_FUTURES_TAX_RATE;

function setSlot(key: FeeKey, slot: 'statement' | 'manual', saved: SavedFee | undefined) {
    const current = getCostSettings(), entry = { ...current.fees[key] };
    if (saved) entry[slot] = saved; else delete entry[slot];
    const fees = { ...current.fees };
    if (entry.statement || entry.manual) fees[key] = entry; else delete fees[key];
    save({ ...current, fees });
}

/** 保存對帳單核對費率；不影響交易檢討的手動值。 */
export function setStatementFee(key: FeeKey, perSide: number) {
    if (!FEE_KEYS.includes(key) || !validFee(perSide, MAX_FEE_PER_SIDE)) throw new Error('請輸入有效的每口單邊手續費');
    if (statementFee(key)?.perSide === perSide) return;
    setSlot(key, 'statement', { perSide, updatedAt: new Date().toISOString() });
}

/** 保存交易檢討手動費率；不影響對帳單核對值。 */
export function setManualFee(key: FeeKey, perSide: number) {
    if (!FEE_KEYS.includes(key) || !validFee(perSide, MAX_MANUAL_FEE_PER_SIDE)) throw new Error('請輸入有效的手續費');
    if (getCostSettings().fees[key]?.manual?.perSide === perSide) return;
    setSlot(key, 'manual', { perSide, updatedAt: new Date().toISOString() });
}

/** 清除交易檢討手動費率，回到預設。 */
export function resetManualFee(key: FeeKey) {
    if (getCostSettings().fees[key]?.manual) setSlot(key, 'manual', undefined);
}

export function setReviewTaxRate(rate: number | null) {
    if (rate !== null && !validTaxRate(rate)) throw new Error('請輸入有效的期交稅率');
    const current = getCostSettings();
    if ((current.reviewTaxRate ?? null) === rate) return;
    const next = { ...current };
    if (rate === null) delete next.reviewTaxRate; else next.reviewTaxRate = rate;
    save(next);
}

// ---- 期貨費稅計算 ----

/** 期貨商品根代碼（TMFK6 → TMF）對應的手續費設定鍵。 */
export function feeKeyFor(root: string, opts: { stockFutures?: boolean } = {}): FeeKey {
    if (isIndexFuture(root)) return root;
    return opts.stockFutures ? 'STOCK_FUT' : 'OTHER_FUT';
}

/** 單邊手續費：每口費率 × 口數，四捨五入到分（與 Python Decimal ROUND_HALF_UP 一致）。 */
export function sideFee(perSide: number, quantity: number): number {
    if (!(perSide > 0) || !(quantity > 0)) return 0;
    // 費率放大 1e6、口數放大 1e4 後以整數相乘，避免 .005 邊界的浮點誤差
    const scaled = BigInt(roundHalfUp(perSide * 1e6)) * BigInt(roundHalfUp(quantity * 1e4));
    return Number(divRoundHalfUp(scaled, 100_000_000n)) / 100;
}

/** 依下單費率（對帳單核對值或預設）估算一邊的期貨手續費（元）。買賣兩邊相同，來回請乘 2。 */
export const fee = (key: FeeKey, quantity: number, settings = getCostSettings()) => sideFee(planFee(key, settings).perSide, quantity);

/**
 * 一邊的期交稅：每口契約價值 × 稅率，逐口四捨五入至元，再乘口數。
 * 運算順序（價格 × 乘數 × 稅率）與 Python futures_tax 相同，.5 邊界才會一致。
 */
export function futuresTax(price: number, multiplier: number, taxRate: number, quantity = 1): number {
    return roundHalfUp(price * multiplier * taxRate) * quantity;
}

/**
 * 非負數四捨五入到整數。刻意寫成 floor(x + .5) 而非 Math.round：兩者只在
 * 0.49999999999999994 這類浮點邊界不同，寫成同一式子才與 Python 逐位一致。
 */
export const roundHalfUp = (x: number) => Math.floor(x + 0.5);
export const tax = futuresTax;

// 期交稅率 per product family (per side, on contract value):
// equity-type futures 0.00002; gold futures 0.0000025; interest-rate futures 0.00000125
export function futuresTaxRate(contract: ContractInfo | string): number {
    const root = typeof contract === 'string' ? contract : (contract.root ?? contract.category);
    if (root === 'GDF' || root === 'TGF') return 0.0000025;
    if (root === 'GBF') return 0.00000125;
    return INDEX_FUTURES_TAX_RATE;
}

/**
 * Fubon paper 端點才附上本機成本；券商委託不帶。每張單在後端凍結這份成本。
 * 伺服器資訊由呼叫端傳入，讓本模組不依賴 server-info-store（研究 Worker 也載入本模組）。
 */
export function paperCostPayload(contract: { code: string; security_type: string | null }, info: { broker?: string; mode?: string } | null | undefined) {
    const product = contract.code.slice(0, 3);
    if (!brokerCapabilities(info).localPaperCosts || contract.security_type !== 'FUT' || !isIndexFuture(product)) return {};
    // 稅率固定用法定稅率，不受交易檢討的稅率欄位影響
    const setting = planFee(product);
    return { paper_cost: { fee_per_side: setting.perSide, tax_rate: INDEX_FUTURES_TAX_RATE, fee_source: setting.source === 'statement' ? 'statement' as const : 'assumed' as const } };
}

export type TradeReviewCostPayload = {
    fee_per_lot: number; fee_micro_per_lot: number; fee_stock_per_lot: number;
    fee_index_per_lot: Record<IndexFuture, number>; tax_rate_pct: number;
};

/** 交易檢討／配對損益的費稅設定（後端以每口來回、稅率百分比計）。 */
export function tradeReviewCostPayload(settings = getCostSettings()): TradeReviewCostPayload {
    const roundTrip = (key: FeeKey) => reviewFee(key, settings).perSide * 2;
    return {
        fee_per_lot: roundTrip('OTHER_FUT'),
        fee_micro_per_lot: roundTrip('TMF'),
        fee_stock_per_lot: roundTrip('STOCK_FUT'),
        fee_index_per_lot: { TXF: roundTrip('TXF'), MXF: roundTrip('MXF'), TMF: roundTrip('TMF') },
        tax_rate_pct: reviewTaxRate(settings) * 100,
    };
}
let reviewFor: CostSettings | undefined, reviewPayload: TradeReviewCostPayload | undefined;
const getTradeReviewCost = () => {
    const settings = getCostSettings();
    if (settings !== reviewFor) { reviewFor = settings; reviewPayload = tradeReviewCostPayload(settings); }
    return reviewPayload!;
};
/** 設定未變時回傳同一物件，可直接放進 effect 依賴。 */
export const useTradeReviewCost = () => useSyncExternalStore(subscribe, getTradeReviewCost, getTradeReviewCost);

// ---- 台股手續費與證交稅（整數元；下單面板試算與整零價差共用） ----
//
// 手續費 = 成交金額 × 0.1425% × 折數，四捨五入到元，每筆委託最低
// 整股 20 元、零股 1 元（最低手續費由券商訂定，可由呼叫端覆寫）；證交稅 = 賣出成交金額 × 稅率，四捨五入到元。
// 金額以「分」整數、費率以百萬分之一整數計算，避免浮點誤差在 .5 邊界
// 捨入錯邊（1,085 元 × 1,000 股 × 0.0855% = 927.675 → 928）。

export const STOCK_FEE_RATE = 0.001425;
export const STOCK_MIN_FEE_ROUND = 20;
export const STOCK_MIN_FEE_ODD = 1;

/** 價格（元，最多兩位小數）→ 分 */
export function priceCents(price: number): number {
    return Math.round(price * 100);
}

// round(a / b)，a、b 為非負 BigInt，四捨五入
function divRoundHalfUp(a: bigint, b: bigint): bigint {
    return (a * 2n + b) / (2n * b);
}

/** 成交金額（分）× 比率 → 四捨五入到元。rate 以小數表示（0.003 = 0.3%）。 */
export function applyRateYuan(notionalCents: number, rate: number): number {
    if (!(notionalCents > 0) || !(rate > 0)) return 0;
    // 比率放大 1e10（折數 0.28 × 0.1425% = 0.000399 仍是整數）
    const scaled = BigInt(roundHalfUp(rate * 1e10));
    return Number(divRoundHalfUp(BigInt(Math.round(notionalCents)) * scaled, 100n * 10_000_000_000n));
}

/** 單筆委託手續費（元）。discount 為折數小數（6 折 = 0.6，無折扣 = 1）。 */
export function stockTradeFee(notionalCents: number, opts: { odd: boolean; discount?: number; minFee?: number }): number {
    if (!(notionalCents > 0)) return 0;
    const discount = opts.discount ?? 1;
    const value = applyRateYuan(notionalCents, STOCK_FEE_RATE * discount);
    return Math.max(opts.minFee ?? (opts.odd ? STOCK_MIN_FEE_ODD : STOCK_MIN_FEE_ROUND), value);
}

/** 單筆賣出證交稅（元） */
export function stockSellTax(notionalCents: number, taxRate: number): number {
    return applyRateYuan(notionalCents, taxRate);
}

// 債券 ETF（代號以 B 結尾，如 00679B）證交稅停徵至 2026-12-31（證券交易稅條例
// 第 2 條之 2）；之後回到 ETF 0.1%。台灣時間 2027-01-01 00:00 起恢復課徵。
const BOND_ETF_TAX_FREE_UNTIL = Date.parse('2027-01-01T00:00:00+08:00');

export function isBondEtfCode(code: string): boolean {
    return /^00\d{3,4}B$/.test(code);
}

// 證交稅（賣出）：一般股票 0.3%、ETF 與權證 0.1%、債券 ETF 停徵期間 0
export function stockTaxRate(contract: ContractInfo, now: number = Date.now()): number {
    const code = contract.code;
    if (isBondEtfCode(code) && now < BOND_ETF_TAX_FREE_UNTIL) return 0;
    if (contract.security_type === 'WRT' || code.startsWith('00') || contract.underlying_kind === 'E') return 0.001;
    return 0.003;
}
