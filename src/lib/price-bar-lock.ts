// 鎖定 K 棒比例：左右縮放時價格軸跟著等比例縮放，K 棒形狀與趨勢線角度不變。
//
// 不變量是「每像素的價格 × 每根 K 棒的像素寬」：K 棒變寬幾倍，同一段價格就要
// 變高幾倍。lightweight-charts 沒有這個功能，所以在時間軸或主圖高度變動後，
// 由 enforce() 量目前的比例、把價格軸補上差的倍率。比例直接由像素換算價格量得，
// 不看價格軸讀回的區間（對數座標的讀回值會被四捨五入，見 price-axis-zoom.ts）。

/** PriceBarLock 需要的圖表操作（抽成介面方便測試）。 */
export interface PriceBarLockChart {
    /** 每根 K 棒的像素寬 */
    barSpacing(): number;
    /** 每像素的價格量：線性座標為價格、對數座標為 ln(價格)；沒有資料或主圖沒有高度時 null */
    unitsPerPixel(): number | null;
    /** 價格區間乘上 factor（> 1 拉遠）；anchorY = 縮放中心的主圖 y 座標，null = 由圖表決定 */
    scalePrice(factor: number, anchorY: number | null): void;
    /** 關掉價格軸自動縮放，區間停在目前的樣子 */
    freeze(): void;
}

/** 比例相差在此以內視為相同，避免浮點誤差造成無謂的重繪。 */
const RATIO_EPSILON = 1e-6;
/**
 * 對數座標第一次伸縮的基準是四捨五入過的讀回值，補一次後就有精確基準，
 * 再量一次即收斂。
 */
const MAX_PASSES = 3;

export class PriceBarLock {
    private on = false;
    /** null = 等圖表對齊完成後再量（剛開啟而沒有資料、或換商品重新對齊中） */
    private ratio: number | null = null;

    constructor(private readonly chart: PriceBarLockChart) {}

    get enabled(): boolean {
        return this.on;
    }

    /** 已開啟但還沒有比例可維持，要再呼叫 capture()。 */
    get pending(): boolean {
        return this.on && this.ratio === null;
    }

    enable(): void {
        this.on = true;
        this.ratio = null;
        this.capture();
    }

    disable(): void {
        this.on = false;
        this.ratio = null;
    }

    /** 圖表要重新自動對齊（換商品、切換座標）：放掉舊比例，保留開關。 */
    refit(): void {
        this.ratio = null;
    }

    /** 以目前畫面的比例為準。沒有資料時不動圖表，維持 pending。 */
    capture(): void {
        if (!this.on) return;
        const ratio = this.measure();
        if (ratio === null) return;
        this.chart.freeze();
        this.ratio = ratio;
    }

    /** 把價格軸補回鎖定的比例；比例沒變時不動圖表。 */
    enforce(anchorY: number | null = null): void {
        if (!this.on || this.ratio === null) return;
        for (let i = 0; i < MAX_PASSES; i++) {
            const now = this.measure();
            if (now === null) return;
            const factor = this.ratio / now;
            if (Math.abs(factor - 1) < RATIO_EPSILON) return;
            this.chart.scalePrice(factor, anchorY);
        }
    }

    private measure(): number | null {
        const units = this.chart.unitsPerPixel();
        if (units === null) return null;
        const ratio = units * this.chart.barSpacing();
        return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
    }
}

/**
 * 鎖定比例時擋下拖曳價格軸（單獨垂直縮放會改變比例），回傳解除函式。
 *
 * 只擋「移動」、不擋按下與放開，圖表仍認得點擊與雙擊（雙擊價格軸＝恢復自動縮放）。
 * 不用圖表的 handleScale 選項：畫圖與拖曳委託線會整組覆寫它，而且會連副圖的軸一起關掉。
 * - 按下掛 host 冒泡階段：畫圖物件／委託線接手的那一下已在 capture 階段攔走，不會走到這裡。
 * - 移動掛 window capture：搶在圖表自己的 document 監聽之前。
 */
export function attachAxisDragBlock(
    host: HTMLElement, win: Window, blocks: (point: { clientX: number; clientY: number }) => boolean,
): () => void {
    let blocking = false;
    const end = () => { blocking = false; };
    const onMouseDown = (e: MouseEvent) => { blocking = e.button === 0 && blocks(e); };
    const onTouchStart = (e: TouchEvent) => {
        const touch = e.touches[0];
        blocking = e.touches.length === 1 && touch !== undefined && blocks(touch);
    };
    const onMouseMove = (e: MouseEvent) => {
        if ((e.buttons & 1) === 0) end(); // 放開事件遺失（視窗外放開等）
        if (blocking) e.stopPropagation();
    };
    const onTouchMove = (e: TouchEvent) => { if (blocking) e.stopPropagation(); };
    host.addEventListener('mousedown', onMouseDown);
    host.addEventListener('touchstart', onTouchStart, { passive: true });
    win.addEventListener('mousemove', onMouseMove, true);
    win.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
    win.addEventListener('mouseup', end);
    win.addEventListener('touchend', end);
    win.addEventListener('touchcancel', end);
    return () => {
        host.removeEventListener('mousedown', onMouseDown);
        host.removeEventListener('touchstart', onTouchStart);
        win.removeEventListener('mousemove', onMouseMove, true);
        win.removeEventListener('touchmove', onTouchMove, true);
        win.removeEventListener('mouseup', end);
        win.removeEventListener('touchend', end);
        win.removeEventListener('touchcancel', end);
    };
}
