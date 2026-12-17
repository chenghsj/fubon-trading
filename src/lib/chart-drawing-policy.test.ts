// 畫圖物件權限（CONTEXT.md「鎖定」「AI 畫圖物件」）：一張表涵蓋
// 來源 × 鎖定 × 動作；UI、hook、圖層都依這張表。
import { describe, expect, it } from 'vitest';
import { AI_FIB_NAME_PREFIX } from './chart-drawing-fib';
import { aiMayReplace, isAiOwned, userMay, type DrawingAction } from './chart-drawing-policy';

const kinds = {
    manual: { tool: 'trend' },
    text: { tool: 'text' },
    aiLevel: { tool: 'horizontal', aiLevel: true },
    aiFib: { tool: 'fib', aiFib: true, name: AI_FIB_NAME_PREFIX },
    legacyFib: { tool: 'fib', name: AI_FIB_NAME_PREFIX },
} as const;

// [kind, locked] → move, editText, delete, restyle
const table: [keyof typeof kinds, boolean, boolean, boolean, boolean, boolean][] = [
    ['manual', false, true, false, true, true],
    ['manual', true, false, false, false, true],
    ['text', false, true, true, true, true],
    ['text', true, false, false, false, true],
    ['aiLevel', false, true, false, true, true],
    ['aiLevel', true, false, false, true, true],
    ['aiFib', false, true, false, true, true],
    ['aiFib', true, false, false, true, true],
    ['legacyFib', false, true, false, true, true],
    ['legacyFib', true, false, false, false, true],
];

describe('userMay', () => {
    it.each(table)('%s locked=%s → move %s, editText %s, delete %s, restyle %s', (kind, locked, move, editText, del, restyle) => {
        const d = { ...kinds[kind], locked };
        const got = (['move', 'editText', 'delete', 'restyle'] as DrawingAction[]).map(a => userMay(a, d));
        expect(got).toEqual([move, editText, del, restyle]);
    });
});

describe('AI ownership', () => {
    it('only an explicit mark makes a drawing AI-owned; a user copy is the user\'s', () => {
        expect(isAiOwned(kinds.aiLevel)).toBe(true);
        expect(isAiOwned(kinds.aiFib)).toBe(true);
        expect(isAiOwned(kinds.legacyFib)).toBe(false);
        expect(isAiOwned({ ...kinds.aiFib, aiFib: false })).toBe(false);
    });
    it('an AI redraw replaces its own, locked or not; a legacy fib only while unlocked', () => {
        expect(aiMayReplace('level', { ...kinds.aiLevel, locked: true })).toBe(true);
        expect(aiMayReplace('level', kinds.manual)).toBe(false);
        expect(aiMayReplace('fib', { ...kinds.aiFib, locked: true })).toBe(true);
        expect(aiMayReplace('fib', { ...kinds.legacyFib, locked: false })).toBe(true);
        expect(aiMayReplace('fib', { ...kinds.legacyFib, locked: true })).toBe(false);
        expect(aiMayReplace('fib', { ...kinds.aiFib, aiFib: false })).toBe(false);
        expect(aiMayReplace('level', kinds.aiFib)).toBe(false);
    });
    it('a level redraw for one timeframe keeps other timeframes\' levels', () => {
        const fourHour = { ...kinds.aiLevel, aiTf: '4h' };
        expect(aiMayReplace('level', fourHour, '4h')).toBe(true);
        expect(aiMayReplace('level', fourHour, '3m')).toBe(false);
        expect(aiMayReplace('level', fourHour)).toBe(true);
        expect(aiMayReplace('level', kinds.aiLevel, '3m')).toBe(true);
    });
});
