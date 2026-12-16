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
    if (minSpan > 0 && span * f < minSpan) f = minSpan / span;
    if (f === 1) return null;
    return { from: center - (center - lo) * f, to: center + (hi - center) * f };
}
