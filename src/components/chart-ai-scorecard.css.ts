import { style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../theme.css';

export const intro = style({
    fontSize: '0.72rem',
    lineHeight: 1.55,
    color: vars.color.mutedForeground,
});

export const sectionTitle = style({
    fontFamily: vars.font.display,
    fontSize: '0.75rem',
    fontWeight: 600,
    color: vars.color.foreground,
    margin: `${vars.space.xs} 0 0`,
});

export const tableWrap = style({
    flexShrink: 0,
    overflowX: 'auto',
    border: `1px solid ${vars.color.border}`,
    borderRadius: vars.radius.md,
    background: vars.color.panel,
});

export const table = style({
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: '0.74rem',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
});

// Narrow side panels: short headers and a wrapping name column keep 平均 R on screen.
export const headCell = style({
    padding: '5px 6px',
    textAlign: 'right',
    fontWeight: 600,
    fontSize: '0.68rem',
    color: vars.color.mutedForeground,
    borderBottom: `1px solid ${vars.color.border}`,
    selectors: { '&:first-child': { textAlign: 'left' } },
});

export const cell = style({
    padding: '5px 6px',
    textAlign: 'right',
    fontFamily: vars.font.mono,
    borderTop: `1px solid ${vars.color.border}`,
    selectors: { 'tr:first-child > &': { borderTop: 'none' } },
});

// Under the figure it qualifies, so a narrow panel keeps its width for the row names.
export const cellNote = style({
    display: 'block',
    fontSize: '0.64rem',
    lineHeight: 1.3,
    color: vars.color.mutedForeground,
});

export const labelCell = style({
    padding: '5px 6px',
    textAlign: 'left',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
    color: vars.color.foreground,
    borderTop: `1px solid ${vars.color.border}`,
    selectors: { 'tr:first-child > &': { borderTop: 'none' } },
});

export const tone = styleVariants({
    up: { color: vars.color.up },
    down: { color: vars.color.down },
    flat: { color: vars.color.mutedForeground },
});

export const hint = style({
    fontSize: '0.7rem',
    color: vars.color.amber,
});

export const note = style({
    fontSize: '0.72rem',
    lineHeight: 1.55,
    color: vars.color.foreground,
});

export const sideLine = style({
    display: 'flex',
    flexWrap: 'wrap',
    gap: '2px 12px',
    fontSize: '0.74rem',
    fontVariantNumeric: 'tabular-nums',
    color: vars.color.foreground,
});

export const sideLabel = style({
    color: vars.color.mutedForeground,
    marginRight: '4px',
});

export const muted = style({
    color: vars.color.mutedForeground,
});
