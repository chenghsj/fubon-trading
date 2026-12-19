import { describe, expect, it } from 'vitest';
import {
    dragScrollEnabled, isMainPlotPoint, isPriceZoomWheel, logZoomBase, PanAutoScaleTracker, setLogPriceRange,
    wheelDeltaPx, wheelScaleEnabled, wheelZoomFactor, zoomLogPriceRange, zoomPriceRange,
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

describe('zoomLogPriceRange', () => {
    it('在對數空間以游標價位為中心伸縮：上下比例一致、游標價位不動', () => {
        const next = zoomLogPriceRange({ from: 100, to: 400 }, 200, 0.5)!;
        expect(next.from).toBeCloseTo(141.42, 2);
        expect(next.to).toBeCloseTo(282.84, 2);
        // 200 仍在區間的幾何中點
        expect(Math.sqrt(next.from * next.to)).toBeCloseTo(200, 6);
    });

    it('拉遠後再拉近同倍率回到原區間', () => {
        const out = zoomLogPriceRange({ from: 20000, to: 20300 }, 20100, 2)!;
        const back = zoomLogPriceRange(out, 20100, 0.5)!;
        expect(back.from).toBeCloseTo(20000, 6);
        expect(back.to).toBeCloseTo(20300, 6);
    });

    it('非正價格、或拉近後比最小寬度還窄：不動', () => {
        expect(zoomLogPriceRange({ from: 0, to: 10 }, 5, 0.5)).toBeNull();
        expect(zoomLogPriceRange({ from: -5, to: 10 }, 5, 0.5)).toBeNull();
        expect(zoomLogPriceRange({ from: 100, to: 101 }, 100.5, 0.5, 4)).toBeNull();
        expect(zoomLogPriceRange({ from: 100, to: 101 }, 100.5, 2, 4)).not.toBeNull();
    });
});

describe('setLogPriceRange', () => {
    /** 模擬 lightweight-charts 對數模式：set 收內部對數座標，get 回價格（四捨五入到 minMove）。 */
    const fakeScale = (offset: number, minMove = 0.01) => {
        const coord = Math.pow(10, -offset);
        let logical: { from: number; to: number } | null = null;
        const price = (l: number) => Math.round((Math.pow(10, l - offset) - coord) / minMove) * minMove;
        return {
            setVisibleRange: (r: { from: number; to: number }) => { logical = r; },
            getVisibleRange: () => logical && { from: price(logical.from), to: price(logical.to) },
        };
    };

    it.each([4, 7, 12])('內部位移 %i：設進去的價格區間讀回來一致', (offset) => {
        const scale = fakeScale(offset);
        expect(setLogPriceRange(scale, { from: 20500, to: 20700 })).toBe(true);
        expect(scale.getVisibleRange()).toEqual({ from: 20500, to: 20700 });
        expect(setLogPriceRange(scale, { from: 10.2, to: 10.4 })).toBe(true);
        const r = scale.getVisibleRange()!;
        expect(r.from).toBeCloseTo(10.2, 6);
        expect(r.to).toBeCloseTo(10.4, 6);
    });

    it('非正價格不設；讀不回探測值回 false', () => {
        const scale = fakeScale(4);
        expect(setLogPriceRange(scale, { from: 0, to: 10 })).toBe(false);
        expect(scale.getVisibleRange()).toBeNull();
        expect(setLogPriceRange({ setVisibleRange: () => {}, getVisibleRange: () => null }, { from: 1, to: 2 })).toBe(false);
    });
});

describe('logZoomBase', () => {
    it('讀回值與上次設完時一樣：沿用精確區間，小幅滾動才累積得起來', () => {
        const memo = { exact: { from: 19849.58, to: 20150.42 }, read: { from: 19850, to: 20150 } };
        expect(logZoomBase({ from: 19850, to: 20150 }, memo, 0.5)).toBe(memo.exact);
        // 連續小幅拉遠：每次都從精確值出發，區間持續變寬（不被四捨五入吃掉）
        let exact = { from: 19850, to: 20150 };
        const round = (r: { from: number; to: number }) => ({ from: Math.round(r.from), to: Math.round(r.to) });
        for (let i = 0; i < 20; i++) {
            const base = logZoomBase(round(exact), { exact, read: round(exact) }, 0.5);
            exact = zoomLogPriceRange(base, 20000, 1.0028)!;
        }
        expect(exact.to - exact.from).toBeGreaterThan(315);
    });

    it('價格軸被別的操作動過：改用讀回值；下緣被捨成 0 時墊到 floor', () => {
        const memo = { exact: { from: 100.2, to: 200.4 }, read: { from: 100, to: 200 } };
        expect(logZoomBase({ from: 110, to: 210 }, memo, 0.5)).toEqual({ from: 110, to: 210 });
        expect(logZoomBase({ from: 0, to: 3 }, null, 0.05)).toEqual({ from: 0.05, to: 3 });
        expect(zoomLogPriceRange(logZoomBase({ from: 0, to: 3 }, null, 0.05), 1, 0.8)).not.toBeNull();
    });
});
