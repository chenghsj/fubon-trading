import { describe, expect, it } from 'vitest';
import { isPriceZoomWheel, wheelDeltaPx, wheelScaleEnabled, wheelZoomFactor, zoomPriceRange } from './price-axis-zoom';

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
