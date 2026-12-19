import { globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../theme.css';

export const root = style({ display: 'flex', flexDirection: 'column', gap: 12, padding: 12, minWidth: 0, height: '100%', overflow: 'auto', containerType: 'inline-size', fontFamily: vars.font.body, fontSize: '0.78rem' });
export const notice = style({ display: 'flex', alignItems: 'flex-start', gap: 8, paddingBottom: 10, borderBottom: `1px solid ${vars.color.border}`, lineHeight: 1.6 });
export const badge = style({ whiteSpace: 'nowrap', fontWeight: 600 });
export const muted = style({ color: vars.color.mutedForeground, fontSize: '0.72rem', lineHeight: 1.6 });
export const tabs = style({ display: 'flex', gap: 4, flexWrap: 'wrap' });
export const tabGroups = style({ display: 'flex', flexDirection: 'column', gap: 4 });
export const tabGroup = style({ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: 8, alignItems: 'baseline' });
export const tabGroupLabel = style({ color: vars.color.mutedForeground, fontSize: '0.7rem', fontWeight: 600, whiteSpace: 'nowrap' });
export const warning = style({ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 10px', borderRadius: 4, border: `1px solid ${vars.color.accent}`, color: vars.color.foreground, lineHeight: 1.6 });
export const fields = style({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 145px), 1fr))', gap: 10, alignItems: 'end' });
export const label = style({ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 });
export const input = style({ width: '100%', minWidth: 0, minHeight: 32, padding: '5px 8px', border: `1px solid ${vars.color.border}`, borderRadius: 4, background: vars.color.panel, color: vars.color.foreground, font: 'inherit', ':focus-visible': { outline: `2px solid ${vars.color.accent}`, outlineOffset: 1 } });
// 收合列與展開後的欄位之間留一點距離
export const costBox = style({ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 });
export const costToggle = style({
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    width: '100%',
    minWidth: 0,
    minHeight: 28,
    padding: '2px 6px',
    fontSize: '0.72rem',
    border: 0,
    borderRadius: 4,
    background: 'transparent',
    color: vars.color.foreground,
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    ':hover': { background: vars.color.inset },
    ':focus-visible': { outline: `2px solid ${vars.color.accent}`, outlineOffset: 1 },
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
export const metrics = style({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8 });
export const metric = style({ borderBottom: `1px solid ${vars.color.border}`, padding: '8px 0', display: 'flex', flexDirection: 'column', gap: 6 });
export const value = style({ fontFamily: vars.font.mono, fontSize: '1.3rem', fontVariantNumeric: 'tabular-nums' });
export const tone = styleVariants({
    up: { color: vars.color.up, fontWeight: 600 },
    down: { color: vars.color.down, fontWeight: 600 },
    neutral: {},
});
export const tableWrap = style({ overflowX: 'auto', minHeight: 110, borderTop: `1px solid ${vars.color.border}` });
export const table = style({ width: '100%', borderCollapse: 'collapse', whiteSpace: 'nowrap', textAlign: 'right' });
globalStyle(`.${table} th`, { padding: '9px 8px', fontWeight: 500, borderBottom: `1px solid ${vars.color.border}` });
globalStyle(`.${table} th:first-child`, { textAlign: 'left' });
globalStyle(`.${table} td`, { padding: '8px', textAlign: 'right' });
globalStyle(`.${table} td:first-child`, { textAlign: 'left' });
globalStyle(`.${table} td[colspan]`, { padding: '24px 8px', textAlign: 'center', color: vars.color.mutedForeground });
export const actions = style({ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginTop: 'auto' });
export const condition = style({ display: 'grid', gridTemplateColumns: 'minmax(90px, 1fr) 76px minmax(75px, 1fr) auto', gap: 6, alignItems: 'end', '@container': { '(max-width: 360px)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } } });
export const section = style({ display: 'flex', flexDirection: 'column', gap: 8 });
export const calendar = style({ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: 1, background: vars.color.border, border: `1px solid ${vars.color.border}` });
export const day = style({ minHeight: 46, padding: 6, background: vars.color.panel, fontFamily: vars.font.mono, fontSize: '0.72rem' });
export const chart = style({ minHeight: 100, display: 'grid', placeItems: 'center', borderLeft: `1px solid ${vars.color.border}`, borderBottom: `1px solid ${vars.color.border}`, color: vars.color.mutedForeground });
export const sortBar = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 });
export const sortLabel = style({ color: vars.color.mutedForeground, fontSize: '0.72rem' });
export const thBtn = style({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    background: 'transparent',
    border: 'none',
    color: 'inherit',
    font: 'inherit',
    padding: 0,
    cursor: 'pointer',
    ':disabled': { cursor: 'default', opacity: 0.7 },
    ':focus-visible': { outline: `2px solid ${vars.color.accent}`, outlineOffset: 2, borderRadius: 3 },
});
export const sortArrow = style({ fontSize: '0.68rem', color: vars.color.accent, lineHeight: 1 });
