import { useSyncExternalStore } from 'react';

/** 期貨費稅估算設定：微台、股期、其他期貨的每口來回手續費（元）與單邊期交稅率（%）。 */
export type FuturesCost = {
    fee_micro_per_lot: number;
    fee_stock_per_lot: number;
    fee_per_lot: number;
    tax_rate_pct: number;
};

export const DEFAULT_FUTURES_COST: FuturesCost = {
    fee_micro_per_lot: 28,
    fee_stock_per_lot: 40,
    fee_per_lot: 28,
    tax_rate_pct: 0.002,
};
export const FUTURES_COST_LIMITS: Record<keyof FuturesCost, number> = {
    fee_micro_per_lot: 100_000,
    fee_stock_per_lot: 100_000,
    fee_per_lot: 100_000,
    tax_rate_pct: 1,
};

const KEY = 'fubon.futuresCost.v1';
const listeners = new Set<() => void>();
let current: FuturesCost | null = null;

const valid = (key: keyof FuturesCost, value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= FUTURES_COST_LIMITS[key];

function load(): FuturesCost {
    const result = { ...DEFAULT_FUTURES_COST };
    try {
        const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown> | null;
        for (const key of Object.keys(result) as (keyof FuturesCost)[]) {
            const value = saved?.[key];
            if (valid(key, value)) result[key] = value;
        }
    } catch {
        // 讀不到就用預設值
    }
    return result;
}

export function getFuturesCost(): FuturesCost {
    return (current ??= load());
}

export function setFuturesCost(key: keyof FuturesCost, value: number): boolean {
    if (!valid(key, value)) return false;
    if (getFuturesCost()[key] === value) return true;
    current = { ...getFuturesCost(), [key]: value };
    try {
        localStorage.setItem(KEY, JSON.stringify(current));
    } catch {
        // 無法儲存時仍套用於本次
    }
    listeners.forEach(listener => listener());
    return true;
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}

export const useFuturesCost = () => useSyncExternalStore(subscribe, getFuturesCost);
