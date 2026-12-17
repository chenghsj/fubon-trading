import { describe, expect, it } from 'vitest';
import { headerInsetPx, withHeaderInset } from './pane-header-inset';

const range = { priceRange: { minValue: 0, maxValue: 7000 } };

describe('headerInsetPx', () => {
    it('reserves the header height in pixels whatever the pane height', () => {
        expect(headerInsetPx(34, 55)).toBe(34);
        expect(headerInsetPx(34, 143)).toBe(34);
    });

    it('leaves some data area in a very short pane', () => {
        expect(headerInsetPx(34, 20)).toBeCloseTo(17.2);
    });

    it('is zero before the pane has a height', () => {
        expect(headerInsetPx(34, 0)).toBe(0);
    });
});

describe('withHeaderInset', () => {
    it('adds the inset above the base range', () => {
        const p = withHeaderInset(undefined, () => 34);
        expect(p(() => range)).toEqual({ ...range, margins: { above: 34, below: 0 } });
    });

    it('wraps a custom provider and keeps its larger margins', () => {
        const p = withHeaderInset(() => ({ ...range, margins: { above: 50, below: 4 } }), () => 34);
        expect(p(() => null)).toEqual({ ...range, margins: { above: 50, below: 4 } });
    });

    it('keeps series that opt out of autoscale out of it', () => {
        const p = withHeaderInset(() => null, () => 34);
        expect(p(() => range)).toBeNull();
    });

    it('reads the inset on every autoscale pass', () => {
        let inset = 34;
        const p = withHeaderInset(undefined, () => inset);
        expect(p(() => range)?.margins?.above).toBe(34);
        inset = 20;
        expect(p(() => range)?.margins?.above).toBe(20);
    });
});
