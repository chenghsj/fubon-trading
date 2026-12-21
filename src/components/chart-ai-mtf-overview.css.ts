// src/components/chart-ai-mtf-overview.css.ts — AI 面板「多週期總覽」樣式

import { style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../theme.css';

export const root = style({
    flexShrink: 0,
    borderBottom: `1px solid ${vars.color.border}`,
    background: vars.color.panel,
    padding: `${vars.space.xs} ${vars.space.md}`,
    fontSize: '0.7rem',
});

export const header = style({
    display: 'flex',
    alignItems: 'center',
    gap: vars.space.xs,
    minHeight: '1.5rem',
});

export const title = style({
    fontWeight: 600,
    color: vars.color.foreground,
    flex: 1,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    background: 'none',
    border: 'none',
    padding: 0,
    cursor: 'pointer',
    font: 'inherit',
    textAlign: 'left',
});

export const message = style({
    color: vars.color.mutedForeground,
    fontSize: '0.66rem',
});

export const table = style({
    display: 'flex',
    flexDirection: 'column',
    marginTop: 2,
});

const rowBase = style({
    display: 'grid',
    gridTemplateColumns: '2.4rem 2.2rem minmax(0, 1fr) auto',
    columnGap: vars.space.sm,
    alignItems: 'center',
    rowGap: 1,
    width: '100%',
    padding: '3px 4px',
    border: 'none',
    borderRadius: vars.radius.sm,
    background: 'none',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    color: 'inherit',
    selectors: {
        '&:hover': { background: vars.color.inset },
    },
});

export const row = styleVariants({
    normal: [rowBase],
    active: [rowBase, { background: vars.color.inset }],
});

const cell = style({ minWidth: 0 });

export const interval = style([cell, {
    fontVariantNumeric: 'tabular-nums',
    fontWeight: 600,
    color: vars.color.foreground,
}]);

const chipBase = style([cell, { fontWeight: 600, whiteSpace: 'nowrap' }]);

export const chip = styleVariants({
    bullish: [chipBase, { color: vars.color.up }],
    bearish: [chipBase, { color: vars.color.down }],
    neutral: [chipBase, { color: vars.color.mutedForeground }],
    none: [chipBase, { color: vars.color.mutedForeground, fontWeight: 400 }],
});

export const levels = style([cell, {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: vars.color.foreground,
    fontVariantNumeric: 'tabular-nums',
}]);

/** 第二行：方向摘要，從方向欄開始跨到最右，最多兩行。 */
export const summary = style([cell, {
    gridColumn: '2 / -1',
    color: vars.color.mutedForeground,
    lineHeight: 1.35,
    overflow: 'hidden',
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 2,
}]);

export const age = style([cell, {
    whiteSpace: 'nowrap',
    color: vars.color.mutedForeground,
    textAlign: 'right',
}]);

export const stale = style({
    color: vars.color.amber,
});

export const verdict = style({
    marginTop: 4,
    padding: '3px 6px',
    borderRadius: vars.radius.sm,
    background: vars.color.inset,
    color: vars.color.foreground,
    lineHeight: 1.4,
});

/** 結論下方的說明：哪些週期因結果可能過時而沒有列入。 */
export const staleNote = style({
    marginTop: 4,
    padding: '0 6px',
    color: vars.color.amber,
    fontSize: '0.66rem',
    lineHeight: 1.4,
});

export const activeMark = style({
    color: vars.color.accent,
    marginRight: 2,
});

export const rowGroup = style({ display: 'flex', flexDirection: 'column' });

/** 圖已切走的週期，點開後在列下方展開它的分析重點。 */
export const detail = style({
    margin: '0 4px 4px 2.6rem',
    padding: '4px 6px',
    borderLeft: `2px solid ${vars.color.border}`,
    color: vars.color.foreground,
    lineHeight: 1.45,
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
});
