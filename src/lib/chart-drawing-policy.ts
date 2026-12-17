// src/lib/chart-drawing-policy.ts — what may be done to a 畫圖物件, by whom
// (CONTEXT.md「鎖定」「AI 畫圖物件」). Every caller asks here: the drawings
// hook before it changes anything, the tools UI and the object list for
// their enabled states, the layer for whether to paint handles. The store
// only keeps drawings; it decides nothing.

import { isAiFibDrawing } from './chart-drawing-fib';

type PolicyDrawing = { tool: string; locked?: boolean; aiLevel?: boolean; aiTf?: string; aiFib?: boolean; name?: string };

/** What the user does to a drawing.
 * - move: drag it, drag a control point, change a price or coordinate
 * - editText: change a text drawing's text
 * - delete: remove it (list, toolbar, Delete key, 清除全部)
 * - restyle: style, fib settings, name, hide, behind, order, copy, lock / unlock */
export type DrawingAction = 'move' | 'editText' | 'delete' | 'restyle';

/** Made by AI and marked so (AI 價位, AI 斐波那契). A legacy fib known only
 * by its name prefix is not: it may be the user's own, locked by them. */
export function isAiOwned(d: PolicyDrawing): boolean {
    return d.aiLevel === true || d.aiFib === true;
}

/** May the user do `action` to `d`? A lock guards the position: it stops
 * move, editText and delete; an AI-owned drawing's lock only stops moving it. */
export function userMay(action: DrawingAction, d: PolicyDrawing): boolean {
    if (action === 'editText' && d.tool !== 'text') return false;
    if (action === 'restyle' || !d.locked) return true;
    return action === 'delete' && isAiOwned(d);
}

/** The drawings AI redraws replace. */
export type AiDrawingKind = 'level' | 'fib';

/** May an AI redraw or clear of `kind` replace `d`? Always for its own, locked
 * or edited; a legacy name-prefixed fib only while unlocked. A level redraw
 * for one timeframe (`tf`) keeps other timeframes' levels so they stack; a
 * legacy level with no timeframe, or a redraw with none, replaces any. */
export function aiMayReplace(kind: AiDrawingKind, d: PolicyDrawing, tf?: string): boolean {
    if (kind === 'level') return d.aiLevel === true && (!tf || !d.aiTf || d.aiTf === tf);
    return isAiFibDrawing(d) && (d.aiFib === true || !d.locked);
}
