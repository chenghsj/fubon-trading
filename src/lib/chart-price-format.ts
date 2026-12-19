// src/lib/chart-price-format.ts — K 棒序列的價格格式
// （移植自上游 Sinotrade/shioaji-pro-app#534；本 fork 沒有美股，只留台股）
//
// 有跳動點的商品（期權、股票、ETF、權證）依跳動點顯示：十字線、現價與委託線的
// 價格軸標籤都是可下單的價位（TXF 23456、2330 千元以上跳 5）。指數沒有跳動點、
// 或還沒有價格時（股票級距跟著價位）照 2 位小數。

import type { ContractBase } from './types/contract';
import { formatToTick, tickDecimals, tickSizeFor } from './utils/ticksize';

export interface ChartDigitsPriceFormat {
    type: 'price';
    precision: number;
    minMove: number;
}

export type ChartPriceFormat =
    | ChartDigitsPriceFormat
    | { type: 'custom'; minMove: number; formatter: (price: number) => string; tickmarksFormatter: (prices: number[]) => string[] };

const DIGITS: ChartDigitsPriceFormat = { type: 'price', precision: 2, minMove: 0.01 };

// 呼叫端傳整個 contract；這裡只看這幾欄，其餘（tick、tick_rule…）交給 tickSizeFor
type FormatContract = { code?: string | null; security_type?: string | null };

/**
 * 依跳動點顯示的價格格式；指數、沒有商品或還沒有價格時回 null（改用 2 位小數）。
 * - minMove 用目前價位的跳動點。
 * - 價格軸刻度（tickmarksFormatter）不吸附，只照該價位跳動點的小數位數：lightweight-charts
 *   刻度間距最小 1，跳 5 的股票放大時刻度會落在 1501、1502…，吸附會印出一排重複的 1500。
 * - formatter 每次呼叫都讀 contractOf() 的最新商品（級距表晚到、商品資料更新），不留舊的。
 */
export function chartTickPriceFormat(
    contract: FormatContract | null | undefined,
    price?: number | null,
    contractOf: () => FormatContract | null | undefined = () => contract,
): { key: string; format: ChartPriceFormat } | null {
    if (!contract || !contract.code || !contract.security_type || contract.security_type === 'IND') return null;
    // 組合商品的價差可以是負的：級距照絕對值取（同 formatToTick），只擋 0 與非有限值，
    // 免得價差每次穿越 0 就在跳動點與 2 位小數之間來回切換
    if (price === null || price === undefined || !Number.isFinite(price) || price === 0) return null;
    const tick = tickSizeFor(contract as unknown as ContractBase, Math.abs(price));
    if (!Number.isFinite(tick) || tick <= 0) return null;
    const latest = () => (contractOf() ?? contract) as unknown as ContractBase;
    return {
        key: `${contract.security_type}:${contract.code}:${tick}`,
        format: {
            type: 'custom',
            minMove: tick,
            formatter: (p: number) => formatToTick(latest(), p, { grouping: false }),
            tickmarksFormatter: (prices: number[]) =>
                prices.map((p) => {
                    if (!Number.isFinite(p)) return '';
                    const d = tickDecimals(tickSizeFor(latest(), Math.abs(p)));
                    return p.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: false });
                }),
        },
    };
}

/**
 * 只在格式真的改變時才 applyOptions（逐筆成交呼叫也不會每筆重設 series）。
 * reset() 在重建 series 或級距表到貨時呼叫，下一次 sync 一定會套用。
 */
export function createPriceFormatSync(apply: (format: ChartPriceFormat) => void) {
    let current: string | null = null;
    let latest: FormatContract | null | undefined = null;
    const contractOf = () => latest;
    return {
        sync(contract: FormatContract | null | undefined, price?: number | null) {
            latest = contract;
            const tick = chartTickPriceFormat(contract, price, contractOf);
            const key = tick?.key ?? 'digits';
            if (key === current) return;
            current = key;
            apply(tick?.format ?? DIGITS);
        },
        reset() {
            current = null;
        },
    };
}
