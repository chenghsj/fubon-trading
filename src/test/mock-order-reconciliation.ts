import { afterEach, vi } from 'vitest';

// Component tests replace accounts, orders and streams. Keep unknown-outcome
// reconciliation at the same boundary: the real service would dynamically load
// boot and try to subscribe with those incomplete mocks, possibly in a later test.
// Service/subscription behaviour stays covered by the lib integration tests.
const mocks = vi.hoisted(() => ({ reconcileOrdersOnce: vi.fn(async () => {}), orderReasons: [] as string[] }));
vi.mock('../lib/trading-state', () => ({
    reconcileOrdersOnce: mocks.reconcileOrdersOnce,
    subscribeTradingState: () => () => {},
    getTradingState: () => ({ queries: { orders: { reasons: mocks.orderReasons } } }),
}));
/** Mutable: open reconcile reasons of the orders query, as components read them. */
export const orderReasons = mocks.orderReasons;
export const reconcileOrdersOnce = mocks.reconcileOrdersOnce;

afterEach(async () => {
    // Drain order-outcome's dynamic import before another test clears its mocks.
    await vi.dynamicImportSettled();
    reconcileOrdersOnce.mockClear();
    orderReasons.length = 0;
});
