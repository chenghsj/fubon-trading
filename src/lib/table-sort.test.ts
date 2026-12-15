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
        // Actual wall-clock timestamps sort directly as YYYY-MM-DD|HH:MM:SS.ffffff
        expect(parseTaifexTimestampKey('2026-12-11 日盤 13:45:00')).toBe('2026-12-11|13:45:00.000000');
        expect(parseTaifexTimestampKey('2026-12-11 夜盤 15:02:54.430')).toBe('2026-12-11|15:02:54.430000');
        expect(parseTaifexTimestampKey('2026-12-12 夜盤 02:01:36.130')).toBe('2026-12-12|02:01:36.130000');
        expect(parseTaifexTimestampKey('2026-12-15 夜盤 01:17:44.950')).toBe('2026-12-15|01:17:44.950000');
        expect(parseTaifexTimestampKey('2026-12-15 日盤 09:00:00.000')).toBe('2026-12-15|09:00:00.000000');

        expect(
            compareSortValues('2026-12-15 夜盤 01:17:44.950', '2026-12-14 日盤 11:59:19.960', 'desc'),
        ).toBeLessThan(0);
        expect(
            compareSortValues('2026-12-15 日盤 09:00:00.000', '2026-12-15 夜盤 01:17:44.950', 'desc'),
        ).toBeLessThan(0);
        expect(
            compareSortValues('2026-12-15 夜盤 00:26:19.260', '2026-12-14 夜盤 22:56:12.830', 'desc'),
        ).toBeLessThan(0);

        // Pre-rolled backend dates (trade-review-workspace) must NOT be double-rolled
        expect(taifexTimeSortKey('15:02:54.430', 'afterhours', '2026-12-11')).toBe('2026-12-11 夜盤 15:02:54.430');
        expect(taifexTimeSortKey('00:46:38.070', 'afterhours', '2026-12-15')).toBe('2026-12-15 夜盤 00:46:38.070');
        expect(taifexTimeSortKey('09:00:05', 'regular')).toBe('1970-01-01 日盤 09:00:05');
        expect(taifexTimeSortKey('')).toBe('');

        // Raw Fubon filled_history night rows (rollAfterMidnight) advance Mon–Fri 00:00–05:00 to D+1, without double-rolling Sat/Sun
        expect(
            taifexTimeSortKey('00:46:38.070', 'afterhours', '2026/12/14', { rollAfterMidnight: true }),
        ).toBe('2026-12-15 夜盤 00:46:38.070');
        expect(
            taifexTimeSortKey('02:01:36.130', 'afterhours', '2026/12/11', { rollAfterMidnight: true }),
        ).toBe('2026-12-12 夜盤 02:01:36.130');
        expect(
            taifexTimeSortKey('02:01:36.130', 'afterhours', '2026/12/12', { rollAfterMidnight: true }),
        ).toBe('2026-12-12 夜盤 02:01:36.130');
        expect(
            taifexTimeSortKey('23:55:00.000', 'afterhours', '2026/12/14', { rollAfterMidnight: true }),
        ).toBe('2026-12-14 夜盤 23:55:00.000');

        // Reproduce screenshot sequence across 2026-12-11..12, 2026-12-14, 2026-12-15 post-midnight -> day -> evening
        const rowsInFifoAsc = [
            { id: 'fri-day-13', date: '2026-12-11', exit_at: '2026-12-11 日盤 13:45:00.000' },
            { id: 'fri-night-15', date: '2026-12-11', exit_at: '2026-12-11 夜盤 15:07:14.500' },
            { id: 'fri-night-16', date: '2026-12-11', exit_at: '2026-12-11 夜盤 16:58:51.690' },
            { id: 'sat-am-02', date: '2026-12-12', exit_at: '2026-12-12 夜盤 02:01:36.130' },
            { id: 'mon-day-09', date: '2026-12-14', exit_at: '2026-12-14 日盤 09:48:37.600' },
            { id: 'mon-day-11', date: '2026-12-14', exit_at: '2026-12-14 日盤 11:59:19.960' },
            { id: 'mon-night-20', date: '2026-12-14', exit_at: '2026-12-14 夜盤 20:24:45.120' },
            { id: 'tue-am-0026', date: '2026-12-15', exit_at: '2026-12-15 夜盤 00:26:19.260' },
            { id: 'tue-am-0042', date: '2026-12-15', exit_at: '2026-12-15 夜盤 00:42:19.130' },
            { id: 'tue-am-0044', date: '2026-12-15', exit_at: '2026-12-15 夜盤 00:44:31.920' },
            { id: 'tue-am-0117', date: '2026-12-15', exit_at: '2026-12-15 夜盤 01:17:44.950' },
            { id: 'tue-day-09', date: '2026-12-15', exit_at: '2026-12-15 日盤 09:00:00.000' },
            { id: 'tue-night-20', date: '2026-12-15', exit_at: '2026-12-15 夜盤 20:00:00.000' },
        ];
        const expectedDesc = [
            'tue-night-20',
            'tue-day-09',
            'tue-am-0117',
            'tue-am-0044',
            'tue-am-0042',
            'tue-am-0026',
            'mon-night-20',
            'mon-day-11',
            'mon-day-09',
            'sat-am-02',
            'fri-night-16',
            'fri-night-15',
            'fri-day-13',
        ];
        expect(
            sortRows(rowsInFifoAsc, { key: 'exit_at', dir: 'desc' }, (r, k) => r[k as keyof typeof r]).map((r) => r.id),
        ).toEqual(expectedDesc);
        expect(
            sortRows(rowsInFifoAsc, { key: 'date', dir: 'desc' }, (r, k) => r[k as keyof typeof r], ['exit_at']).map(
                (r) => r.id,
            ),
        ).toEqual(expectedDesc);

        // Raw night-session filled_history bare times sorted across midnight on the same Fubon date
        const nightFills = [
            { id: 'pm23', date: '2026/12/14', filled_time: '23:55:00.000' },
            { id: 'am00', date: '2026/12/14', filled_time: '00:46:38.070' },
        ];
        expect(
            sortRows(nightFills, { key: 'filled_time', dir: 'desc' }, (r, k) =>
                k === 'filled_time'
                    ? taifexTimeSortKey(r.filled_time, 'afterhours', r.date, { rollAfterMidnight: true })
                    : r[k as keyof typeof r],
            ).map((r) => r.id),
        ).toEqual(['am00', 'pm23']);
    });
});
