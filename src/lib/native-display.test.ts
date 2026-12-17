import { describe, expect, it } from 'vitest';
import { compactDateTime, compactSessionTime } from './native-display';

describe('compactSessionTime', () => {
    it('shows only the time when the date matches the row', () => {
        expect(compactSessionTime('2026-12-17 日盤 13:20:28.370', '2026-12-17')).toBe('13:20:28');
        expect(compactSessionTime('2026-12-12 夜盤 02:01:36.130', '2026-12-12')).toBe('02:01:36');
    });
    it('keeps month/day when the date differs or is unknown', () => {
        expect(compactSessionTime('2026-12-16 夜盤 20:05:11.000', '2026-12-17')).toBe('12/16 20:05:11');
        expect(compactSessionTime('2026-12-15 日盤 09:00:00')).toBe('12/15 09:00:00');
    });
    it('leaves other strings untouched', () => {
        expect(compactSessionTime('09:00:00', '2026-12-17')).toBe('09:00:00');
        expect(compactSessionTime('—')).toBe('—');
    });
});

describe('compactDateTime', () => {
    it('drops the review date and milliseconds', () => {
        expect(compactDateTime('2026-12-17', '09:24:40.210', '2026-12-17')).toBe('09:24:40');
    });
    it('keeps month/day for another calendar date', () => {
        expect(compactDateTime('2026-12-18', '01:02:03.400', '2026-12-17')).toBe('12/18 01:02:03');
    });
    it('handles missing parts', () => {
        expect(compactDateTime(undefined, '09:00:00', '2026-12-17')).toBe('09:00:00');
        expect(compactDateTime(undefined, undefined)).toBe('—');
    });
});
