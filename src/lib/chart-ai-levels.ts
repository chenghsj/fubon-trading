export type LevelKind = 'support' | 'resistance' | 'key' | 'invalidation';
export interface ChartLevel {
    kind: LevelKind;
    price: number;
    upper?: number;
    label: string;
    side?: 'long' | 'short';
}

export type SetChartLevels = (levels: readonly ChartLevel[] | null) => boolean;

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
