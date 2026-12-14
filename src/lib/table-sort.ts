// src/lib/table-sort.ts — Pure stable sorting utilities for financial data tables.

export type SortDir = 'asc' | 'desc';

export interface SortState {
    key: string;
    dir: SortDir;
}

const NUMERIC_STRING_RE = /^[+-]?\d[\d,]*(?:\.\d+)?$/;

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
): T[] {
    if (!sort) return [...rows];
    const indexed = rows.map((row, index) => ({ row, index }));
    indexed.sort((left, right) => {
        const cmp = compareSortValues(getValue(left.row, sort.key), getValue(right.row, sort.key), sort.dir);
        return cmp !== 0 ? cmp : left.index - right.index;
    });
    return indexed.map((entry) => entry.row);
}
