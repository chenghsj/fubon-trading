import { globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../theme.css';

export const safetyBanner = styleVariants({
    readonly: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: vars.space.xs,
        padding: `4px ${vars.space.sm}`,
        borderRadius: vars.radius.sm,
        background: vars.color.accentDim,
        border: `1px solid ${vars.color.accent}`,
        color: vars.color.foreground,
        fontSize: '0.7rem',
        fontWeight: 500,
    },
    paper: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: vars.space.xs,
        padding: `4px ${vars.space.sm}`,
        borderRadius: vars.radius.sm,
        background: vars.color.inset,
        border: `1px solid ${vars.color.border}`,
        color: vars.color.mutedForeground,
        fontSize: '0.7rem',
    },
});

export const costToggle = style({
    selectors: {
        '&&': {
            width: '100%',
            justifyContent: 'flex-start',
            gap: '6px',
            minWidth: 0,
        },
    },
});

export const costSummary = style({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: vars.font.mono,
    fontSize: '0.68rem',
    color: vars.color.mutedForeground,
});

export const dateInput = style({
    height: '1.75rem',
    padding: '0 6px',
    fontSize: '0.72rem',
    fontFamily: vars.font.mono,
    background: vars.color.inset,
    width: 'auto',
    minWidth: '8.5rem',
});

export const kpiGrid = style({
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(7.2rem, 1fr))',
    gap: vars.space.xs,
});

export const kpiCard = style({
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    padding: `${vars.space.xs} ${vars.space.sm}`,
    borderRadius: vars.radius.md,
    background: vars.color.panel,
    border: `1px solid ${vars.color.border}`,
    minWidth: 0,
});

export const kpiLabel = style({
    fontSize: '0.67rem',
    color: vars.color.mutedForeground,
});

const kpiValueBase = style({
    fontFamily: vars.font.mono,
    fontVariantNumeric: 'tabular-nums',
    fontSize: '0.84rem',
    fontWeight: 700,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
});

export const kpiValue = styleVariants({
    up: [kpiValueBase, { color: vars.color.up }],
    down: [kpiValueBase, { color: vars.color.down }],
    neutral: [kpiValueBase, { color: vars.color.foreground }],
});

export const kpiSub = style({
    fontFamily: vars.font.mono,
    fontVariantNumeric: 'tabular-nums',
    fontSize: '0.65rem',
    color: vars.color.mutedForeground,
});

export const sectionCard = style({
    display: 'flex',
    flexDirection: 'column',
    gap: vars.space.xs,
    padding: vars.space.sm,
    borderRadius: vars.radius.md,
    background: vars.color.panel,
    border: `1px solid ${vars.color.border}`,
});

export const sectionHeader = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: vars.space.xs,
});

export const subTabs = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '4px',
});

export const tableWrap = style({
    overflowX: 'auto',
    maxHeight: '14rem',
    overflowY: 'auto',
    border: `1px solid ${vars.color.border}`,
    borderRadius: vars.radius.sm,
    background: vars.color.inset,
});

export const table = style({
    width: '100%',
    borderCollapse: 'collapse',
    fontFamily: vars.font.mono,
    fontVariantNumeric: 'tabular-nums',
    fontSize: '0.71rem',
});

export const th = style({
    position: 'sticky',
    top: 0,
    background: vars.color.muted,
    color: vars.color.mutedForeground,
    fontWeight: 600,
    textAlign: 'left',
    padding: '4px 8px',
    borderBottom: `1px solid ${vars.color.border}`,
    whiteSpace: 'nowrap',
});

export const sortBar = style({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '4px',
});

export const sortLabel = style({
    fontSize: '0.67rem',
    color: vars.color.mutedForeground,
});

export const thBtn = style({
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    background: 'transparent',
    border: 'none',
    color: 'inherit',
    font: 'inherit',
    padding: 0,
    cursor: 'pointer',
    ':disabled': { cursor: 'default', opacity: 0.7 },
    ':focus-visible': { outline: `2px solid ${vars.color.accent}`, outlineOffset: 2, borderRadius: '3px' },
});

export const sortArrow = style({
    fontSize: '0.64rem',
    color: vars.color.accent,
    lineHeight: 1,
});

export const td = style({
    padding: '4px 8px',
    borderBottom: `1px solid ${vars.color.border}`,
    whiteSpace: 'nowrap',
    color: vars.color.foreground,
});

export const tdDir = styleVariants({
    up: [td, { color: vars.color.up, fontWeight: 600 }],
    down: [td, { color: vars.color.down, fontWeight: 600 }],
    neutral: [td, { color: vars.color.mutedForeground }],
});

export const verdictCard = style({
    display: 'flex',
    alignItems: 'flex-start',
    gap: vars.space.sm,
    padding: vars.space.md,
    borderRadius: vars.radius.md,
    background: vars.color.panel,
    border: `1px solid ${vars.color.border}`,
});

const gradeBadgeBase = style({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '2rem',
    height: '2rem',
    borderRadius: vars.radius.md,
    fontFamily: vars.font.display,
    fontSize: '1rem',
    fontWeight: 800,
    flexShrink: 0,
});

export const gradeBadge = styleVariants({
    A: [gradeBadgeBase, { background: vars.color.successDim, color: vars.color.success, border: `1px solid ${vars.color.success}` }],
    B: [gradeBadgeBase, { background: vars.color.accentDim, color: vars.color.accent, border: `1px solid ${vars.color.accent}` }],
    C: [gradeBadgeBase, { background: vars.color.inset, color: vars.color.amber, border: `1px solid ${vars.color.amber}` }],
    D: [gradeBadgeBase, { background: vars.color.dangerDim, color: vars.color.danger, border: `1px solid ${vars.color.danger}` }],
    none: [gradeBadgeBase, { background: vars.color.muted, color: vars.color.mutedForeground, border: `1px solid ${vars.color.border}` }],
});

export const verdictBody = style({
    flex: 1,
    minWidth: 0,
    fontSize: '0.84rem',
    lineHeight: 1.6,
    color: vars.color.foreground,
});

export const listBlock = style({
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    padding: vars.space.sm,
    borderRadius: vars.radius.md,
    background: vars.color.panel,
    border: `1px solid ${vars.color.border}`,
});

export const listTitle = style({
    fontFamily: vars.font.display,
    fontSize: '0.76rem',
    fontWeight: 700,
    color: vars.color.foreground,
});

export const listUl = style({
    margin: 0,
    paddingLeft: '1.1rem',
    display: 'flex',
    flexDirection: 'column',
    gap: '3px',
    fontSize: '0.78rem',
    lineHeight: 1.55,
    color: vars.color.foreground,
});

export const noteItem = style({
    display: 'flex',
    alignItems: 'flex-start',
    gap: vars.space.xs,
    padding: `${vars.space.xs} ${vars.space.sm}`,
    borderRadius: vars.radius.sm,
    background: vars.color.inset,
    border: `1px solid ${vars.color.border}`,
    fontSize: '0.76rem',
    lineHeight: 1.5,
});

const noteTagBase = style({
    fontFamily: vars.font.mono,
    fontSize: '0.66rem',
    fontWeight: 700,
    padding: '1px 5px',
    borderRadius: vars.radius.sm,
    flexShrink: 0,
});

export const noteTag = styleVariants({
    good: [noteTagBase, { background: vars.color.successDim, color: vars.color.success }],
    warn: [noteTagBase, { background: vars.color.accentDim, color: vars.color.amber }],
    mistake: [noteTagBase, { background: vars.color.dangerDim, color: vars.color.danger }],
});

export const noteScope = style({
    fontFamily: vars.font.mono,
    fontSize: '0.7rem',
    fontWeight: 600,
    color: vars.color.mutedForeground,
    flexShrink: 0,
});

export const historyList = style({
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
});

export const historyRow = style({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: vars.space.xs,
    padding: `4px ${vars.space.sm}`,
    borderRadius: vars.radius.sm,
    background: vars.color.inset,
    border: `1px solid ${vars.color.border}`,
    fontSize: '0.72rem',
});

export const historyLoadBtn = style({
    flex: 1,
    minWidth: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-start',
    gap: '6px',
    textAlign: 'left',
    overflow: 'hidden',
});

export const historyVerdict = style({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: vars.color.mutedForeground,
});

// AI 檢討面板內的手續費欄位：與備註輸入框同級的緊湊字級
export const costFields = style({
    fontSize: '0.72rem',
    gap: 8,
});
globalStyle(`.${costFields} input`, {
    minHeight: '1.85rem',
    padding: '0 8px',
});

// 追問區：每輪問答之間一條分隔線，問題用粗體、答案沿用 markdownBody
export const followUpItem = style({
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    paddingBottom: vars.space.xs,
    borderBottom: `1px solid ${vars.color.border}`,
});

export const followUpQuestion = style({
    fontSize: '0.8rem',
    fontWeight: 700,
    color: vars.color.foreground,
    whiteSpace: 'pre-wrap',
});

export const followUpMeta = style({
    fontSize: '0.68rem',
    color: vars.color.mutedForeground,
});

export const followUpChips = style({
    display: 'flex',
    flexWrap: 'wrap',
    gap: vars.space.xs,
});
