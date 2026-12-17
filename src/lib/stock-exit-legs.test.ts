import { describe, expect, it } from 'vitest';
import { stockExitLegs } from './stock-exit-legs';

describe('stockExitLegs', () => {
    const c = { limit_up: 1100, limit_down: 900 };
    it('whole lots at market, odd shares at the limit on the exit side', () => {
        expect(stockExitLegs(c, 'Sell', 2300)).toEqual({ lots: 2, odd: 300, oddLimit: 900 });
        expect(stockExitLegs(c, 'Buy', 300)).toEqual({ lots: 0, odd: 300, oddLimit: 1100 });
        expect(stockExitLegs({}, 'Sell', 3000)).toEqual({ lots: 3, odd: 0, oddLimit: null });
    });
    it('no price limit: the odd leg has no price; a bad share count is refused', () => {
        expect(stockExitLegs({ limit_down: 0 }, 'Sell', 1300)).toEqual({ lots: 1, odd: 300, oddLimit: null });
        expect(stockExitLegs(c, 'Sell', 1.5)).toEqual({ problem: '平倉股數必須是正整數' });
    });
});
