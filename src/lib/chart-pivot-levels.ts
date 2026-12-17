// src/lib/chart-pivot-levels.ts — K 線圖三關價（上關／中關／下關）
//
// 以「前一個交易日」的最高 H、最低 L 計算當日三個參考價：
//   上關 = L + (H − L) × 1.382
//   中關 = (H + L) / 2
//   下關 = H − (H − L) × 1.382
//
// 資料直接取圖上已載入的 K 棒，依交易日分組，每一天畫一段水平線（最新一天
// 延伸到主圖右緣）。期貨／選擇權只用日盤 K 棒算高低點；夜盤依期交所慣例
// 歸入下一個交易日（同一天的三關價從前一晚夜盤開始適用）。
//
// 時間是台灣牆上時間當 UTC 秒；K 棒標籤是區間收盤那一刻（close-label-right），
// 所以 N 分 K 日盤最後一根可能標在收盤之後（60 分 K 的 14:00 含 13:01–13:45），
// 判斷日盤時多留一個週期的寬限。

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
    UTCTimestamp,
} from 'lightweight-charts';

export const PIVOT_RATIO = 1.382;

export interface PivotLevels {
    upper: number;
    mid: number;
    lower: number;
}

export function pivotLevels(high: number, low: number): PivotLevels {
    const range = high - low;
    return { upper: low + range * PIVOT_RATIO, mid: (high + low) / 2, lower: high - range * PIVOT_RATIO };
}

export interface PivotBar {
    time: number;
    high: number;
    low: number;
}

export interface PivotSessionOptions {
    /** 期貨／選擇權有夜盤；其他商品整天都算日盤 */
    hasNight: boolean;
    /** 日盤收盤（距午夜秒數）：一般期選 13:45，匯率／商品類 16:15 */
    dayEnd: number;
    /** K 棒週期（分鐘） */
    minutes: number;
}

export interface PivotSegment {
    /** 這一天第一根與最後一根 K 棒的時間 */
    from: number;
    to: number;
    /** 前一交易日日盤高低點 */
    prevHigh: number;
    prevLow: number;
    levels: PivotLevels;
}

const DAY = 86400;
const H = 3600;
const DAY_OPEN = 8.75 * H; // 08:45（股票 09:00 起，同一判斷即可）
const CLOSE_GRACE = 240;

/** 這根 K 棒是否屬於日盤 */
export function isDayBar(time: number, opts: PivotSessionOptions): boolean {
    if (!opts.hasNight) return true;
    const tod = time - Math.floor(time / DAY) * DAY;
    const grace = Math.max(CLOSE_GRACE, (opts.minutes - 1) * 60);
    return tod > DAY_OPEN && tod <= opts.dayEnd + grace;
}

/**
 * 依交易日分組並算出每一天的三關價。第一天沒有前一日資料不畫；
 * 前一日沒有日盤 K 棒（例如只載入夜盤）也略過。
 */
export function pivotSegments(bars: readonly PivotBar[], opts: PivotSessionOptions): PivotSegment[] {
    if (!bars.length) return [];
    // 每根 K 棒的交易日：日盤 = 當天日期；夜盤 = 之後第一個出現的日盤日期
    // （週五夜盤歸週一）。還沒等到日盤的尾段夜盤歸到「下一天」。
    const keys = new Array<number>(bars.length);
    let next = Number.POSITIVE_INFINITY;
    for (let i = bars.length - 1; i >= 0; i -= 1) {
        const b = bars[i]!;
        if (isDayBar(b.time, opts)) {
            next = Math.floor(b.time / DAY) * DAY;
            keys[i] = next;
        } else {
            keys[i] = next;
        }
    }
    interface Day { key: number; from: number; to: number; high: number; low: number; hasDay: boolean }
    const days: Day[] = [];
    for (let i = 0; i < bars.length; i += 1) {
        const b = bars[i]!;
        let day = days.at(-1);
        if (!day || day.key !== keys[i]) {
            day = { key: keys[i]!, from: b.time, to: b.time, high: -Infinity, low: Infinity, hasDay: false };
            days.push(day);
        }
        day.to = b.time;
        if (isDayBar(b.time, opts) && Number.isFinite(b.high) && Number.isFinite(b.low)) {
            day.hasDay = true;
            if (b.high > day.high) day.high = b.high;
            if (b.low < day.low) day.low = b.low;
        }
    }
    const out: PivotSegment[] = [];
    for (let i = 1; i < days.length; i += 1) {
        const prev = days[i - 1]!;
        if (!prev.hasDay) continue;
        const day = days[i]!;
        out.push({ from: day.from, to: day.to, prevHigh: prev.high, prevLow: prev.low, levels: pivotLevels(prev.high, prev.low) });
    }
    return out;
}

export interface PivotStyle {
    visible: boolean;
    color: string;
    labelBg: string;
    format: (price: number) => string;
}

interface DrawTarget {
    useMediaCoordinateSpace<T>(f: (scope: {
        context: CanvasRenderingContext2D;
        mediaSize: { width: number; height: number };
    }) => T): T;
}

const FONT = "600 10px 'JetBrains Mono', monospace";
const LINES: { key: keyof PivotLevels; word: string; dash: number[] }[] = [
    { key: 'upper', word: '上關', dash: [] },
    { key: 'mid', word: '中關', dash: [5, 4] },
    { key: 'lower', word: '下關', dash: [] },
];

class PivotRenderer implements IPrimitivePaneRenderer {
    constructor(private readonly _layer: PivotLayer) {}
    draw(target: DrawTarget): void {
        const layer = this._layer;
        const series = layer.series();
        const chart = layer.chart();
        if (!layer.style.visible || !series || !chart) return;
        const segments = layer.segments();
        if (!segments.length) return;
        const ts = chart.timeScale();
        // 每段左右各延伸半根 K 棒，相鄰兩天的線才會接得起來
        const half = ts.options().barSpacing / 2;
        const style = layer.style;
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
            ctx.save();
            ctx.strokeStyle = style.color;
            ctx.lineWidth = 1;
            segments.forEach((seg, index) => {
                const last = index === segments.length - 1;
                const x1 = ts.timeToCoordinate(seg.from as UTCTimestamp);
                const x2 = last ? mediaSize.width : ts.timeToCoordinate(seg.to as UTCTimestamp);
                if (x1 === null || x2 === null) return;
                const left = Math.max(0, x1 - half);
                const right = last ? x2 : Math.min(mediaSize.width, x2 + half);
                if (right <= 0 || left >= mediaSize.width) return;
                for (const line of LINES) {
                    const y = series.priceToCoordinate(seg.levels[line.key]);
                    if (y === null || y < 0 || y > mediaSize.height) continue;
                    ctx.globalAlpha = last ? 0.9 : 0.55;
                    ctx.setLineDash(line.dash);
                    ctx.beginPath();
                    ctx.moveTo(left, Math.round(y) + 0.5);
                    ctx.lineTo(right, Math.round(y) + 0.5);
                    ctx.stroke();
                }
            });
            // 最新一天在右緣標價：「上關 39,261」；超出畫面的貼在上下緣並加 ▲／▼，
            // 才不會以為某一關不存在
            const latest = segments.at(-1)!;
            ctx.setLineDash([]);
            ctx.globalAlpha = 1;
            ctx.font = FONT;
            ctx.textBaseline = 'middle';
            for (const line of LINES) {
                const raw = series.priceToCoordinate(latest.levels[line.key]);
                if (raw === null) continue;
                const above = raw < 8, below = raw > mediaSize.height - 8;
                const y = Math.min(mediaSize.height - 8, Math.max(8, raw));
                const text = `${above ? '▲ ' : below ? '▼ ' : ''}${line.word} ${style.format(latest.levels[line.key])}`;
                const w = ctx.measureText(text).width + 8;
                const x = mediaSize.width - w - 4;
                ctx.fillStyle = style.labelBg;
                ctx.globalAlpha = 0.85;
                ctx.fillRect(x, y - 8, w, 16);
                ctx.globalAlpha = 1;
                ctx.fillStyle = style.color;
                ctx.fillText(text, x + 4, y + 0.5);
            }
            ctx.restore();
        });
    }
}

class PivotPaneView implements IPrimitivePaneView {
    constructor(private readonly _layer: PivotLayer) {}
    zOrder(): PrimitivePaneViewZOrder {
        return 'bottom';
    }
    renderer(): IPrimitivePaneRenderer {
        return new PivotRenderer(this._layer);
    }
}

export class PivotLayer implements ISeriesPrimitive<Time> {
    style: PivotStyle;
    private _series: ISeriesApi<SeriesType> | null = null;
    private _chart: IChartApi | null = null;
    private _requestUpdate: (() => void) | null = null;
    private readonly _views: PivotPaneView[];
    private _cacheKey = '';
    private _cache: PivotSegment[] = [];
    private _cacheBars: readonly PivotBar[] | null = null;

    constructor(
        style: PivotStyle,
        private readonly _getBars: () => readonly PivotBar[],
        private readonly _getOptions: () => PivotSessionOptions | null,
    ) {
        this.style = style;
        this._views = [new PivotPaneView(this)];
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

    setStyle(patch: Partial<PivotStyle>): void {
        this.style = { ...this.style, ...patch };
        this._requestUpdate?.();
    }

    series(): ISeriesApi<SeriesType> | null {
        return this._series;
    }

    chart(): IChartApi | null {
        return this._chart;
    }

    /** 各交易日的三關價；週期不適用（日 K 以上）時回空陣列 */
    segments(): PivotSegment[] {
        const opts = this._getOptions();
        const bars = this._getBars();
        if (!opts || !bars.length) return [];
        // 三關價只看「已收完」的前一天：K 棒數、頭尾時間沒變就沿用
        const key = `${bars.length}|${bars[0]!.time}|${bars.at(-1)!.time}|${opts.minutes}|${opts.dayEnd}|${opts.hasNight}`;
        // 重新載入歷史會換成新陣列：形狀相同也要重算
        if (key !== this._cacheKey || bars !== this._cacheBars) {
            this._cacheKey = key;
            this._cacheBars = bars;
            this._cache = pivotSegments(bars, opts);
        }
        return this._cache;
    }
}
