import { describe, expect, it } from 'vitest';
import {
    dragScrollEnabled, isMainPlotPoint, isPriceZoomWheel, PanAutoScaleTracker, wheelDeltaPx, wheelScaleEnabled, wheelZoomFactor, zoomPriceRange,
} from './price-axis-zoom';

describe('wheelDeltaPx', () => {
    it('把行／頁換成像素，並限制單次幅度', () => {
        expect(wheelDeltaPx(30, 0)).toBe(30);
        expect(wheelDeltaPx(3, 1)).toBe(48);
        expect(wheelDeltaPx(1, 2)).toBe(200);
        expect(wheelDeltaPx(-5000, 0)).toBe(-200);
    });
});

describe('wheelZoomFactor', () => {
    it('向下滾拉遠（> 1）、向上滾拉近（< 1），上下對稱', () => {
        expect(wheelZoomFactor(100)).toBeCloseTo(1.15);
        expect(wheelZoomFactor(-100) * wheelZoomFactor(100)).toBeCloseTo(1);
        expect(wheelZoomFactor(0)).toBe(1);
    });
});

describe('zoomPriceRange', () => {
    it('以游標價位為中心伸縮：游標價位不動', () => {
        const next = zoomPriceRange({ from: 100, to: 200 }, 125, 0.5)!;
        expect(next.from).toBeCloseTo(112.5);
        expect(next.to).toBeCloseTo(162.5);
    });

    it('游標在區間外時以中點為中心', () => {
        expect(zoomPriceRange({ from: 100, to: 200 }, 500, 2)).toEqual({ from: 50, to: 250 });
        expect(zoomPriceRange({ from: 100, to: 200 }, null, 2)).toEqual({ from: 50, to: 250 });
    });

    it('不會縮到小於最小寬度', () => {
        const next = zoomPriceRange({ from: 100, to: 110 }, 105, 0.01, 4)!;
        expect(next.to - next.from).toBeCloseTo(4);
        expect(next.from).toBeCloseTo(103);
    });

    it('區間已比最小寬度窄時，拉近不會反向撐開', () => {
        expect(zoomPriceRange({ from: 100, to: 103 }, 101, 0.8, 4)).toBeNull();
        // 拉遠照常
        expect(zoomPriceRange({ from: 100, to: 103 }, 101, 2, 4)).not.toBeNull();
    });

    it('區間無效或倍率無變化時不動作', () => {
        expect(zoomPriceRange({ from: 100, to: 100 }, 100, 0.5)).toBeNull();
        expect(zoomPriceRange({ from: 100, to: 200 }, 150, 1)).toBeNull();
        expect(zoomPriceRange({ from: 100, to: 200 }, 150, Number.NaN)).toBeNull();
    });
});

describe('isPriceZoomWheel', () => {
    // 主圖窗格 800×300，右側價格軸寬 60
    const pane = { left: 0, top: 0, right: 800, bottom: 300 };
    const base = { clientX: 770, clientY: 150, deltaY: 40, altKey: false, ctrlKey: false, metaKey: false };

    it('主圖價格軸上的滾輪：攔', () => {
        expect(isPriceZoomWheel(base, pane, 60)).toBe(true);
    });

    it('主圖繪圖區：只有 Alt＋滾輪才攔', () => {
        expect(isPriceZoomWheel({ ...base, clientX: 300 }, pane, 60)).toBe(false);
        expect(isPriceZoomWheel({ ...base, clientX: 300, altKey: true }, pane, 60)).toBe(true);
    });

    it('觸控板捏合（ctrl／meta＋滾輪）與純水平滾動：不攔，留給時間軸', () => {
        expect(isPriceZoomWheel({ ...base, ctrlKey: true }, pane, 60)).toBe(false);
        expect(isPriceZoomWheel({ ...base, metaKey: true, altKey: true }, pane, 60)).toBe(false);
        expect(isPriceZoomWheel({ ...base, deltaY: 0 }, pane, 60)).toBe(false);
    });

    it('主圖窗格外（副圖價格軸、時間軸）：不攔', () => {
        expect(isPriceZoomWheel({ ...base, clientY: 360 }, pane, 60)).toBe(false);
        expect(isPriceZoomWheel({ ...base, clientY: 360, altKey: true }, pane, 60)).toBe(false);
    });
});

describe('wheelScaleEnabled', () => {
    it('拖曳中關掉 handleScale 時不縮放（boolean 與正規化後的物件都認）', () => {
        expect(wheelScaleEnabled(false)).toBe(false);
        expect(wheelScaleEnabled({ mouseWheel: false })).toBe(false);
        expect(wheelScaleEnabled(true)).toBe(true);
        expect(wheelScaleEnabled({ mouseWheel: true })).toBe(true);
        expect(wheelScaleEnabled(undefined)).toBe(true);
    });
});

describe('PanAutoScaleTracker', () => {
    it('第一下移動就要求關掉自動，之後不再重複', () => {
        const t = new PanAutoScaleTracker();
        t.begin(100, 100);
        expect(t.move(100, 100)).toBe(false); // 沒動不算
        expect(t.move(101, 100)).toBe(true);
        expect(t.move(150, 100)).toBe(false);
    });

    it('純左右拖放開後還原自動', () => {
        const t = new PanAutoScaleTracker();
        t.begin(100, 100);
        t.move(120, 101);
        t.move(200, 97);
        expect(t.end()).toBe(true);
        expect(t.active).toBe(false);
    });

    it('上下拖過門檻就保留手動價格軸，拉回原高度也一樣', () => {
        const t = new PanAutoScaleTracker();
        t.begin(100, 100);
        t.move(100, 90);
        t.move(100, 100);
        expect(t.end()).toBe(false);
    });

    it('沒移動就放開（單純點擊）不動自動縮放', () => {
        const t = new PanAutoScaleTracker();
        t.begin(100, 100);
        expect(t.end()).toBe(false);
    });

    it('沒 begin 時忽略移動與放開；end 之後也不再追蹤', () => {
        const t = new PanAutoScaleTracker();
        expect(t.move(1, 1)).toBe(false);
        expect(t.end()).toBe(false);
        t.begin(0, 0);
        t.move(5, 0);
        expect(t.end()).toBe(true);
        expect(t.move(5, 20)).toBe(false);
        expect(t.end()).toBe(false);
    });

    it('點擊時垂直抖動（圖表還沒判定為拖曳）結束後要還原自動', () => {
        const t = new PanAutoScaleTracker();
        t.begin(100, 200);
        expect(t.move(100, 204)).toBe(true); // 曼哈頓 4 < 5：圖表當成點擊
        expect(t.end()).toBe(true);
    });

    it('垂直 5px 已是拖曳（圖表會捲動）就保留手動價格軸', () => {
        const t = new PanAutoScaleTracker();
        t.begin(100, 200);
        t.move(100, 205);
        expect(t.end()).toBe(false);
    });
});

describe('dragScrollEnabled', () => {
    it('接受 boolean 與物件兩種形狀', () => {
        expect(dragScrollEnabled(true)).toBe(true);
        expect(dragScrollEnabled(false)).toBe(false);
        expect(dragScrollEnabled({ pressedMouseMove: false })).toBe(false);
        expect(dragScrollEnabled({ pressedMouseMove: true })).toBe(true);
        expect(dragScrollEnabled(undefined)).toBe(true);
    });
});

describe('isMainPlotPoint', () => {
    const pane = { left: 0, top: 0, right: 500, bottom: 300 };
    it('繪圖區內為 true，價格軸與窗格外為 false', () => {
        expect(isMainPlotPoint({ clientX: 100, clientY: 100 }, pane, 60)).toBe(true);
        expect(isMainPlotPoint({ clientX: 460, clientY: 100 }, pane, 60)).toBe(false);
        expect(isMainPlotPoint({ clientX: 100, clientY: 320 }, pane, 60)).toBe(false);
    });
});
