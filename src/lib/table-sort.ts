// src/lib/table-sort.ts — Pure stable sorting utilities for financial data tables.

export type SortDir = 'asc' | 'desc';

export interface SortState {
    key: string;
    dir: SortDir;
}

const NUMERIC_STRING_RE = /^[+-]?\d[\d,]*(?:\.\d+)?$/;
const TAIFEX_AT_RE =
    /^(\d{4})[-/](\d{2})[-/](\d{2})\s+(夜盤|日盤)\s+(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/;

/**
 * Parse `"YYYY-MM-DD 夜盤/日盤 HH:MM:SS(.fff)"` into a pure wall-clock
 * chronologically sortable key (`YYYY-MM-DD|HH:MM:SS.ffffff`).
 */
export function parseTaifexTimestampKey(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const match = TAIFEX_AT_RE.exec(value.trim());
    if (!match) return null;
    const [, yyyy, mm, dd, , hh, min, sec = '00', rawFrac = ''] = match;
    const frac = rawFrac.padEnd(6, '0').slice(0, 6);
    return `${yyyy}-${mm}-${dd}|${hh}:${min}:${sec}.${frac}`;
}

function rollAfterMidnightDate(isoDate: string): string {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
    if (!match) return isoDate;
    const dt = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
    const dow = dt.getUTCDay();
    if (dow < 1 || dow > 5) return isoDate;
    dt.setUTCDate(dt.getUTCDate() + 1);
    return dt.toISOString().slice(0, 10);
}

/**
 * Build a sortable TAIFEX timestamp string from separated `time`, `session`, and optional `date` fields.
 */
export function taifexTimeSortKey(
    time: string | null | undefined,
    session?: string | null,
    date?: string | null,
    opts?: { rollAfterMidnight?: boolean },
): string {
    const trimmedTime = (time ?? '').trim();
    if (!trimmedTime) return '';
    const trimmedDate = (date ?? '').trim().replace(/\//g, '-');
    const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/.exec(trimmedTime);
    if (!timeMatch) {
        return trimmedDate ? `${trimmedDate} ${trimmedTime}` : trimmedTime;
    }
    let baseDate = /^\d{4}-\d{2}-\d{2}$/.test(trimmedDate) ? trimmedDate : '1970-01-01';
    if (opts?.rollAfterMidnight && session === 'afterhours' && Number(timeMatch[1]) < 13) {
        baseDate = rollAfterMidnightDate(baseDate);
    }
    const sessionLabel = session === 'afterhours' ? '夜盤' : '日盤';
    return `${baseDate} ${sessionLabel} ${trimmedTime}`;
}

function isMissing(value: unknown): boolean {
    if (value === null || value === undefined) return true;
    if (typeof value === 'number') return !Number.isFinite(value);
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed === '' || trimmed === '—';
    }
    return false;
}

function parseFiniteNumber(value: unknown): number | null {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!NUMERIC_STRING_RE.test(trimmed)) return null;
        const parsed = Number(trimmed.replace(/,/g, ''));
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

/**
 * Toggle 3-state sort cycle: unset -> defaultDir -> opposite dir -> null (original order).
 */
export function nextSortState(
    current: SortState | null,
    key: string,
    defaultDir: SortDir = 'desc',
): SortState | null {
    if (!current || current.key !== key) {
        return { key, dir: defaultDir };
    }
    if (current.dir === defaultDir) {
        return { key, dir: defaultDir === 'desc' ? 'asc' : 'desc' };
    }
    return null;
}

/**
 * Compare two cell values; missing values always sort after populated values regardless of direction.
 */
export function compareSortValues(a: unknown, b: unknown, dir: SortDir): number {
    const aMissing = isMissing(a);
    const bMissing = isMissing(b);
    if (aMissing && bMissing) return 0;
    if (aMissing) return 1;
    if (bMissing) return -1;

    const factor = dir === 'asc' ? 1 : -1;
    const numA = parseFiniteNumber(a);
    const numB = parseFiniteNumber(b);
    if (numA !== null && numB !== null) {
        if (numA === numB) return 0;
        return (numA < numB ? -1 : 1) * factor;
    }

    const tsA = parseTaifexTimestampKey(a);
    const tsB = parseTaifexTimestampKey(b);
    if (tsA !== null && tsB !== null) {
        if (tsA === tsB) return 0;
        return (tsA < tsB ? -1 : 1) * factor;
    }

    const strA = typeof a === 'object' ? JSON.stringify(a) : String(a);
    const strB = typeof b === 'object' ? JSON.stringify(b) : String(b);
    const cmp = strA.localeCompare(strB, 'zh-Hant', { numeric: true, sensitivity: 'base' });
    if (cmp === 0) return 0;
    return (cmp < 0 ? -1 : 1) * factor;
}

/**
 * Return a newly sorted shallow copy of rows using a stable sort, or an unsorted copy when sort is null.
 */
export function sortRows<T>(
    rows: readonly T[],
    sort: SortState | null,
    getValue: (row: T, key: string) => unknown,
    tieBreakerKeys?: readonly string[],
): T[] {
    if (!sort) return [...rows];
    const indexed = rows.map((row, index) => ({ row, index }));
    indexed.sort((left, right) => {
        const cmp = compareSortValues(getValue(left.row, sort.key), getValue(right.row, sort.key), sort.dir);
        if (cmp !== 0) return cmp;
        if (tieBreakerKeys) {
            for (const tieKey of tieBreakerKeys) {
                if (tieKey === sort.key) continue;
                const tieCmp = compareSortValues(getValue(left.row, tieKey), getValue(right.row, tieKey), sort.dir);
                if (tieCmp !== 0) return tieCmp;
            }
        }
        return left.index - right.index;
    });
    return indexed.map((entry) => entry.row);
}
