// @vitest-environment jsdom
// 指標圖例列：數值寬度只增不減（橫排時位數變動不會讓圖例來回換列）
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { newInstance } from '../lib/indicator-defs';
import { IndicatorLegendRow } from './indicator-legend-row';

const inst = newInstance('vwap');
const noop = () => {};
const indicators = {
    instances: [inst], openSettings: noop, patchInstance: noop, moveIndicator: noop,
    duplicateIndicator: noop, toggleFavorite: noop, removeIndicator: noop,
};
const row = (text: string, scopeKey = '2330|5') => createElement(IndicatorLegendRow, {
    inst, tfMinutes: 5, values: [{ label: 'VWAP', text, color: '#fff' }], indicators, scopeKey,
});
const minWidth = (r: ReactTestRenderer) =>
    r.root.findByProps({ 'data-indicator-output': 'VWAP' }).props.style.minWidth;

describe('IndicatorLegendRow 數值寬度', () => {
    it('位數變多就加寬，變回來不縮', () => {
        let r!: ReactTestRenderer;
        act(() => { r = create(row('999.9')); });
        expect(minWidth(r)).toBe('5ch');
        act(() => r.update(row('1000.0')));
        expect(minWidth(r)).toBe('6ch');
        act(() => r.update(row('999.9')));
        expect(minWidth(r)).toBe('6ch');
    });
    // scopeKey 與 values 由圖表同一批更新（接線在 candle-chart-ohlc.test 驗）
    it('換商品或週期後重新量，不沿用上一檔的位數', () => {
        let r!: ReactTestRenderer;
        act(() => { r = create(row('39,580.5')); });
        expect(minWidth(r)).toBe('8ch');
        act(() => r.update(row('101.2', '2330|1')));
        expect(minWidth(r)).toBe('5ch');
    });
});
