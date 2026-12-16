// @vitest-environment jsdom
import { describe, expect, it, onTestFinished } from 'vitest';
import { checkOrderAllowed, getRiskSettings, setRiskSettings } from './risk';
import { brokerExitBlock, brokerExitBody, exitAlreadyCrossed, planBrokerExit } from './broker-exit';
import type { ServerInfo } from './shioaji';
import type { ContractBase } from './types/contract';

const info = { native_condition_exit: 1 } as ServerInfo;
const contract = (security_type: string, code = '2330') => ({ code, security_type }) as unknown as ContractBase;

describe('planBrokerExit', () => {
    it.each([
        ['stop', 'F', 90, 'Sell', 'LessThanOrEqual'],
        ['stop', 'F', 110, 'Buy', 'GreaterThanOrEqual'],
        ['take', 'F', 110, 'Sell', 'GreaterThanOrEqual'],
        ['take', 'F', 90, 'Buy', 'LessThanOrEqual'],
        ['stop', 'S', 90, 'Sell', 'LessThanOrEqual'],
        ['take', 'S', 110, 'Sell', 'GreaterThanOrEqual'],
    ] as const)('%s %s at %d with last 100', (kind, market, price, side, comparison) => {
        expect(planBrokerExit(kind, market, price, 100)).toEqual({ side, comparison });
    });
    it.each([
        ['stop', 'S', 110, 100], ['take', 'S', 90, 100],
        ['stop', 'F', 100, 100], ['stop', 'F', 90, null], ['take', 'F', 0, 100],
    ] as const)('refuses %s %s at %d with last %s', (kind, market, price, last) => {
        expect(planBrokerExit(kind, market, price, last)).toHaveProperty('error');
    });
});

describe('brokerExitBlock', () => {
    it('allows round-lot stocks and futures', () => {
        expect(brokerExitBlock(contract('STK'), 'S', 'Common', info)).toBeNull();
        expect(brokerExitBlock(contract('FUT', 'TXFR1'), 'F', 'Common', info)).toBeNull();
    });
    it('refuses odd lots, options, warrants and an older backend', () => {
        expect(brokerExitBlock(contract('STK'), 'S', 'IntradayOdd', info)).toMatch(/整股/);
        expect(brokerExitBlock(contract('OPT'), 'F', 'Common', info)).toMatch(/僅支援/);
        expect(brokerExitBlock(contract('WRT', '030392'), 'S', 'Common', info)).toMatch(/權證/);
        expect(brokerExitBlock(contract('STK'), 'S', 'Common', {} as ServerInfo)).toMatch(/後端/);
        expect(brokerExitBlock(contract('STK'), 'S', 'Common', undefined)).toMatch(/後端/);
    });
});

describe('exitAlreadyCrossed', () => {
    it.each([
        ['LessThanOrEqual', 95, 95, true], ['LessThanOrEqual', 95, 96, false],
        ['GreaterThanOrEqual', 105, 106, true], ['GreaterThanOrEqual', 105, 104, false],
        ['GreaterThanOrEqual', 105, null, false],
    ] as const)('%s %d vs %s', (comparison, trigger, last, expected) => {
        expect(exitAlreadyCrossed(comparison, trigger, last)).toBe(expected);
    });
});

describe('brokerExitBody', () => {
    const base = {
        account: { account_type: 'F', broker_id: 'B', account_id: 'A' }, instanceId: 'i', requestId: 'r',
        symbol: 'TXFK6', market: 'F', plan: { side: 'Sell', comparison: 'LessThanOrEqual' },
        quantity: 2, trigger: 95, limit: null, session: 'afterhours', start: '2026-12-16', end: '2026-12-23',
    } as const;
    it('futures market exit is a closing range-market IOC', () => {
        expect(brokerExitBody(base)).toMatchObject({ operation: 'condition_exit', quantity: 2, price_type: 'Market', price: 0, time_in_force: 'IOC', order_type: 'Close', session: 'afterhours' });
    });
    it('futures limit exit is ROD', () => {
        expect(brokerExitBody({ ...base, limit: 94 })).toMatchObject({ price_type: 'Limit', price: 94, time_in_force: 'ROD' });
    });
    it('stock lots are sent as shares, regular session', () => {
        expect(brokerExitBody({ ...base, market: 'S', account: { ...base.account, account_type: 'S' } }))
            .toMatchObject({ quantity: 2000, time_in_force: 'ROD', order_type: 'New', session: 'regular' });
    });
});

describe('risk check for exits', () => {
    it('keeps the risk lock and the quantity cap', () => {
        const before = { ...getRiskSettings() };
        onTestFinished(() => { setRiskSettings(before); });
        setRiskSettings({ locked: false, enabled: true, maxQty: 2 });
        expect(checkOrderAllowed(3, undefined, { exit: true })).toMatch(/上限/);
        setRiskSettings({ locked: true });
        expect(checkOrderAllowed(1, undefined, { exit: true })).toMatch(/風控鎖/);
    });
});
