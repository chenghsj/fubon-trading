// src/components/chart-ai-panel.css.ts — AI Agent 常駐面板頂欄與排版樣式

import { style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../theme.css';

export const topBar = style({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: vars.space.sm,
    padding: `${vars.space.xs} ${vars.space.md}`,
    background: vars.color.panel,
    borderBottom: `1px solid ${vars.color.border}`,
    flexShrink: 0,
    minWidth: 0,
});

export const topLeft = style({
    display: 'flex',
    alignItems: 'center',
    gap: vars.space.xs,
    minWidth: 0,
    flex: 1,
    overflow: 'hidden',
});

export const modeTabs = style({
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    padding: '2px',
    borderRadius: vars.radius.sm,
    background: vars.color.inset,
    border: `1px solid ${vars.color.border}`,
    flexShrink: 0,
});

const modeTabBase = style({
    selectors: {
        '&&': {
            height: '1.45rem',
            minHeight: '1.45rem',
            padding: '0 8px',
            fontSize: '0.68rem',
            fontWeight: 500,
        },
    },
});

export const modeTabBtn = styleVariants({
    normal: [modeTabBase, { color: vars.color.mutedForeground }],
    active: [
        modeTabBase,
        {
            selectors: {
                '&&': {
                    color: vars.color.onAccent,
                    background: vars.color.accent,
                    fontWeight: 600,
                },
            },
        },
    ],
});

export const targetLabel = style({
    fontSize: '0.72rem',
    fontWeight: 600,
    color: vars.color.foreground,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
});

export const mutedLabel = style({
    fontSize: '0.72rem',
    color: vars.color.mutedForeground,
});
