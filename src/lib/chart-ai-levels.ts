export type LevelKind = 'support' | 'resistance' | 'key' | 'invalidation';
export interface ChartLevel {
    kind: LevelKind;
    price: number;
    upper?: number;
    label: string;
    side?: 'long' | 'short';
}

/** Draw (or clear with null) AI levels. With `tf`, only that timeframe's levels
 * are replaced, so levels from several timeframes can stack on one symbol. */
export type SetChartLevels = (levels: readonly ChartLevel[] | null, tf?: string) => boolean;

/** AI 價位的週期標記：盤別也算進去，日盤與全盤的同週期價位才不會互相蓋掉。 */
export function aiTfTag(interval: string, dayOnly: boolean): string {
    return dayOnly ? `${interval}d` : interval;
}

/** 週期標記轉成畫線名稱用的文字（5md → 5m 日盤）。 */
export function aiTfLabel(tag: string): string {
    return tag.replace(/^(\d+[mhDWM])d$/, '$1 日盤');
}

export const levelNames = {
    support: '支撐區', resistance: '壓力區', key: '關鍵價位', invalidation: '失效條件',
};

export function levelTitle(level: ChartLevel) {
    return level.kind === 'invalidation'
        ? (level.side === 'long' ? '多方失效' : '空方失效')
        : levelNames[level.kind];
}

export function validLevel(level: ChartLevel) {
    const validPrice = (p: unknown): p is number =>
        typeof p === 'number' && Number.isFinite(p) && p > 0 && p <= 1_000_000_000;
    if (!level || !validPrice(level.price) || typeof level.label !== 'string' || !level.label.trim()) return false;
    switch (level.kind) {
        case 'support':
        case 'resistance': return validPrice(level.upper) && level.upper > level.price;
        case 'key': return level.upper == null;
        case 'invalidation': return level.upper == null && (level.side === 'long' || level.side === 'short');
        default: return false;
    }
}

const priceFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 8 });

export function levelPrice({ price, upper }: Pick<ChartLevel, 'price' | 'upper'>) {
    if (upper == null) return priceFormat.format(price);
    return `${priceFormat.format(Math.min(price, upper))}–${priceFormat.format(Math.max(price, upper))}`;
}
