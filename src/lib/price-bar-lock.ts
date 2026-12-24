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
    private held = false;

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

    /** 使用者正在拖曳價格軸：先不要把比例拉回去。 */
    hold(): void {
        this.held = true;
    }

    /** 拖曳結束：手動調整過的比例成為新的鎖定比例。 */
    release(): void {
        if (!this.held) return;
        this.held = false;
        if (this.ratio !== null) this.capture();
    }

    /** 把價格軸補回鎖定的比例；比例沒變時不動圖表。 */
    enforce(anchorY: number | null = null): void {
        if (!this.on || this.held || this.ratio === null) return;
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
