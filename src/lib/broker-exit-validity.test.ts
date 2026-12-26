import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exitDateProblem, exitEndDate, exitEndText, exitWeekday, lastExitDate, type ExitTerm } from './broker-exit-validity';

const stock: ExitTerm = { market: 'S', session: 'regular' };
const day: ExitTerm = { market: 'F', session: 'regular' };
const night: ExitTerm = { market: 'F', session: 'afterhours' };
const at = (taipei: string) => vi.setSystemTime(new Date(`${taipei}:00+08:00`));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('最短期限', () => {
    // 2026-12-23 是週三
    it.each([
        ['日盤盤中 → 當天', '2026-12-23T10:00', day, '2026-12-23'],
        ['日盤收盤後 → 下一個平日', '2026-12-23T14:00', day, '2026-12-24'],
        ['夜盤時段選日盤 → 隔天日盤', '2026-12-23T20:00', day, '2026-12-24'],
        ['週五收盤後 → 週一', '2026-12-25T14:00', day, '2026-12-28'],
        ['股票盤中', '2026-12-23T13:00', stock, '2026-12-23'],
        ['股票收盤後', '2026-12-23T13:31', stock, '2026-12-24'],
        ['夜盤午夜前 → 隔天', '2026-12-23T20:00', night, '2026-12-24'],
        ['夜盤午夜後 → 當天', '2026-12-24T01:00', night, '2026-12-24'],
        ['白天先設夜盤 → 隔天，不是今天', '2026-12-23T10:00', night, '2026-12-24'],
        ['週五夜盤 → 週一', '2026-12-25T20:00', night, '2026-12-28'],
        ['週六凌晨 → 週一', '2026-12-26T01:00', night, '2026-12-28'],
        ['週六白天 → 週一夜盤收盤的週二', '2026-12-26T12:00', night, '2026-12-29'],
        ['週一凌晨沒有夜盤 → 週二', '2026-12-28T02:00', night, '2026-12-29'],
        ['盤別未定照夜盤', '2026-12-23T10:00', { market: 'F', session: '' }, '2026-12-24'],
    ] as const)('%s', (_, now, term, expected) => {
        at(now);
        expect(exitEndDate('short', term)).toBe(expected);
    });
});

it('固定天數與結算日取較早的一個；結算日不明不限制，股票不看結算日', () => {
    at('2026-12-23T10:00');
    expect(['week', 'month', 'max'].map(v => exitEndDate(v as 'week', day))).toEqual(['2026-12-30', '2027-01-22', '2027-03-22']);
    const settles = { ...day, deliveryDate: '2027-01-20' };
    expect(['week', 'month', 'max'].map(v => exitEndDate(v as 'week', settles))).toEqual(['2026-12-30', '2027-01-20', '2027-01-20']);
    expect(lastExitDate({ ...day, deliveryDate: '' })).toBe('2027-03-22');
    expect(lastExitDate({ ...stock, deliveryDate: '2026-12-24' })).toBe('2027-03-22');
});

it('拒絕過去、超過 90 天、超過結算日的日期', () => {
    at('2026-12-23T10:00');
    expect(exitDateProblem('2026-12-23', day)).toBeNull();
    expect(exitDateProblem('2027-03-22', day)).toBeNull();
    expect(exitDateProblem('', day)).toContain('早於今天');
    expect(exitDateProblem('2026-12-22', day)).toContain('早於今天');
    expect(exitDateProblem('2027-03-23', day)).toContain('90 天');
    expect(exitDateProblem('2027-01-21', { ...day, deliveryDate: '2027-01-20' })).toContain('結算日 1/20');
    expect(exitDateProblem('2026-12-23', { ...day, deliveryDate: '2026-12-16' })).toContain('已過結算日');
});

it('拒絕涵蓋不到所選盤別的日期', () => {
    at('2026-12-23T10:00');
    expect(exitDateProblem('2026-12-23', night)).toContain('最早要到 12/24');
    expect(exitDateProblem('2026-12-24', night)).toBeNull();
    at('2026-12-23T14:00');
    expect(exitDateProblem('2026-12-23', day)).toContain('最早要到 12/24');
    expect(exitDateProblem('2026-12-23', stock)).toContain('最早要到 12/24');
    expect(exitDateProblem('2026-12-24', day)).toBeNull();
});

it('結算日收盤後，或結算日當晚的夜盤，不能再建立', () => {
    const settles = { deliveryDate: '2026-12-23' };
    at('2026-12-22T20:00');
    expect(exitDateProblem(exitEndDate('week', { ...night, ...settles }), { ...night, ...settles })).toBeNull();
    at('2026-12-23T10:00');
    expect(exitDateProblem(exitEndDate('week', { ...day, ...settles }), { ...day, ...settles })).toBeNull();
    expect(exitDateProblem(exitEndDate('week', { ...night, ...settles }), { ...night, ...settles })).toContain('結算');
    at('2026-12-23T14:00');
    expect(exitDateProblem(exitEndDate('week', { ...day, ...settles }), { ...day, ...settles })).toContain('結算');
});

it('圖上的期限文字', () => {
    at('2026-12-23T10:00');
    expect([undefined, null, 'x', '2026-12-24', '2026-12-23', '2026-12-22'].map(exitEndText)).toEqual(['', '', '', '至12/24', '至12/23（最後一天）', '至12/22（已過期）']);
    expect(exitWeekday('2026-12-23')).toBe('三');
});
