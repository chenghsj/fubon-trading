// src/lib/stock-exit-legs.ts — how a stock close counted in SHARES goes out:
// whole lots as a market Common order (張), the odd remainder as an
// IntradayOdd LIMIT at the price limit (盤中零股 only accepts LMT — the
// limit price acts as a marketable order). Shared by 平倉 (trade.ts
// placeStockExitByShares) and 全平並取消 (conditional/flatten).

export interface StockExitLegs {
    /** whole lots (張) at market; 0: none */
    lots: number;
    /** odd shares at `oddLimit`; 0: none */
    odd: number;
    /** the price limit the odd leg is sent at (sell: 跌停, buy: 漲停);
     * null: unknown — the odd leg cannot go out (each caller decides what
     * that means for the whole lots) */
    oddLimit: number | null;
}

/** The legs of a stock close, or why the share count cannot go out. */
export function stockExitLegs(
    contract: { limit_up?: number; limit_down?: number },
    action: 'Buy' | 'Sell',
    shares: number,
): StockExitLegs | { problem: string } {
    if (!Number.isSafeInteger(shares) || shares <= 0) return { problem: '平倉股數必須是正整數' };
    const lots = Math.floor(shares / 1000);
    const odd = shares % 1000;
    const limit = action === 'Sell' ? contract.limit_down : contract.limit_up;
    const oddLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : null;
    return { lots, odd, oddLimit };
}
