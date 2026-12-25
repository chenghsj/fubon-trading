// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { nativeQueryTimeout } from './native-panels';

it.each([
    [{ operation: 'realized', start: '2026-01-01', end: '2026-12-25' }, 25_000],
    [{ operation: 'futopt_matched_pnl', start: '2026-11-24', end: '2026-12-25' }, 45_000],
    [{ operation: 'futopt_matched_pnl', start: '2026-11-23', end: '2026-12-25' }, 120_000],
    [{ operation: 'futopt_matched_pnl' }, 45_000],
])('配對損益超過 31 天時給較長的等待時間 %#', (body, expected) => {
    expect(nativeQueryTimeout(body)).toBe(expected);
});
