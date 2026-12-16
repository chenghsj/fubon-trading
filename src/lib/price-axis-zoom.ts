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
 * 拖曳平移主圖時的價格軸自動縮放（TradingView 手感）。
 *
 * lightweight-charts 在價格軸「自動」時完全忽略垂直拖曳，而且只在第一個
 * 移動事件決定要不要一起捲動價格軸 — 中途才關掉自動，這次拖曳仍然上下
 * 不動。所以第一下移動就先關掉自動（freeze）；放開時若垂直位移沒超過
 * 門檻（純左右拖），再把自動還回去（restore），價格區間照舊跟著行情。
 * 只在按下時價格軸為「自動」才 begin；純狀態機，方便測試。
 */
export class PanAutoScaleTracker {
    private start: { x: number; y: number } | null = null;
    private frozen = false;
    private vertical = false;

    constructor(private readonly commitPx = PAN_VERTICAL_COMMIT_PX) {}

    begin(x: number, y: number): void {
        this.start = { x, y };
        this.frozen = false;
        this.vertical = false;
    }

    /** 回傳 true：呼叫端現在就要關掉自動縮放（每次拖曳最多一次）。 */
    move(x: number, y: number): boolean {
        const s = this.start;
        if (!s || (x === s.x && y === s.y)) return false;
        if (Math.abs(y - s.y) >= this.commitPx) this.vertical = true;
        if (this.frozen) return false;
        this.frozen = true;
        return true;
    }

    /** 回傳 true：這次只是左右拖，呼叫端要把自動縮放還回去。 */
    end(): boolean {
        const restore = this.frozen && !this.vertical;
        this.cancel();
        return restore;
    }

    cancel(): void {
        this.start = null;
        this.frozen = false;
        this.vertical = false;
    }

    get active(): boolean {
        return this.start !== null;
    }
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
