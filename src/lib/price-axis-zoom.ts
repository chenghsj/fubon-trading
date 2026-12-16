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
