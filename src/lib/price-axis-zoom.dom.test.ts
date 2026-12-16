// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachPanAutoScale, type PanAutoScaleChart } from './price-axis-zoom';

describe('attachPanAutoScale', () => {
    let host: HTMLDivElement;
    let auto: boolean;
    let scroll: boolean;
    let mainPlot: boolean;
    let calls: boolean[];
    let detach: () => void;
    // 模擬圖表自己掛在 document 上的監聽：記錄它看到 mousemove 當下的自動狀態
    let autoSeenByChart: boolean[];
    const chartMove = () => autoSeenByChart.push(auto);

    const fire = (target: EventTarget, type: string, x: number, y: number, init: MouseEventInit = {}) =>
        target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0, buttons: 1, ...init }));
    const down = (x: number, y: number, init?: MouseEventInit) => fire(host, 'mousedown', x, y, init);
    const move = (x: number, y: number, init?: MouseEventInit) => fire(document, 'mousemove', x, y, init);
    const up = (x: number, y: number, init?: MouseEventInit) => fire(document, 'mouseup', x, y, { buttons: 0, ...init });

    beforeEach(() => {
        vi.useFakeTimers();
        host = document.createElement('div');
        document.body.appendChild(host);
        auto = true;
        scroll = true;
        mainPlot = true;
        calls = [];
        autoSeenByChart = [];
        const chart: PanAutoScaleChart = {
            isAutoScale: () => auto,
            setAutoScale: (on) => { auto = on; calls.push(on); },
            scrollEnabled: () => scroll,
            isMainPlot: () => mainPlot,
            changed: () => {},
        };
        detach = attachPanAutoScale(host, window, chart);
        document.addEventListener('mousemove', chartMove);
    });

    afterEach(() => {
        detach();
        document.removeEventListener('mousemove', chartMove);
        host.remove();
        vi.useRealTimers();
    });

    it('第一下移動在圖表處理之前就關掉自動；上下拖過後保留手動', () => {
        down(100, 100);
        move(100, 101);
        expect(autoSeenByChart).toEqual([false]);
        move(100, 140);
        up(100, 140);
        vi.runAllTimers();
        expect(calls).toEqual([false]);
        expect(auto).toBe(false);
    });

    it('純左右拖：放開後延到下一輪才還原自動', () => {
        down(100, 100);
        move(110, 100);
        move(200, 101);
        up(200, 101);
        expect(auto).toBe(false); // 圖表的 mouseup 收尾要先在手動狀態下跑完
        vi.runAllTimers();
        expect(auto).toBe(true);
    });

    it('點擊時抖動 4px 不會留下手動價格軸', () => {
        down(100, 100);
        move(100, 104);
        up(100, 104);
        vi.runAllTimers();
        expect(auto).toBe(true);
    });

    it('其他按鍵的放開不結束左鍵拖曳', () => {
        down(100, 100);
        move(150, 100);
        up(150, 100, { button: 2, buttons: 1 });
        vi.runAllTimers();
        expect(auto).toBe(false);
        move(150, 160);
        up(150, 160);
        vi.runAllTimers();
        expect(auto).toBe(false);
    });

    it('放開事件遺失（移動時左鍵已放開）：純左右拖照樣還原', () => {
        down(100, 100);
        move(200, 100);
        move(250, 100, { buttons: 0 });
        vi.runAllTimers();
        expect(auto).toBe(true);
    });

    it('已是手動、不在主圖、或拖曳被別的互動接手時不動自動縮放', () => {
        auto = false;
        down(100, 100);
        move(100, 150);
        up(100, 150);
        auto = true;
        mainPlot = false;
        down(100, 100);
        move(100, 150);
        up(100, 150);
        mainPlot = true;
        scroll = false;
        down(100, 100);
        move(100, 150);
        up(100, 150);
        vi.runAllTimers();
        expect(calls).toEqual([]);
    });

    it('解除後不再反應', () => {
        detach();
        down(100, 100);
        move(100, 150);
        expect(calls).toEqual([]);
        detach = () => {};
    });
});
