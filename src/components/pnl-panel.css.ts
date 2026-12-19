// src/components/pnl-panel.css.ts

import { style } from '@vanilla-extract/css';
import { vars } from '../theme.css';

export const summary = style({
    display: 'flex',
    alignItems: 'center',
    gap: vars.space.lg,
    padding: `${vars.space.sm} ${vars.space.md}`,
    borderBottom: `1px solid ${vars.color.border}`,
});

export const bigStat = style({
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
});

export const bigLabel = style({
    fontSize: '0.64rem',
    color: vars.color.mutedForeground,
});

export const bigValue = style({
    fontFamily: vars.font.mono,
    fontSize: '1.4rem',
    fontWeight: 700,
    fontVariantNumeric: 'tabular-nums',
});

export const curve = style({
    flex: 1,
    height: '44px',
    minWidth: 0,
});

export const zeroLine = style({
    stroke: vars.color.border,
    strokeWidth: 1,
    strokeDasharray: '2 2',
});

export const curveUp = style({ stroke: vars.color.up });
export const curveDown = style({ stroke: vars.color.down });

// 查詢列：間距與字級比照富邦查詢面板（fubon-api-panel 的 root），兩邊的日期欄位看起來一致
export const rangeBar = style({
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    padding: 12,
    flexShrink: 0,
    minWidth: 0,
    fontFamily: vars.font.body,
    fontSize: '0.78rem',
});

export const rangeMeta = style({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: vars.space.sm,
    minWidth: 0,
});

export const rangeNotes = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: vars.space.sm,
    minWidth: 0,
});
