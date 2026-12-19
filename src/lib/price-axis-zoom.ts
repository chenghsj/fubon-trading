// 價格軸垂直縮放：滑鼠在價格軸上滾輪、或圖表上 Alt（⌥）＋滾輪時，
// 以游標所在價位為中心伸縮可見價格區間。純函式，方便測試。

export interface PriceRange { from: number; to: number }

/** 每 100px 滾動距離的縮放倍率（向下滾 = 拉遠、區間變大）。 */
const STEP = 1.15;
const LINE_PX = 16;
const PAGE_PX = 400;
/** 單次事件的上限，避免滑鼠滾輪一格就跳太多。 */
const MAX_DELTA_PX = 200;

/** 把 WheelEvent 的位移換成像素；deltaMode 1 = 行、2 = 頁。 */
export function wheelDeltaPx(deltaY: number, deltaMode: number): number {
    const px = deltaMode === 1 ? deltaY * LINE_PX : deltaMode === 2 ? deltaY * PAGE_PX : deltaY;
    return Math.max(-MAX_DELTA_PX, Math.min(MAX_DELTA_PX, px));
}

/** 滾動像素 → 區間倍率：> 1 拉遠，< 1 拉近；觸控板的小位移也平滑。 */
export function wheelZoomFactor(deltaPx: number): number {
    return Math.pow(STEP, deltaPx / 100);
}

/**
 * 以 anchor 為中心把區間乘上 factor。anchor 不在區間內時改以中點為中心。
 * 區間寬度至少保留 minSpan（例如一個 tick），避免縮到退化。
 */
export function zoomPriceRange(range: PriceRange, anchor: number | null, factor: number, minSpan = 0): PriceRange | null {
    const lo = Math.min(range.from, range.to);
    const hi = Math.max(range.from, range.to);
    const span = hi - lo;
    if (!Number.isFinite(span) || span <= 0 || !Number.isFinite(factor) || factor <= 0) return null;
    const center = anchor !== null && Number.isFinite(anchor) && anchor >= lo && anchor <= hi ? anchor : (lo + hi) / 2;
    let f = factor;
    if (minSpan > 0 && span * f < minSpan) {
        // 已經比最小寬度還窄時，拉近不得反向撐開區間
        if (f < 1 && span <= minSpan) return null;
        f = minSpan / span;
    }
    if (f === 1) return null;
    return { from: center - (center - lo) * f, to: center + (hi - center) * f };
}

/**
 * 對數座標版的 zoomPriceRange：在 ln(價格) 上以 anchor 為中心伸縮，游標下的價位
 * 不動、上下依漲跌幅比例伸縮。價格必須為正；minSpan 仍以價格寬度計。
 */
export function zoomLogPriceRange(range: PriceRange, anchor: number | null, factor: number, minSpan = 0): PriceRange | null {
    const lo = Math.min(range.from, range.to);
    const hi = Math.max(range.from, range.to);
    if (!(lo > 0) || !Number.isFinite(hi)) return null;
    const next = zoomPriceRange({ from: Math.log(lo), to: Math.log(hi) },
        anchor !== null && anchor > 0 ? Math.log(anchor) : null, factor);
    if (!next) return null;
    const out = { from: Math.exp(next.from), to: Math.exp(next.to) };
    if (!Number.isFinite(out.from) || !Number.isFinite(out.to)) return null;
    // 拉近不得縮到比最小寬度還窄
    if (factor < 1 && minSpan > 0 && out.to - out.from < minSpan) return null;
    return out;
}

/** setLogPriceRange 需要的價格軸操作（lightweight-charts 的 IPriceScaleApi 子集）。 */
export interface LogPriceScale {
    getVisibleRange(): PriceRange | null;
    setVisibleRange(range: PriceRange): void;
}

/** 探測用的內部對數座標：夠大，讀回的價格不受最小跳動四捨五入影響。 */
const LOG_PROBE = 20;

/**
 * 對數座標下把價格軸設成指定的「價格」區間。
 *
 * lightweight-charts 5.2 的 setVisibleRange 在對數模式把數值直接當成內部對數座標
 * （logical = log10(價格 + c) + o，c = 10^-o），getVisibleRange 卻回價格。o 預設 4，
 * 自動縮放到的價格區間寬度 < 1 時會加大，而且沒有公開 API 可讀 — 所以先設一個已知的
 * 內部座標、讀回價格反推 o，再用它把要的價格換成內部座標設回去。兩步同步完成、
 * 中間不會重繪。反推失敗回 false（此時區間已被探測值蓋掉，呼叫端要自行還原）。
 */
export function setLogPriceRange(scale: LogPriceScale, range: PriceRange): boolean {
    if (!(range.from > 0) || !(range.to > 0)) return false;
    scale.setVisibleRange({ from: LOG_PROBE - 1, to: LOG_PROBE });
    const probed = scale.getVisibleRange()?.to;
    if (probed === undefined || !Number.isFinite(probed) || probed <= 0) return false;
    const offset = Math.round(LOG_PROBE - Math.log10(probed));
    const coord = Math.pow(10, -offset);
    const toLogical = (price: number) => Math.log10(price + coord) + offset;
    scale.setVisibleRange({ from: toLogical(range.from), to: toLogical(range.to) });
    return true;
}

/** 上一次在對數座標下設進去的精確區間，與當時讀回（已四捨五入）的區間。 */
export interface LogRangeMemo { exact: PriceRange; read: PriceRange }

/**
 * 對數座標下這一下滾輪要拿來伸縮的基準區間。
 *
 * 對數模式的 getVisibleRange 會把價格四捨五入到最小跳動：直接拿它當基準，小幅滾動
 * （觸控板）每次都被捨掉而累積不起來，下緣也可能被捨成 0 而無法取對數。所以讀回值
 * 與上次設完時讀到的一樣（沒有別的東西動過價格軸）就沿用上次的精確區間；否則用
 * 讀回值，並把非正的下緣墊到 floor（半個跳動）。
 */
export function logZoomBase(read: PriceRange, memo: LogRangeMemo | null, floor: number): PriceRange {
    if (memo && memo.read.from === read.from && memo.read.to === read.to) return memo.exact;
    const lo = Math.min(read.from, read.to);
    const hi = Math.max(read.from, read.to);
    return { from: lo > 0 ? lo : Math.min(floor, hi / 2), to: hi };
}

export interface WheelLike {
    clientX: number; clientY: number; deltaY: number;
    altKey: boolean; ctrlKey: boolean; metaKey: boolean;
}
export interface RectLike { left: number; top: number; right: number; bottom: number }

/**
 * 這一下滾輪是否該拿來垂直縮放主圖：游標在主圖窗格內，且在右側價格軸上
 * 或按著 Alt（⌥）。ctrl／meta＋滾輪（觸控板捏合）與純水平滾動不攔。
 */
export function isPriceZoomWheel(e: WheelLike, pane: RectLike, axisWidth: number): boolean {
    if (e.ctrlKey || e.metaKey || !e.deltaY) return false;
    if (e.clientY < pane.top || e.clientY > pane.bottom || e.clientX < pane.left || e.clientX > pane.right) return false;
    return e.altKey || e.clientX >= pane.right - axisWidth;
}

/**
 * 圖表目前是否允許滾輪縮放。拖曳委託線／畫圖物件時會關掉 handleScale，
 * 此時價格軸也不得被滾輪改動（否則拖曳中的像素對應價格會跳）。
 * lightweight-charts 會把 boolean 正規化成物件，兩種形狀都接受。
 */
export function wheelScaleEnabled(handleScale: boolean | { mouseWheel?: boolean } | undefined): boolean {
    if (typeof handleScale === 'boolean') return handleScale;
    return handleScale?.mouseWheel !== false;
}

/** 拖曳圖表時，垂直位移達到這個像素數才算「上下拖過」、保留手動價格軸。 */
export const PAN_VERTICAL_COMMIT_PX = 4;
/**
 * lightweight-charts 判定「按下後移動」為拖曳而非點擊的曼哈頓距離
 * （CancelClickManhattanDistance）。沒到這個距離圖表根本沒平移。
 */
export const PAN_DRAG_START_PX = 5;

/**
 * 拖曳平移主圖時的價格軸自動縮放（TradingView 手感）。
 *
 * lightweight-charts 在價格軸「自動」時完全忽略垂直拖曳，而且只在拖曳開始
 * 時決定要不要一起捲動價格軸 — 中途才關掉自動，這次拖曳仍然上下不動。
 * 所以第一下移動就先關掉自動（move 回 true）；結束時（end）若圖表沒真的
 * 進入拖曳（點擊抖動），或垂直位移沒超過門檻（純左右拖），就把自動還回去，
 * 價格區間照舊跟著行情。只在按下時價格軸為「自動」才 begin；純狀態機。
 */
export class PanAutoScaleTracker {
    private start: { x: number; y: number } | null = null;
    private frozen = false;
    private dragging = false;
    private vertical = false;

    constructor(
        private readonly commitPx = PAN_VERTICAL_COMMIT_PX,
        private readonly dragStartPx = PAN_DRAG_START_PX,
    ) {}

    begin(x: number, y: number): void {
        this.reset();
        this.start = { x, y };
    }

    /** 回傳 true：呼叫端現在就要關掉自動縮放（每次拖曳最多一次）。 */
    move(x: number, y: number): boolean {
        const s = this.start;
        if (!s || (x === s.x && y === s.y)) return false;
        const dx = Math.abs(x - s.x);
        const dy = Math.abs(y - s.y);
        if (dx + dy >= this.dragStartPx) this.dragging = true;
        if (dy >= this.commitPx) this.vertical = true;
        if (this.frozen) return false;
        this.frozen = true;
        return true;
    }

    /**
     * 結束這次追蹤（放開、放開事件遺失、拖曳被別的互動接手都走這裡）。
     * 回傳 true：自動縮放是這次關掉的、且不算上下拖過，呼叫端要還原。
     */
    end(): boolean {
        const restore = this.frozen && !(this.dragging && this.vertical);
        this.reset();
        return restore;
    }

    private reset(): void {
        this.start = null;
        this.frozen = false;
        this.dragging = false;
        this.vertical = false;
    }

    get active(): boolean {
        return this.start !== null;
    }
}

/** attachPanAutoScale 需要的圖表操作（抽成介面方便測試）。 */
export interface PanAutoScaleChart {
    isAutoScale(): boolean;
    setAutoScale(on: boolean): void;
    /** 圖表目前是否允許按住拖曳平移 */
    scrollEnabled(): boolean;
    /** 按下的位置是否在主圖繪圖區 */
    isMainPlot(e: MouseEvent): boolean;
    /** 自動縮放狀態變了（同步「自動」鈕） */
    changed(): void;
}

/**
 * 把 PanAutoScaleTracker 接到滑鼠事件上，回傳解除函式。事件順序是這個
 * 功能成立的關鍵：
 * - mousedown 掛 host 冒泡階段：畫圖物件／委託線接手的那一下已在 capture
 *   階段 stopPropagation，不會走到這裡。
 * - mousemove 掛 window capture：要搶在圖表自己的 document 監聽（決定這次
 *   拖曳要不要捲價格軸）之前關掉自動。
 * - mouseup 掛 window 冒泡且延後還原：圖表在 mouseup 收尾捲動時若已是
 *   「自動」會略過收尾，之後就再也捲不動價格軸 — 等它收完才還原。
 */
export function attachPanAutoScale(host: HTMLElement, win: Window, chart: PanAutoScaleChart): () => void {
    const pan = new PanAutoScaleTracker();
    let restoreTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
        if (!pan.active || !pan.end()) return;
        if (restoreTimer !== null) clearTimeout(restoreTimer);
        restoreTimer = setTimeout(() => {
            restoreTimer = null;
            chart.setAutoScale(true);
            chart.changed();
        }, 0);
    };
    const onDown = (e: MouseEvent) => {
        if (e.button !== 0) return;
        finish(); // 上一次的放開事件遺失：照常收尾
        if (!chart.isAutoScale() || !chart.isMainPlot(e)) return;
        pan.begin(e.clientX, e.clientY);
    };
    const onMove = (e: MouseEvent) => {
        if (!pan.active) return;
        if ((e.buttons & 1) === 0 || !chart.scrollEnabled()) {
            finish();
            return;
        }
        if (!pan.move(e.clientX, e.clientY)) return;
        chart.setAutoScale(false);
        chart.changed();
    };
    const onUp = (e: MouseEvent) => {
        if (e.button === 0) finish();
    };
    host.addEventListener('mousedown', onDown);
    win.addEventListener('mousemove', onMove, true);
    win.addEventListener('mouseup', onUp);
    return () => {
        host.removeEventListener('mousedown', onDown);
        win.removeEventListener('mousemove', onMove, true);
        win.removeEventListener('mouseup', onUp);
        if (restoreTimer !== null) clearTimeout(restoreTimer);
    };
}

/** 圖表目前是否允許按住拖曳平移（拖曳委託線／畫圖物件時會關掉 handleScroll）。 */
export function dragScrollEnabled(handleScroll: boolean | { pressedMouseMove?: boolean } | undefined): boolean {
    if (typeof handleScroll === 'boolean') return handleScroll;
    return handleScroll?.pressedMouseMove !== false;
}

/** 按下的位置是否在主圖繪圖區（不含右側價格軸）— 只有這裡的拖曳是平移主圖。 */
export function isMainPlotPoint(p: { clientX: number; clientY: number }, pane: RectLike, axisWidth: number): boolean {
    return p.clientY >= pane.top && p.clientY <= pane.bottom && p.clientX >= pane.left && p.clientX < pane.right - axisWidth;
}
