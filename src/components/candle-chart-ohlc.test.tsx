// candle-chart K 棒讀值列（issue #240）整合測試：游標移動選中 K 棒、離開回最新、
// tick 更新最新一根、顯示／隱藏開關跟面板設定
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { created, crosshairHandlers, kbars, priceScaleOptions, T as wall } from './chart-session.test-harness';

vi.hoisted(() => {
    const store = new Map<string, string>();
    const ls = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k), key: () => null, length: 0 };
    (globalThis as any).localStorage = ls;
    (globalThis as any).window = Object.assign(globalThis, { addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, location: { search: '', href: 'http://x/' } });
    (globalThis as any).document = { addEventListener() {}, removeEventListener() {}, createElement: () => ({ style: {}, getContext: () => null }), body: {} };
});
vi.mock('../lib/trade', () => ({ notify: () => {}, placeQuickOrder: async () => {} }));
vi.mock('../lib/shioaji', () => ({ cancelOrder: async () => {}, updateOrderPrice: async () => {} }));
vi.mock('lightweight-charts', async () => (await import('./chart-session.test-harness')).lwMock());

let quote: any = undefined;
const listeners = new Set<() => void>();
vi.mock('../hooks/use-stream', async () => {
    const React = await import('react');
    return {
        useQuote: () =>
            React.useSyncExternalStore(
                (l: () => void) => {
                    listeners.add(l);
                    return () => listeners.delete(l);
                },
                () => quote,
            ),
    };
});
const fetchMock = vi.fn();
vi.mock('../lib/chart-history', () => ({
    fetchChartHistory: (...a: unknown[]) => fetchMock(...a),
    nextChartHistoryRevision: () => Math.random(),
}));

import { CandleChart } from './candle-chart';
import { getChartCrosshairFree } from '../lib/chart-price-prefs';
import { newInstance, saveInstances } from '../lib/indicator-defs';

const fut = { code: 'TXFR1', security_type: 'FUT', exchange: 'TAIFEX', target_code: 'TXFJ6', tick: 1 } as any;
const stk = { code: '2330', security_type: 'STK', exchange: 'TSE', target_code: null } as any;

const flush = async () => {
    for (let i = 0; i < 6; i++) await act(async () => {});
};
const frame = async () => {
    await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
    });
};
const mounted: ReactTestRenderer[] = [];
function mount(props: any) {
    let r!: ReactTestRenderer;
    act(() => {
        r = create(createElement(CandleChart, props), {
            createNodeMock: () => ({ clientWidth: 800, clientHeight: 400, getBoundingClientRect: () => ({ width: 800, height: 400, left: 0, top: 0 }), addEventListener() {}, removeEventListener() {}, style: {} }),
        });
    });
    mounted.push(r);
    return r;
}
const setNow = (s: string) => vi.setSystemTime(new Date(`${s}+08:00`));
const field = (r: ReactTestRenderer, key: string): ReactTestInstance | undefined =>
    r.root.findAll((n) => n.props['data-ohlc'] === key && typeof n.type === 'string')[0];
const text = (n: ReactTestInstance | undefined): string =>
    n ? n.children.map((c) => (typeof c === 'string' ? c : text(c))).join('') : '';
const toggle = (r: ReactTestRenderer) =>
    r.root.findAll((n) => n.type === 'button' && n.props['aria-label'] === 'K 棒讀值')[0]!;
const move = async (time: number | undefined) => {
    for (const h of crosshairHandlers) h(time === undefined ? { point: undefined, time: undefined, seriesData: new Map() } : { point: { x: 10, y: 10 }, time, seriesData: new Map() });
    await frame();
};

// 1 分 K（時間標籤＝收盤時刻），5 分 K 聚合後：09:05 / 09:10 / 09:15 三根
const DATA = kbars([['2026-10-08T09:00:00', '2026-10-08T09:15:00', (t) => 20000 + (t - wall('2026-10-08T09:00:00')) / 60]]);

beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
        key: () => null,
        length: 0,
    });
    vi.stubGlobal('requestAnimationFrame', (cb: any) => setTimeout(cb, 0));
    vi.stubGlobal('cancelAnimationFrame', (id: any) => clearTimeout(id));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
    vi.useFakeTimers({ toFake: ['Date'] });
    created.length = 0;
    crosshairHandlers.length = 0;
    quote = undefined;
    fetchMock.mockReset();
});
afterEach(() => {
    for (const m of mounted.splice(0)) act(() => m.unmount());
    listeners.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('CandleChart K 棒讀值（#240）', () => {
    it('puts OHLC and MA above the canvas and renders volume only as a managed subpane', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const r = mount({ contract: fut });
        await flush();
        const readouts = r.root.findByProps({ 'data-chart-readouts': 'main' });
        const canvas = r.root.findByProps({ 'data-chart-canvas': 'true' });
        expect(readouts.findAll(node => node.props['data-ohlc'] === 'row')).toHaveLength(1);
        expect(canvas.findAll(node => node.props['data-ohlc'] === 'row')).toHaveLength(0);
        expect(field(r, 'volume')).toBeUndefined();
        expect(created.filter(series => series.kind === 'Histogram').every(series => series.pane! > 0)).toBe(true);
        expect(created.filter(series => series.kind === 'Histogram').at(-1)!.options.priceFormat).toEqual({ type: 'volume' });
    });

    it('volume follows the hovered candle and remains hidden when explicitly disabled', async () => {
        setNow('2026-10-08T09:16:00');
        const data = { ...DATA, Volume: DATA.Volume.map((_, i) => i + 1) };
        fetchMock.mockResolvedValue(data);
        const volume = newInstance('volume');
        saveInstances([volume]);
        const r = mount({ contract: fut });
        await flush();
        const value = () => r.root.findAll(node => node.type === 'span' && node.props['data-indicator-output'] === '成交量')[0];
        expect(text(value())).toBe('65');
        const bars = created.filter(series => series.kind === 'Candlestick').at(-1)!.last as any[];
        await move(bars[0].time);
        expect(text(value())).toBe('15');
        await move(undefined);
        expect(text(value())).toBe('65');
        const row = r.root.findAll(node => node.type === 'div' && node.props['data-indicator-id'] === volume.id)[0]!;
        await act(async () => row.findAll(node => node.type === 'button' && node.props.title === '隱藏')[0]!.props.onClick());
        expect(value()).toBeUndefined();
    });
    it('volume updates with ticks inside the current candle, without waiting for the next one', async () => {
        setNow('2026-10-08T09:14:00');
        fetchMock.mockResolvedValue(DATA);
        saveInstances([newInstance('volume')]);
        const r = mount({ contract: fut });
        await flush();
        const value = () => text(r.root.findAll(node => node.type === 'span' && node.props['data-indicator-output'] === '成交量')[0]);
        const series = created.filter(s => s.kind === 'Histogram').at(-1)!;
        const bars = created.filter(s => s.kind === 'Candlestick').at(-1)!.last as any[];
        const last = bars.at(-1);
        const before = Number(value());
        const seriesCount = created.length;
        const tick = async (close: number, volume: number, seq: number) => {
            quote = { tick: { code: 'TXFR1', date: '2026-10-08', time: '09:14:30', close, volume }, seq, lastDir: 0, flashSeq: 0 };
            act(() => listeners.forEach((l) => l()));
            await flush();
        };
        await tick(last.open + 100, 2, 1);
        expect(value()).toBe(String(before + 2));
        expect(series.update).toHaveBeenLastCalledWith(expect.objectContaining({ time: last.time, value: before + 2 }));
        const upColor = series.update.mock.lastCall![0].color;
        // 同一根翻黑：量繼續累加，柱色跟著 K 棒方向
        await tick(last.open - 100, 3, 2);
        expect(value()).toBe(String(before + 5));
        expect(series.update).toHaveBeenLastCalledWith(expect.objectContaining({ time: last.time, value: before + 5 }));
        expect(series.update.mock.lastCall![0].color).not.toBe(upColor);
        // 就地更新，不重建指標序列
        expect(created).toHaveLength(seriesCount);
        // 停在前一根時讀值不被即時更新蓋掉
        await move(bars[0].time);
        const hovered = value();
        await tick(last.open, 1, 3);
        expect(value()).toBe(hovered);
        await move(undefined);
        expect(value()).toBe(String(before + 6));
    });
    it('other indicators refresh their last point within the current candle', async () => {
        setNow('2026-10-08T09:14:00');
        fetchMock.mockResolvedValue(DATA);
        const ma = newInstance('sma');
        ma.params.period = 2;
        saveInstances([ma]);
        const r = mount({ contract: fut });
        await flush();
        const value = () => text(r.root.findAll(node => node.type === 'button' && node.props['data-ma-period'] === 2)[0]);
        const bars = created.filter(s => s.kind === 'Candlestick').at(-1)!.last as any[];
        const close = bars.at(-2).close + 2000;
        const before = value();
        const seriesCount = created.length;
        quote = { tick: { code: 'TXFR1', date: '2026-10-08', time: '09:14:30', close, volume: 1 }, seq: 1, lastDir: 0, flashSeq: 0 };
        act(() => listeners.forEach((l) => l()));
        await flush();
        await act(async () => { await new Promise((done) => setTimeout(done, 400)); });
        const expected = (bars.at(-2).close + close) / 2;
        expect(value()).not.toBe(before);
        expect(created.filter(s => s.kind === 'Line').at(-1)!.update).toHaveBeenLastCalledWith(expect.objectContaining({ time: bars.at(-1).time, value: expected }));
        expect(created).toHaveLength(seriesCount);
    });
    it('圖例數值的寬度在換商品後依新商品重新量', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue({ ...DATA, Volume: DATA.Volume.map(() => 1_234_567) });
        saveInstances([newInstance('volume')]);
        const r = mount({ contract: fut });
        await flush();
        const value = () => r.root.findAll(node => node.type === 'span' && node.props['data-indicator-output'] === '成交量')[0]!;
        expect(text(value())).toHaveLength(9); // 百萬級的量，含千分位
        expect(value().props.style.minWidth).toBe('9ch');
        // 換商品當下圖例還是上一檔的數值；新數值到了以後寬度不能還記著上一檔的 9 個字
        fetchMock.mockResolvedValue({ ...DATA, Volume: DATA.Volume.map(() => 42) });
        act(() => r.update(createElement(CandleChart, { contract: { ...fut, code: 'MXFR1', target_code: 'MXFJ6' } } as any)));
        await flush();
        expect(text(value()).length).toBeLessThan(9);
        expect(value().props.style.minWidth).toBe(`${text(value()).length}ch`);
    });
    it('volume still updates live when other indicators are on the chart', async () => {
        setNow('2026-10-08T09:14:00');
        fetchMock.mockResolvedValue(DATA);
        const ma = newInstance('sma');
        ma.params.period = 2;
        saveInstances([ma, newInstance('volume')]);
        const r = mount({ contract: fut });
        await flush();
        const value = () => text(r.root.findAll(node => node.type === 'span' && node.props['data-indicator-output'] === '成交量')[0]);
        const before = Number(value());
        quote = { tick: { code: 'TXFR1', date: '2026-10-08', time: '09:14:30', close: 20010, volume: 2 }, seq: 1, lastDir: 0, flashSeq: 0 };
        act(() => listeners.forEach((l) => l()));
        await flush();
        expect(value()).toBe(String(before + 2));
    });
    // 量差分、去重、試撮過濾的細節在 src/lib/live-bars.test.ts；這裡只驗圖表接線
    it('does not count trades made while the chart was on another symbol', async () => {
        setNow('2026-10-08T09:14:00');
        fetchMock.mockResolvedValue(DATA);
        saveInstances([newInstance('volume')]);
        const r = mount({ contract: fut });
        await flush();
        const value = () => text(r.root.findAll(node => node.type === 'span' && node.props['data-indicator-output'] === '成交量')[0]);
        const emit = async (next: any) => {
            quote = next;
            act(() => listeners.forEach((l) => l()));
            await flush();
        };
        const tick = (volume: number, total: number, seq: number) => emit({ tick: { code: 'TXFR1', date: '2026-10-08', time: '09:14:30', close: 20010, volume }, tradeVolume: { epoch: 1, total }, seq, lastDir: 0, flashSeq: 0 });
        await tick(2, 2, 1);
        await emit(undefined);
        act(() => r.update(createElement(CandleChart, { contract: { ...fut, code: 'MXFR1', target_code: 'MXFJ6' } } as any)));
        await flush();
        act(() => r.update(createElement(CandleChart, { contract: fut } as any)));
        await flush();
        const before = Number(value());
        // A 在離開期間累計到 502；歷史已含那些量，只能加這一筆的 3 口
        await tick(3, 502, 9);
        expect(value()).toBe(String(before + 3));
    });
    it('draws every trade of a merged notification into the live candles', async () => {
        setNow('2026-10-08T09:20:00');
        fetchMock.mockResolvedValue(DATA);
        mount({ contract: fut, interval: '1m', onIntervalChange: () => {} });
        await flush();
        const candle = created.filter(s => s.kind === 'Candlestick').at(-1)!;
        const buffer = { count: 0, items: [] as any[] };
        let total = 0;
        const trade = (time: string, price: number, volume: number) => {
            buffer.items.push({ date: '2026-10-08', time, price, volume });
            buffer.count += 1;
            total += volume;
            quote = {
                tick: { code: 'TXFR1', date: '2026-10-08', time, close: price, volume },
                tradeVolume: { epoch: 1, total }, tradeLog: { epoch: 1, count: buffer.count, buffer },
                seq: buffer.count, lastDir: 0, flashSeq: 0,
            };
        };
        const notify = async () => {
            act(() => listeners.forEach((l) => l()));
            await flush();
        };
        trade('09:20:10', 20030, 1);
        await notify();
        candle.update.mockClear();
        // 同一次通知合併了本分鐘的高點、收盤，以及下一分鐘的開盤
        trade('09:20:20', 20100, 2);
        trade('09:20:59', 20050, 1);
        trade('09:21:01', 20060, 3);
        trade('09:21:02', 20040, 1);
        await notify();
        expect(candle.update.mock.calls.map(([bar]: any[]) => bar)).toEqual([
            { time: wall('2026-10-08T09:21:00'), open: 20030, high: 20100, low: 20030, close: 20050 },
            { time: wall('2026-10-08T09:22:00'), open: 20060, high: 20060, low: 20040, close: 20040 },
        ]);
    });
    it('groups MA periods in one compact row and follows the hovered bar without warmup lookahead', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const ma = newInstance('sma');
        ma.params.period = 2;
        saveInstances([ma]);
        const r = mount({ contract: fut });
        await flush();
        const values = () => r.root.findAll(node => node.type === 'button' && node.props['data-ma-period'] === 2);
        expect(r.root.findAll(node => node.type === 'div' && node.props['data-ma-legend'] === 'row')).toHaveLength(1);
        expect(values()).toHaveLength(1);
        expect(text(values()[0])).toMatch(/^\(2\)[\d,.]+▲$/);
        const bars = created.filter(c => c.kind === 'Candlestick').at(-1)!.last as any[];
        await move(bars[0].time);
        expect(text(values()[0])).toBe('(2)—');
        await move(bars[1].time);
        expect(text(values()[0])).toMatch(/^\(2\)[\d,.]+$/); // First complete average has no predecessor.
        const hovered = text(values()[0]);
        setNow('2026-10-08T09:19:00');
        quote = { tick: { code: 'TXFR1', date: '2026-10-08', time: '09:19:00', close: 20200, volume: 2 }, seq: 1, lastDir: 0, flashSeq: 0 };
        await act(async () => { for (const listener of listeners) listener(); });
        await flush();
        expect(text(values()[0])).toBe(hovered);
        await move(undefined);
        expect(text(values()[0])).toMatch(/^\(2\)[\d,.]+▲$/);
    });
    it('compact MA still respects showValues=false and hidden state', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const ma = newInstance('sma');
        ma.params.period = 2;
        ma.showValues = false;
        const hidden = { ...newInstance('sma'), params: { period: 3 }, hidden: true };
        saveInstances([ma, hidden]);
        const r = mount({ contract: fut });
        await flush();
        const values = r.root.findAll(node => node.type === 'button' && node.props['data-ma-period']);
        expect(values.map(text)).toEqual(['(2)', '(3)']);
        expect(values[1]!.props['data-dimmed']).toBe(true);
        expect(r.root.findAll(node => node.type === 'span' && node.props['data-ma-direction'] !== undefined)).toHaveLength(0);
    });
    it('預設顯示最新一根；游標移到某根顯示那根；離開回最新', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const r = mount({ contract: fut });
        await flush();
        const bars = created.filter((c) => c.kind === 'Candlestick').at(-1)!.last as any[];
        expect(bars.length).toBe(3);
        const [first, second, last] = bars;
        // 最新一根
        expect(text(field(r, 'close'))).toBe(`收${last.close.toLocaleString('en-US')}`);
        expect(text(field(r, 'high'))).toBe(`高${last.high.toLocaleString('en-US')}`);
        expect(text(field(r, 'low'))).toBe(`低${last.low.toLocaleString('en-US')}`);
        // 游標移到第二根
        await move(second.time);
        expect(text(field(r, 'close'))).toBe(`收${second.close.toLocaleString('en-US')}`);
        expect(text(field(r, 'open'))).toBe(`開${second.open.toLocaleString('en-US')}`);
        expect(text(field(r, 'change'))).toContain(`+${second.close - first.close}`);
        // 游標離開
        await move(undefined);
        expect(text(field(r, 'close'))).toBe(`收${last.close.toLocaleString('en-US')}`);
    });

    it('同一個 frame 內多次游標事件以最後一次為準', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const r = mount({ contract: fut });
        await flush();
        const [first, second] = created.filter((c) => c.kind === 'Candlestick').at(-1)!.last as any[];
        for (const h of crosshairHandlers) {
            h({ point: { x: 1, y: 1 }, time: first.time, seriesData: new Map() });
            h({ point: { x: 2, y: 1 }, time: second.time, seriesData: new Map() });
        }
        await frame();
        expect(text(field(r, 'close'))).toBe(`收${second.close.toLocaleString('en-US')}`);
        for (const h of crosshairHandlers) {
            h({ point: { x: 1, y: 1 }, time: first.time, seriesData: new Map() });
            h({ point: undefined, time: undefined, seriesData: new Map() });
        }
        await frame();
        expect(r.root.findByProps({ 'data-ohlc': 'row' }).props['data-hovering']).toBe(false);
    });

    it('窄面板只留高低收，資訊列使用圖區上方的可用寬度', async () => {
        vi.stubGlobal('ResizeObserver', class {
            constructor(private cb: (e: any[]) => void) {}
            observe() { this.cb([{ contentRect: { width: 300 } }]); }
            disconnect() {}
            unobserve() {}
        });
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const r = mount({ contract: fut });
        await flush();
        expect(field(r, 'open')).toBeUndefined();
        expect(field(r, 'volume')).toBeUndefined();
        expect(field(r, 'close')).toBeDefined();
        expect(r.root.findByProps({ 'data-ohlc': 'row' }).props.style).toEqual({ maxWidth: 284 });
    });

    it('tick 更新最新一根的收盤與高低', async () => {
        setNow('2026-10-08T09:14:00');
        fetchMock.mockResolvedValue(DATA);
        const r = mount({ contract: fut });
        await flush();
        quote = { tick: { code: 'TXFR1', date: '2026-10-08', time: '09:14:30', close: 20100, volume: 2 }, seq: 1, lastDir: 0, flashSeq: 0 };
        act(() => listeners.forEach((l) => l()));
        await flush();
        expect(text(field(r, 'close'))).toBe('收20,100');
        expect(text(field(r, 'high'))).toBe('高20,100');
    });

    it('股票依跳動價位顯示小數（2330 千元以上整數）', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(kbars([['2026-10-08T09:00:00', '2026-10-08T09:05:00', () => 1085]]));
        const r = mount({ contract: stk });
        await flush();
        expect(text(field(r, 'close'))).toBe('收1,085');
    });

    it('指數固定兩位小數', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(kbars([['2026-10-08T09:00:00', '2026-10-08T09:05:00', () => 49313.44]]));
        const r = mount({ contract: { code: '001', security_type: 'IND', exchange: 'TSE', target_code: null } });
        await flush();
        expect(text(field(r, 'close'))).toBe('收49,313.44');
    });

    it('面板設定：開關呼叫 onShowOhlcChange，受控關閉時不顯示', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        let shown: boolean | undefined;
        const onShowOhlcChange = (v: boolean) => (shown = v);
        const r = mount({ contract: fut, showOhlc: true, onShowOhlcChange });
        await flush();
        expect(toggle(r).props['aria-pressed']).toBe(true);
        act(() => toggle(r).props.onClick());
        expect(shown).toBe(false);
        act(() => r.update(createElement(CandleChart, { contract: fut, showOhlc: false, onShowOhlcChange } as any)));
        await flush();
        expect(field(r, 'row')).toBeUndefined();
        expect(toggle(r).props['aria-pressed']).toBe(false);
    });

    it('彈出視窗（不受控）：開關在元件內切換', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const r = mount({ contract: fut });
        await flush();
        expect(field(r, 'row')).toBeDefined();
        act(() => toggle(r).props.onClick());
        expect(field(r, 'row')).toBeUndefined();
    });

    it('最高／最低標記（#240）：工具列開關跟面板設定，彈出視窗在元件內切換', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const hl = (r: ReactTestRenderer) =>
            r.root.findAll((n) => n.type === 'button' && n.props['aria-label'] === '最高最低標記')[0]!;
        let shown: boolean | undefined;
        const onShowHighLowChange = (v: boolean) => (shown = v);
        const r = mount({ contract: fut, showHighLow: true, onShowHighLowChange });
        await flush();
        expect(hl(r).props['aria-pressed']).toBe(true);
        act(() => hl(r).props.onClick());
        expect(shown).toBe(false);
        act(() => r.update(createElement(CandleChart, { contract: fut, showHighLow: false, onShowHighLowChange } as any)));
        expect(hl(r).props['aria-pressed']).toBe(false);
        const popout = mount({ contract: fut });
        await flush();
        expect(hl(popout).props['aria-pressed']).toBe(true);
        act(() => hl(popout).props.onClick());
        expect(hl(popout).props['aria-pressed']).toBe(false);
    });

    it('K 棒價格標籤依跳動點顯示：期貨照 1 點、股票照價位級距；換商品跟著換', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const r = mount({ contract: fut });
        await flush();
        const candles = () => created.filter((s) => s.kind === 'Candlestick').at(-1)!;
        const futFmt = candles().options.priceFormat;
        expect(futFmt).toMatchObject({ type: 'custom', minMove: 1 });
        expect(futFmt.formatter(20015.4)).toBe('20015');
        fetchMock.mockResolvedValue(kbars([['2026-10-08T09:00:00', '2026-10-08T09:15:00', () => 1000]]));
        act(() => r.update(createElement(CandleChart, { contract: stk } as any)));
        await flush();
        const stkFmt = candles().options.priceFormat;
        expect(stkFmt).toMatchObject({ type: 'custom', minMove: 5 });
        expect(stkFmt.formatter(1002.6)).toBe('1005');
        // 刻度不吸附，免得放大時印出一排重複的價位
        expect(stkFmt.tickmarksFormatter([1001, 1002])).toEqual(['1001', '1002']);
    });

    it('分價量疊圖：預設隱藏，開關跟面板設定，右鍵切換列數疏密', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const vp = (r: ReactTestRenderer) =>
            r.root.findAll((n) => n.type === 'button' && n.props['aria-label'] === '分價量')[0]!;
        let shown: boolean | undefined;
        const onShowVolProfileChange = (v: boolean) => (shown = v);
        const r = mount({ contract: fut, onShowVolProfileChange });
        await flush();
        expect(vp(r).props['aria-pressed']).toBe(false);
        act(() => vp(r).props.onClick());
        expect(shown).toBe(true);
        act(() => r.update(createElement(CandleChart, { contract: fut, showVolProfile: true, onShowVolProfileChange } as any)));
        expect(vp(r).props['aria-pressed']).toBe(true);
        expect(vp(r).props.title).toContain('列數中');
        act(() => vp(r).props.onContextMenu({ preventDefault() {} }));
        expect(vp(r).props.title).toContain('列數細');
        act(() => vp(r).props.onContextMenu({ preventDefault() {} }));
        act(() => vp(r).props.onContextMenu({ preventDefault() {} }));
        expect(vp(r).props.title).toContain('列數中');
        const popout = mount({ contract: fut });
        await flush();
        expect(vp(popout).props['aria-pressed']).toBe(false);
        act(() => vp(popout).props.onClick());
        expect(vp(popout).props['aria-pressed']).toBe(true);
    });

    it('三關價：預設隱藏，開關跟面板設定，日 K 以上停用', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const pv = (r: ReactTestRenderer) =>
            r.root.findAll((n) => n.type === 'button' && n.props['aria-label'] === '三關價')[0]!;
        let shown: boolean | undefined;
        const onShowPivotChange = (v: boolean) => (shown = v);
        const r = mount({ contract: fut, onShowPivotChange });
        await flush();
        expect(pv(r).props['aria-pressed']).toBe(false);
        expect(pv(r).props.disabled).toBe(false);
        act(() => pv(r).props.onClick());
        expect(shown).toBe(true);
        act(() => r.update(createElement(CandleChart, { contract: fut, showPivot: true, onShowPivotChange } as any)));
        expect(pv(r).props['aria-pressed']).toBe(true);
        act(() => r.update(createElement(CandleChart, { contract: fut, showPivot: true, onShowPivotChange, interval: '1D', onIntervalChange: () => {} } as any)));
        await flush();
        expect(pv(r).props.disabled).toBe(true);
        expect(pv(r).props['aria-pressed']).toBe(false);
    });

    it('十字線自由移動：工具列開關寫入共用偏好，另一張圖跟著變', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const btn = (r: ReactTestRenderer) =>
            r.root.findAll((n) => n.type === 'button' && n.props['aria-label'] === '十字線自由移動')[0]!;
        const a = mount({ contract: fut });
        const b = mount({ contract: stk });
        await flush();
        expect(btn(a).props['aria-pressed']).toBe(false);
        expect(btn(a).props.title).toContain('吸附 K 棒收盤價');
        act(() => btn(a).props.onClick());
        expect(getChartCrosshairFree()).toBe(true);
        expect(btn(a).props['aria-pressed']).toBe(true);
        expect(btn(b).props['aria-pressed']).toBe(true);
        act(() => btn(b).props.onClick());
        expect(getChartCrosshairFree()).toBe(false);
        expect(btn(a).props['aria-pressed']).toBe(false);
    });

    it('對數座標：工具列開關跟面板設定、套到主圖右側價格軸；彈出視窗在元件內切換；組合商品不給', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const btn = (r: ReactTestRenderer) =>
            r.root.findAll((n) => n.type === 'button' && n.props['aria-label'] === '對數座標')[0];
        const lastMode = (pane = 0) => priceScaleOptions.filter((o) => o.id === 'right' && o.pane === pane && 'mode' in o.options).at(-1)?.options;
        priceScaleOptions.length = 0;
        let log: boolean | undefined;
        const onLogScaleChange = (v: boolean) => (log = v);
        const r = mount({ contract: fut, logScale: false, onLogScaleChange });
        await flush();
        expect(btn(r)!.props['aria-pressed']).toBe(false);
        // 剛掛上仍是線性：不碰自動縮放，免得蓋掉還原中的手動縮放
        expect(lastMode()).toEqual({ mode: 0 });
        act(() => btn(r)!.props.onClick());
        expect(log).toBe(true);
        // 受控：父層沒更新前仍是線性
        expect(lastMode()?.mode).toBe(0);
        act(() => r.update(createElement(CandleChart, { contract: fut, logScale: true, onLogScaleChange } as any)));
        expect(btn(r)!.props['aria-pressed']).toBe(true);
        // 手動縮放過價格軸後切換也要重新自動縮放，不然沿用舊範圍
        expect(lastMode()).toEqual({ mode: 1, autoScale: true });
        act(() => btn(r)!.props.onClick());
        expect(log).toBe(false);
        act(() => r.update(createElement(CandleChart, { contract: fut, logScale: false, onLogScaleChange } as any)));
        expect(lastMode()).toEqual({ mode: 0, autoScale: true });

        const popout = mount({ contract: fut });
        await flush();
        expect(btn(popout)!.props['aria-pressed']).toBe(false);
        act(() => btn(popout)!.props.onClick());
        expect(btn(popout)!.props['aria-pressed']).toBe(true);
        expect(lastMode()?.mode).toBe(1);

        // 一開始就是對數：副圖重建後設回線性，主圖維持對數
        priceScaleOptions.length = 0;
        mount({ contract: fut, logScale: true, onLogScaleChange });
        await flush();
        expect(lastMode()?.mode).toBe(1);
        // 副圖一律自動縮放：主圖手動縮放不得讓新建的副圖凍結範圍、量柱被資訊列蓋住
        expect(lastMode(1)).toEqual({ mode: 0, autoScale: true });

        const combo = mount({ contract: { ...fut, code: 'TXFL6/TXFA7', combo: { legs: [] } }, logScale: true, onLogScaleChange });
        await flush();
        expect(btn(combo)).toBeUndefined();
        expect(lastMode()?.mode).toBe(0);
    });

    it('K 棒比例鎖定：預設關閉，換商品保留，按「自動」或重設視圖解除', async () => {
        setNow('2026-10-08T09:16:00');
        fetchMock.mockResolvedValue(DATA);
        const r = mount({ contract: fut });
        await flush();
        const btn = (label: string) =>
            r.root.findAll((n) => n.type === 'button' && n.props['aria-label'] === label)[0]!;
        const lock = () => btn('K 棒比例鎖定');
        const auto = () => r.root.findAll((n) => n.type === 'button' && n.children.join('') === '自動')[0]!;
        expect(lock().props['aria-pressed']).toBe(false);
        act(() => lock().props.onClick());
        expect(lock().props['aria-pressed']).toBe(true);
        act(() => r.update(createElement(CandleChart, { contract: stk } as any)));
        await flush();
        expect(lock().props['aria-pressed']).toBe(true);
        act(() => auto().props.onClick());
        expect(lock().props['aria-pressed']).toBe(false);
        act(() => lock().props.onClick());
        act(() => btn('重設視圖').props.onClick());
        expect(lock().props['aria-pressed']).toBe(false);
        act(() => lock().props.onClick());
        act(() => lock().props.onClick());
        expect(lock().props['aria-pressed']).toBe(false);
    });
});
