// src/lib/utils/contract-cost.ts — 台灣市場契約乘數（order-ticket 成本試算與策略回測共用）。
// 費稅計算在 src/lib/costs.ts。

import type { ContractInfo } from '../types/contract';

const FUT_MULTIPLIER: Record<string, number> = {
    TXF: 200,
    MXF: 50,
    TMF: 10,
    EXF: 4000,
    FXF: 1000,
};

// TAIFEX 契約單位: 股票期貨 2,000 股/口、ETF 期貨 10,000 受益權單位/口
// (issue #2: 股票期貨契約價值被算成 價格×50)
export function contractMultiplier(contract: ContractInfo): number {
    if (contract.multiplier && contract.multiplier > 0) {
        return contract.multiplier;
    }
    const root = contract.root ?? contract.category;
    const byRoot = FUT_MULTIPLIER[root];
    if (byRoot) return byRoot;
    const underlying = contract.underlying_code ?? '';
    if (contract.spec_kind === 'etf_fut' || underlying.startsWith('00')) {
        return 10000; // ETF futures
    }
    if (
        contract.spec_kind === 'stock_fut' ||
        contract.underlying_kind === 'S'
    ) {
        return 2000; // single-stock futures/options
    }
    return 50; // index products default (TXO-style)
}
