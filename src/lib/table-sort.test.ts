import { describe, expect, it } from 'vitest';
import { compareSortValues, nextSortState, parseTaifexTimestampKey, sortRows, taifexTimeSortKey } from './table-sort';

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

    it('sorts TAIFEX night/day timestamps and applies date tie-breakers chronologically without gaps', () => {
        // Reproduce Screenshot 4 sequence across 2026-12-11, 2026-12-14, and active night 2026-12-15
        expect(parseTaifexTimestampKey('2026-12-11 夜盤 15:02:54.430')).toBe('2026-12-11|0|15:02:54.430000');
        expect(parseTaifexTimestampKey('2026-12-11 夜盤 02:01:36.130')).toBe('2026-12-11|1|02:01:36.130000');
        expect(parseTaifexTimestampKey('2026-12-11 日盤 13:45:00')).toBe('2026-12-11|2|13:45:00.000000');

        expect(
            compareSortValues('2026-12-11 日盤 13:45:00.000', '2026-12-11 夜盤 16:58:51.690', 'desc'),
        ).toBeLessThan(0);
        expect(
            compareSortValues('2026-12-11 夜盤 02:01:36.130', '2026-12-11 夜盤 16:58:51.690', 'desc'),
        ).toBeLessThan(0);

        expect(taifexTimeSortKey('15:02:54.430', 'afterhours', '2026-12-11')).toBe('2026-12-11 夜盤 15:02:54.430');
        expect(taifexTimeSortKey('09:00:05', 'regular')).toBe('1970-01-01 日盤 09:00:05');
        expect(taifexTimeSortKey('')).toBe('');

        const rowsInFifoAsc = [
            { id: 'thu-night-15', date: '2026-12-11', exit_at: '2026-12-11 夜盤 15:07:14.500' },
            { id: 'thu-night-16', date: '2026-12-11', exit_at: '2026-12-11 夜盤 16:58:51.690' },
            { id: 'fri-am-02', date: '2026-12-11', exit_at: '2026-12-11 夜盤 02:01:36.130' },
            { id: 'fri-day-13', date: '2026-12-11', exit_at: '2026-12-11 日盤 13:45:00.000' },
            { id: 'fri-night-22', date: '2026-12-14', exit_at: '2026-12-14 夜盤 22:10:00.000' },
            { id: 'mon-day-12', date: '2026-12-14', exit_at: '2026-12-14 日盤 12:56:16.010' },
            { id: 'mon-day-13', date: '2026-12-14', exit_at: '2026-12-14 日盤 13:13:46.920' },
            { id: 'mon-night-20', date: '2026-12-15', exit_at: '2026-12-15 夜盤 20:30:00.000' },
        ];
        const expectedDesc = [
            'mon-night-20',
            'mon-day-13',
            'mon-day-12',
            'fri-night-22',
            'fri-day-13',
            'fri-am-02',
            'thu-night-16',
            'thu-night-15',
        ];
        expect(
            sortRows(rowsInFifoAsc, { key: 'exit_at', dir: 'desc' }, (r, k) => r[k as keyof typeof r]).map((r) => r.id),
        ).toEqual(expectedDesc);
        expect(
            sortRows(rowsInFifoAsc, { key: 'date', dir: 'desc' }, (r, k) => r[k as keyof typeof r], ['exit_at']).map(
                (r) => r.id,
            ),
        ).toEqual(expectedDesc);
    });
});
