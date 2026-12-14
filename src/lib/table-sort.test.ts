import { describe, expect, it } from 'vitest';
import { compareSortValues, nextSortState, sortRows } from './table-sort';

describe('table-sort', () => {
    it('cycles sort state cleanly through default -> opposite -> null', () => {
        const s1 = nextSortState(null, 'estimated_gross_pnl', 'desc');
        expect(s1).toEqual({ key: 'estimated_gross_pnl', dir: 'desc' });
        const s2 = nextSortState(s1, 'estimated_gross_pnl', 'desc');
        expect(s2).toEqual({ key: 'estimated_gross_pnl', dir: 'asc' });
        expect(nextSortState(s2, 'estimated_gross_pnl', 'desc')).toBeNull();

        const t1 = nextSortState(null, 'code', 'asc');
        expect(t1).toEqual({ key: 'code', dir: 'asc' });
        const t2 = nextSortState(t1, 'code', 'asc');
        expect(t2).toEqual({ key: 'code', dir: 'desc' });
        expect(nextSortState(t2, 'code', 'asc')).toBeNull();

        // Switching columns restarts with the new column's default direction
        expect(nextSortState(t1, 'exit_at', 'desc')).toEqual({ key: 'exit_at', dir: 'desc' });
    });

    it('sorts numeric, formatted comma/signed strings, dates, and keeps missing values at bottom', () => {
        const values = ['—', -200, '+1,500', null, 0, '350', '', undefined, '+50.5'];
        const desc = sortRows(values, { key: 'v', dir: 'desc' }, (x) => x);
        expect(desc.slice(0, 5)).toEqual(['+1,500', '350', '+50.5', 0, -200]);
        expect(desc.slice(5)).toEqual(['—', null, '', undefined]);

        const asc = sortRows(values, { key: 'v', dir: 'asc' }, (x) => x);
        expect(asc.slice(0, 5)).toEqual([-200, 0, '+50.5', '350', '+1,500']);
        expect(asc.slice(5)).toEqual(['—', null, '', undefined]);

        expect(compareSortValues('2026-12-08 01:02:03', '2026-12-07 23:59:59', 'desc')).toBeLessThan(0);
        expect(compareSortValues('2026/12/07', '2026/12/14', 'asc')).toBeLessThan(0);
    });

    it('preserves original index order on ties and when sort is null', () => {
        const rows = [
            { id: 'a', code: 'TMFL6', pnl: 100 },
            { id: 'b', code: 'QEFL6', pnl: 100 },
            { id: 'c', code: 'TXFL6', pnl: 200 },
        ];
        expect(sortRows(rows, null, (r, k) => r[k as keyof typeof r]).map((r) => r.id)).toEqual(['a', 'b', 'c']);
        expect(sortRows(rows, { key: 'pnl', dir: 'asc' }, (r, k) => r[k as keyof typeof r]).map((r) => r.id)).toEqual([
            'a',
            'b',
            'c',
        ]);
        expect(sortRows(rows, { key: 'pnl', dir: 'desc' }, (r, k) => r[k as keyof typeof r]).map((r) => r.id)).toEqual([
            'c',
            'a',
            'b',
        ]);
    });
});
