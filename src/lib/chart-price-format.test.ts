import { describe, expect, it, vi } from 'vitest';
import { chartTickPriceFormat, createPriceFormatSync } from './chart-price-format';

const txf = { code: 'TXFR1', security_type: 'FUT', exchange: 'TAIFEX', tick: 1 };
const tsmc = { code: '2330', security_type: 'STK', exchange: 'TSE' };
const tse = { code: '001', security_type: 'IND', exchange: 'TSE' };

describe('chart price format', () => {
    it('有跳動點的商品依跳動點顯示，指數／還沒價格照 2 位小數', () => {
        const f = chartTickPriceFormat(txf, 23456)!;
        expect(f.format).toMatchObject({ type: 'custom', minMove: 1 });
        if (f.format.type !== 'custom') throw new Error('custom');
        expect(f.format.formatter(23456.37)).toBe('23456');
        expect(f.format.formatter(123456)).toBe('123456'); // 軸標籤不分千位
        const s = chartTickPriceFormat(tsmc, 1500)!;
        expect(s.format.minMove).toBe(5);
        if (s.format.type !== 'custom') throw new Error('custom');
        expect(s.format.formatter(1502.6)).toBe('1505');
        expect(s.format.formatter(88.37)).toBe('88.4');
        expect(chartTickPriceFormat(tse, 23000)).toBeNull();
        expect(chartTickPriceFormat(tsmc, null)).toBeNull();
        expect(chartTickPriceFormat(null, 100)).toBeNull();
    });

    it('價差為負（組合商品）仍依跳動點顯示，穿越 0 不重設格式', () => {
        const apply = vi.fn();
        const sync = createPriceFormatSync(apply);
        sync.sync(txf, -3);
        sync.sync(txf, 2);
        expect(apply).toHaveBeenCalledTimes(1);
        expect(apply.mock.calls[0]![0]).toMatchObject({ type: 'custom', minMove: 1 });
        expect(apply.mock.calls[0]![0].formatter(-3.4)).toBe('-3');
        expect(chartTickPriceFormat(txf, 0)).toBeNull();
    });

    it('只在格式改變時套用，reset 後一定再套用一次', () => {
        const apply = vi.fn();
        const sync = createPriceFormatSync(apply);
        sync.sync(tsmc, null); // 還沒價格：先 2 位
        sync.sync(tsmc, null);
        sync.sync(tsmc, 1500);
        sync.sync(tsmc, 1495); // 同一級距不重設
        sync.sync(tsmc, 990); // 換級距（1 元）重設
        sync.sync(tse, 23000);
        const label = (c: any[]) => c[0].type === 'custom' ? `tick ${c[0].minMove}` : `digits ${c[0].precision}`;
        expect(apply.mock.calls.map(label)).toEqual(['digits 2', 'tick 5', 'tick 1', 'digits 2']);
        sync.reset();
        sync.sync(tse, 23000);
        expect(apply).toHaveBeenCalledTimes(5);
    });

    it('刻度不吸附（跳 5 放大時不印一排重複的 1500），formatter 讀最新商品資料', () => {
        const f = chartTickPriceFormat(tsmc, 1500)!;
        if (f.format.type !== 'custom') throw new Error('custom');
        expect(f.format.tickmarksFormatter([1498, 1499, 1500, 1501])).toEqual(['1498', '1499', '1500', '1501']);
        expect(f.format.tickmarksFormatter([88.25, 88.5, NaN])).toEqual(['88.3', '88.5', '']);
        // 同一個 key（商品、級距沒變）但商品資料更新：formatter 用最新的
        let latest: Record<string, unknown> = { code: 'TXO', security_type: 'OPT', exchange: 'TAIFEX', tick: 1 };
        const apply = vi.fn();
        const sync = createPriceFormatSync(apply);
        sync.sync(latest as any, 200);
        latest = { ...latest, tick: 0.5 };
        sync.sync(latest as any, 200.5);
        // 先前套上的 formatter（同 key 時 series 上留的就是它）也改用最新的商品資料
        expect(apply.mock.calls[0]![0].formatter(30.4)).toBe('30.5');
    });
});
