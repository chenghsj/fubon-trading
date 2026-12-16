import { describe, expect, it } from 'vitest';
import { wheelDeltaPx, wheelZoomFactor, zoomPriceRange } from './price-axis-zoom';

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

    it('區間無效或倍率無變化時不動作', () => {
        expect(zoomPriceRange({ from: 100, to: 100 }, 100, 0.5)).toBeNull();
        expect(zoomPriceRange({ from: 100, to: 200 }, 150, 1)).toBeNull();
        expect(zoomPriceRange({ from: 100, to: 200 }, 150, Number.NaN)).toBeNull();
    });
});
