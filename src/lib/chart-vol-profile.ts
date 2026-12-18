// src/lib/chart-vol-profile.ts — K 線圖主圖的分價量疊圖（可見範圍 Volume Profile）
//
// 統計「目前畫面看得到的 K 棒」：每根 K 棒的成交量依它的最高～最低範圍
// 平均攤到各價格列（與 TradingView 的可見範圍分價量相同做法），縮放、平移
// 時跟著重算 — 把 1 分 K 拖出三天，看到的就是三日累計。
//
// K 棒沒有逐筆內外盤，所以每列分成「上漲 K 棒量／下跌 K 棒量」兩段
// （收 ≥ 開算上漲），不是外盤／內盤。逐筆內外盤請看分價量面板。
//
// 與最高／最低標記一樣用 series primitive 畫：由圖表重繪迴圈驅動，不吃
// 滑鼠事件，畫在 K 棒底下，不影響點價與畫圖工具。

import type {
    IChartApi,
    IPrimitivePaneRenderer,
    IPrimitivePaneView,
    ISeriesApi,
    ISeriesPrimitive,
    PrimitivePaneViewZOrder,
    SeriesAttachedParameter,
    SeriesType,
    Time,
} from 'lightweight-charts';

export interface ProfileBar {
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
}

export interface ProfileRow {
    /** 本列價格下緣與上緣 */
    low: number;
    high: number;
    /** 收 ≥ 開的 K 棒攤到本列的量 */
    up: number;
    /** 收 < 開的 K 棒攤到本列的量 */
    down: number;
}

export interface VolumeProfile {
    /** 由低價到高價 */
    rows: ProfileRow[];
    /** 量最大（Point of Control）的列索引 */
    poc: number;
    /** 最大列的總量 */
    max: number;
    total: number;
}

/**
 * 把 K 棒成交量依價格區間分成 rowCount 列。每根 K 棒的量按它的
 * 最高～最低與各列重疊的比例分配；一字線（高 = 低）整根量落在所在列。
 * 沒有有效量時回 null。
 */
export function buildVolumeProfile(bars: Iterable<ProfileBar>, rowCount: number): VolumeProfile | null {
    const valid: ProfileBar[] = [];
    let lo = Infinity;
    let hi = -Infinity;
    for (const b of bars) {
        if (!(b.volume > 0) || !Number.isFinite(b.high) || !Number.isFinite(b.low) || b.high < b.low) continue;
        valid.push(b);
        if (b.low < lo) lo = b.low;
        if (b.high > hi) hi = b.high;
    }
    if (!valid.length) return null;
    const n = Math.max(1, Math.floor(rowCount));
    // 全部同價：一列就好
    const count = hi > lo ? n : 1;
    const step = hi > lo ? (hi - lo) / count : 1;
    const rows: ProfileRow[] = Array.from({ length: count }, (_, i) => ({
        low: lo + step * i,
        high: i === count - 1 && hi > lo ? hi : lo + step * (i + 1),
        up: 0,
        down: 0,
    }));
    const rowOf = (price: number) => Math.min(count - 1, Math.max(0, Math.floor((price - lo) / step)));
    for (const b of valid) {
        const key = b.close >= b.open ? 'up' : 'down';
        const span = b.high - b.low;
        if (span <= 0 || count === 1) {
            rows[rowOf(b.low)]![key] += b.volume;
            continue;
        }
        const first = rowOf(b.low);
        const last = rowOf(b.high);
        for (let i = first; i <= last; i += 1) {
            const row = rows[i]!;
            const overlap = Math.min(b.high, row.high) - Math.max(b.low, row.low);
            if (overlap > 0) row[key] += b.volume * (overlap / span);
        }
    }
    let poc = 0;
    let max = 0;
    let total = 0;
    rows.forEach((row, i) => {
        const t = row.up + row.down;
        total += t;
        if (t > max) {
            max = t;
            poc = i;
        }
    });
    if (!(max > 0)) return null;
    return { rows, poc, max, total };
}

export type VolProfileDensity = 'coarse' | 'normal' | 'fine';

export const VOL_PROFILE_ROWS: Record<VolProfileDensity, number> = {
    coarse: 12,
    normal: 24,
    fine: 48,
};

export const VOL_PROFILE_DENSITY_LABEL: Record<VolProfileDensity, string> = {
    coarse: '粗',
    normal: '中',
    fine: '細',
};

export function nextVolProfileDensity(d: VolProfileDensity): VolProfileDensity {
    return d === 'coarse' ? 'normal' : d === 'normal' ? 'fine' : 'coarse';
}

export interface VolProfileStyle {
    visible: boolean;
    rows: number;
    upColor: string;
    downColor: string;
    pocColor: string;
    /** 橫條不透明度（0–1）；K 棒畫在上面仍看得清楚 */
    opacity: number;
    /** 最長一列占主圖寬度的比例 */
    widthRatio: number;
}

interface DrawTarget {
    useMediaCoordinateSpace<T>(f: (scope: {
        context: CanvasRenderingContext2D;
        mediaSize: { width: number; height: number };
    }) => T): T;
}

/** 可見 logical 範圍內的 K 棒（含量）；volumeAt 依時間取該根的量 */
export function visibleProfileBars(
    barAt: (logical: number) => (Omit<ProfileBar, 'volume'> & { time: Time }) | null | undefined,
    volumeAt: (time: Time) => number | undefined,
    from: number,
    to: number,
): ProfileBar[] {
    if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
    const start = Math.max(0, Math.floor(Math.min(from, to)));
    const end = Math.ceil(Math.max(from, to));
    const out: ProfileBar[] = [];
    for (let i = start; i <= end; i += 1) {
        const b = barAt(i);
        if (!b) continue;
        const volume = volumeAt(b.time);
        if (volume === undefined) continue;
        out.push({ open: b.open, high: b.high, low: b.low, close: b.close, volume });
    }
    return out;
}

/** 固定範圍分價量的列數（與可見範圍分價量的「中」相同） */
export const RANGE_PROFILE_ROWS = 24;

/**
 * 時間落在 [from, to]（含兩端、順序不拘）的 K 棒索引範圍；bars 依時間遞增。
 * 沒有任何一根落在範圍內時回 null。
 */
export function barIndexRange(
    bars: readonly { time: number }[],
    from: number,
    to: number,
): { start: number; end: number } | null {
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
    // 第一根 time ≥ lo
    let a = 0;
    let b = bars.length;
    while (a < b) {
        const mid = (a + b) >> 1;
        if (bars[mid]!.time < lo) a = mid + 1;
        else b = mid;
    }
    const start = a;
    // 第一根 time > hi
    b = bars.length;
    while (a < b) {
        const mid = (a + b) >> 1;
        if (bars[mid]!.time <= hi) a = mid + 1;
        else b = mid;
    }
    const end = a - 1;
    return end >= start ? { start, end } : null;
}

/** K 棒依時間遞增：二分搜尋該時間的 K 棒量 */
export function volumeAtTime(bars: readonly { time: number; volume: number }[], time: number): number | undefined {
    let lo = 0;
    let hi = bars.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const t = bars[mid]!.time;
        if (t === time) return bars[mid]!.volume;
        if (t < time) lo = mid + 1;
        else hi = mid - 1;
    }
    return undefined;
}

class VolProfileRenderer implements IPrimitivePaneRenderer {
    constructor(private readonly _layer: VolProfileLayer) {}
    draw(target: DrawTarget): void {
        const profile = this._layer.profile();
        const series = this._layer.series();
        if (!profile || !series) return;
        const style = this._layer.style;
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
            const maxW = mediaSize.width * style.widthRatio;
            ctx.save();
            ctx.globalAlpha = style.opacity;
            for (let i = 0; i < profile.rows.length; i += 1) {
                const row = profile.rows[i]!;
                const yTop = series.priceToCoordinate(row.high);
                const yBottom = series.priceToCoordinate(row.low);
                if (yTop === null || yBottom === null) continue;
                const top = Math.min(yTop, yBottom);
                const bottom = Math.max(yTop, yBottom);
                if (bottom < 0 || top > mediaSize.height) continue;
                // 列與列之間留 1px 縫，列很密時至少畫 1px 高
                const h = Math.max(1, bottom - top - 1);
                const upW = (row.up / profile.max) * maxW;
                const downW = (row.down / profile.max) * maxW;
                ctx.fillStyle = style.upColor;
                ctx.fillRect(0, top, upW, h);
                ctx.fillStyle = style.downColor;
                ctx.fillRect(upW, top, downW, h);
            }
            ctx.globalAlpha = 1;
            // POC：量最大那列的中線橫跨整個主圖
            const pocRow = profile.rows[profile.poc]!;
            const pocY = series.priceToCoordinate((pocRow.low + pocRow.high) / 2);
            if (pocY !== null) {
                ctx.strokeStyle = style.pocColor;
                ctx.lineWidth = 1;
                ctx.setLineDash([4, 3]);
                ctx.beginPath();
                ctx.moveTo(0, Math.round(pocY) + 0.5);
                ctx.lineTo(mediaSize.width, Math.round(pocY) + 0.5);
                ctx.stroke();
            }
            ctx.restore();
        });
    }
}

class VolProfilePaneView implements IPrimitivePaneView {
    constructor(private readonly _layer: VolProfileLayer) {}
    zOrder(): PrimitivePaneViewZOrder {
        return 'bottom';
    }
    renderer(): IPrimitivePaneRenderer {
        return new VolProfileRenderer(this._layer);
    }
}

export class VolProfileLayer implements ISeriesPrimitive<Time> {
    style: VolProfileStyle;
    private _series: ISeriesApi<SeriesType> | null = null;
    private _chart: IChartApi | null = null;
    private _requestUpdate: (() => void) | null = null;
    private readonly _views: VolProfilePaneView[];
    private _cacheKey = '';
    private _cache: VolumeProfile | null = null;

    constructor(style: VolProfileStyle, private readonly _volumeAt: (time: Time) => number | undefined) {
        this.style = style;
        this._views = [new VolProfilePaneView(this)];
    }

    attached(param: SeriesAttachedParameter<Time>): void {
        this._series = param.series;
        this._chart = param.chart;
        this._requestUpdate = param.requestUpdate;
    }

    detached(): void {
        this._series = null;
        this._chart = null;
        this._requestUpdate = null;
    }

    paneViews(): readonly IPrimitivePaneView[] {
        return this._views;
    }

    setStyle(patch: Partial<VolProfileStyle>): void {
        this.style = { ...this.style, ...patch };
        this._requestUpdate?.();
    }

    /** 量變了但 K 棒開高低收沒變（同價成交）時，由外部要求重畫 */
    invalidate(): void {
        if (this.style.visible) this._requestUpdate?.();
    }

    series(): ISeriesApi<SeriesType> | null {
        return this._series;
    }

    /** 目前可見範圍的分價量；隱藏或沒資料回 null */
    profile(): VolumeProfile | null {
        const series = this._series;
        const chart = this._chart;
        if (!this.style.visible || !series || !chart) return null;
        const range = chart.timeScale().getVisibleLogicalRange();
        if (!range) return null;
        const at = (i: number) => {
            const d = series.dataByIndex(i) as (Partial<ProfileBar> & { time: Time }) | null;
            return d && typeof d.high === 'number' && typeof d.low === 'number' &&
                typeof d.open === 'number' && typeof d.close === 'number'
                ? (d as Omit<ProfileBar, 'volume'> & { time: Time })
                : null;
        };
        const bars = visibleProfileBars(at, this._volumeAt, range.from, range.to);
        // 重繪很頻繁（游標移動也會），輸入沒變就沿用上次結果
        const last = bars.at(-1);
        const key = `${range.from}|${range.to}|${this.style.rows}|${bars.length}|${last?.volume}|${last?.high}|${last?.low}|${last?.close}|${bars[0]?.volume}`;
        if (key !== this._cacheKey) {
            this._cacheKey = key;
            this._cache = buildVolumeProfile(bars, this.style.rows);
        }
        return this._cache;
    }
}
