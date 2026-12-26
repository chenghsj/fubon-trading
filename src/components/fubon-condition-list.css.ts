import { globalStyle, style } from '@vanilla-extract/css';
import { vars } from '../theme.css';

// 面板預設寬度（約 555px 內容寬）就能一列一張
const wide = '(min-width: 540px)';
const columns = 'minmax(88px, 1.2fr) minmax(50px, .7fr) minmax(118px, 1.7fr) minmax(40px, .5fr) minmax(70px, .9fr) minmax(82px, .8fr) 44px';

export const toolbar = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 10 });
export const account = style({ display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0, flex: '1 1 180px', maxWidth: 260, color: vars.color.mutedForeground, fontSize: '0.72rem' });
export const filters = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, marginLeft: 'auto' });
export const icon = style({ flexShrink: 0, marginTop: 3 });
export const list = style({ display: 'flex', flexDirection: 'column', minWidth: 0 });
export const rows = style({ listStyle: 'none', margin: 0, padding: 0 });
export const head = style({ display: 'none', color: vars.color.mutedForeground, fontSize: '0.72rem', padding: '0 0 6px', gap: 8,
    '@container': { [wide]: { display: 'grid', gridTemplateColumns: columns } } });
export const item = style({ borderTop: `1px solid ${vars.color.border}`, padding: '10px 0' });
export const endedItem = style([item, { color: vars.color.mutedForeground }]);
// 窄面板：第一行商品與取消，第二行觸發條件與狀態，第三行其餘欄位，各帶欄名
export const row = style({ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px', alignItems: 'start', lineHeight: 1.5,
    '@container': { [wide]: { gridTemplateColumns: columns } } });
globalStyle(`${row} > span`, { display: 'flex', flexDirection: 'column', minWidth: 0, overflowWrap: 'anywhere', fontVariantNumeric: 'tabular-nums' });
globalStyle(`${row} > [data-label]::before`, { content: 'attr(data-label)', color: vars.color.mutedForeground, fontSize: '0.68rem',
    '@container': { [wide]: { display: 'none' } } });
const placed = (gridRow: number, gridColumn: string) => ({ gridRow, gridColumn, '@container': { [wide]: { gridRow: 'auto', gridColumn: 'auto' } } });
export const product = style(placed(1, '1 / 3'));
globalStyle(`${row} > [data-label='觸發條件']`, placed(2, '1 / 3'));
globalStyle(`${row} > [data-label='狀態']`, placed(2, '3'));
for (const label of ['方向', '數量', '有效期間']) globalStyle(`${row} > [data-label='${label}']`, placed(3, 'auto'));
export const badges = style({ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 2 });
export const badge = style({ padding: '0 6px', borderRadius: 4, background: vars.color.inset, color: vars.color.mutedForeground, fontSize: '0.68rem', lineHeight: 1.7, whiteSpace: 'nowrap' });
export const action = style({ ...placed(1, '3'), alignItems: 'flex-end' });
export const attached = style({ marginTop: 6, paddingLeft: 10 });
export const attachedRow = style({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, color: vars.color.mutedForeground, fontSize: '0.72rem', lineHeight: 1.5 });
export const review = style({ display: 'flex', flexDirection: 'column', gap: 6, margin: '8px 0 2px', padding: '10px 12px', border: `1px solid ${vars.color.accent}`, borderRadius: 4, color: vars.color.foreground, lineHeight: 1.6, overflowWrap: 'anywhere' });
export const buttons = style({ display: 'flex', flexWrap: 'wrap', gap: 8 });
export const empty = style({ padding: '24px 8px', textAlign: 'center', color: vars.color.mutedForeground, borderTop: `1px solid ${vars.color.border}` });
export const lookup = style({ borderTop: `1px solid ${vars.color.border}`, paddingTop: 10 });
globalStyle(`${lookup} > summary`, { cursor: 'pointer', color: vars.color.mutedForeground });
globalStyle(`${lookup}[open] > summary`, { marginBottom: 10 });
