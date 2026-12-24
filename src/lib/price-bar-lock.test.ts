import { beforeEach, describe, expect, it } from 'vitest';
import { PriceBarLock, type PriceBarLockChart } from './price-bar-lock';

/** 假圖表：高度 height 像素顯示 span 的價格量，K 棒寬 spacing 像素。 */
class FakeChart implements PriceBarLockChart {
    spacing = 6;
    height = 400;
    span = 200;
    hasData = true;
    auto = true;
    /** 每次伸縮的誤差倍率（模擬對數座標第一次以四捨五入的區間為基準） */
    errors: number[] = [];
    calls: { factor: number; anchorY: number | null }[] = [];

    barSpacing() { return this.spacing; }
    unitsPerPixel() { return this.hasData && this.height > 0 ? this.span / this.height : null; }
    scalePrice(factor: number, anchorY: number | null) {
        this.calls.push({ factor, anchorY });
        this.span *= factor * (this.errors.shift() ?? 1);
    }
    freeze() { this.auto = false; }
    /** 一根高 10 點的 K 棒：像素高 ÷ 像素寬 */
    get shape() { return (10 / (this.span / this.height)) / this.spacing; }
}

describe('PriceBarLock', () => {
    let chart: FakeChart;
    let lock: PriceBarLock;
    beforeEach(() => {
        chart = new FakeChart();
        lock = new PriceBarLock(chart);
    });

    it('左右縮放後價格軸等比例跟著縮放，K 棒形狀不變', () => {
        lock.enable();
        expect(chart.auto).toBe(false);
        const shape = chart.shape;
        chart.spacing = 12; // K 棒變寬兩倍 → 同高度只顯示一半的價格
        lock.enforce(120);
        expect(chart.span).toBeCloseTo(100);
        expect(chart.shape).toBeCloseTo(shape);
        expect(chart.calls).toEqual([{ factor: 0.5, anchorY: 120 }]);
        chart.spacing = 3;
        lock.enforce();
        expect(chart.span).toBeCloseTo(400);
        expect(chart.shape).toBeCloseTo(shape);
    });

    it('反覆縮放後回到原本的寬度，價格區間也回到原值（不累積誤差）', () => {
        lock.enable();
        for (let i = 0; i < 500; i++) {
            chart.spacing = 6 * (1 + 0.5 * Math.sin(i));
            lock.enforce();
        }
        chart.spacing = 6;
        lock.enforce();
        expect(chart.span).toBeCloseTo(200, 6);
    });

    it('主圖高度改變時維持形狀', () => {
        lock.enable();
        const shape = chart.shape;
        chart.height = 200;
        lock.enforce();
        expect(chart.span).toBeCloseTo(100);
        expect(chart.shape).toBeCloseTo(shape);
    });

    it('比例沒變（平移、新 K 棒）時不動價格軸', () => {
        lock.enable();
        lock.enforce(50);
        expect(chart.calls).toEqual([]);
    });

    it('第一次伸縮有誤差時再補一次', () => {
        lock.enable();
        const shape = chart.shape;
        chart.errors = [1.04];
        chart.spacing = 9;
        lock.enforce();
        expect(chart.calls).toHaveLength(2);
        expect(chart.shape).toBeCloseTo(shape);
    });

    it('拖曳價格軸途中不拉回，放開後以新比例為準', () => {
        lock.enable();
        lock.hold();
        chart.span = 300;
        lock.enforce();
        expect(chart.span).toBe(300);
        lock.release();
        const shape = chart.shape;
        chart.spacing = 12;
        lock.enforce();
        expect(chart.span).toBeCloseTo(150);
        expect(chart.shape).toBeCloseTo(shape);
    });

    it('沒有資料時開啟：不關自動縮放，資料到了再量', () => {
        chart.hasData = false;
        lock.enable();
        expect(lock.enabled).toBe(true);
        expect(lock.pending).toBe(true);
        expect(chart.auto).toBe(true);
        lock.enforce();
        expect(chart.calls).toEqual([]);
        chart.hasData = true;
        lock.capture();
        expect(lock.pending).toBe(false);
        expect(chart.auto).toBe(false);
    });

    it('換商品重新對齊：保留開關，改用新畫面的比例', () => {
        lock.enable();
        lock.refit();
        expect(lock.enabled).toBe(true);
        chart.span = 5; // 另一檔的價格區間
        lock.enforce();
        expect(chart.span).toBe(5);
        lock.capture();
        chart.spacing = 12;
        lock.enforce();
        expect(chart.span).toBeCloseTo(2.5);
    });

    it('主圖暫時沒有高度（分頁隱藏）時不動，恢復後比例還在', () => {
        lock.enable();
        chart.height = 0;
        chart.spacing = 12;
        lock.enforce();
        expect(chart.calls).toEqual([]);
        chart.height = 400;
        lock.enforce();
        expect(chart.span).toBeCloseTo(100);
    });

    it('解除後縮放不再影響價格軸，capture 也不會動圖表', () => {
        lock.enable();
        lock.disable();
        chart.auto = true;
        chart.spacing = 12;
        lock.enforce();
        lock.capture();
        expect(chart.calls).toEqual([]);
        expect(chart.auto).toBe(true);
    });
});
