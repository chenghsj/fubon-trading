// 指標擁有者（CONTEXT.md「指標擁有者」）：K 線圖上一次按下／滑過由誰處理。
// 優先順序固定寫在這張表裡，不靠各參與者 listener 的註冊先後：
//   浮動 UI → 畫圖工具 → 點價武裝 → 畫圖忙碌 → 委託線 → 畫圖物件 → 圖表
//
// - overlay：畫圖的浮動工具列／文字框，它們自己處理
// - drawing：畫圖（畫新物件、選取／拖曳、取消選取、清除量測）
// - blocked：點價武裝中按在委託線上 — 不下單、不拖曳，武裝維持有效
// - trade：點價武裝中的一下，交給圖表點擊下單
// - orderLine：拖曳委託線改價
// - chart：圖表自己（平移；點擊＝帶入價格）
export type PointerOwner = 'overlay' | 'drawing' | 'blocked' | 'trade' | 'orderLine' | 'chart';

export type PointerFacts = {
    onOverlay: boolean;
    drawingToolArmed: boolean;
    tradeArmed: boolean;
    // 有畫圖物件選取中、量測結果顯示中、畫圖拖曳或文字編輯中
    drawingBusy: boolean;
    // 游標 ±6px 內最近的委託線；draggable＝未防拖且可改價（零股不可）
    orderLineNear: { draggable: boolean } | null;
    // 游標在價格軸上（委託線自己的價格標籤所在處，見 onPriceAxis）
    onPriceAxis: boolean;
    // 價格軸上：游標壓在畫圖物件自己畫的價格標籤上
    drawingLabelAtPointer: boolean;
    // 游標下有畫圖物件。只在需要分辨「畫圖物件／圖表」時才算（按下時）
    drawingHit: () => boolean;
};

export function pointerOwner(f: PointerFacts): PointerOwner {
    if (f.onOverlay) return 'overlay';
    // 武裝畫圖工具：在委託價附近畫線不能變成改價
    if (f.drawingToolArmed) return 'drawing';
    // 點價武裝：畫圖物件讓出；委託線不能拖，按在線上也不穿透成新委託
    if (f.tradeArmed) return f.orderLineNear ? 'blocked' : 'trade';
    const line = f.orderLineNear?.draggable === true;
    // 委託線的價格標籤壓在畫圖物件的價格標籤上時，那一下屬於畫圖
    const lineHere = line && !(f.onPriceAxis && f.drawingLabelAtPointer);
    // 畫圖忙碌時繪圖區屬於畫圖，委託線只能從價格軸上的標籤拖
    if (f.drawingBusy) return lineHere && f.onPriceAxis ? 'orderLine' : 'drawing';
    // 背景只有未選取的畫圖物件時，委託線（±6px）優先
    if (lineHere) return 'orderLine';
    return f.drawingHit() ? 'drawing' : 'chart';
}

// 這一下之後的圖表點擊能不能下單／帶入價格
export function pointerOwnerMayClickChart(owner: PointerOwner): boolean {
    return owner === 'trade' || owner === 'chart';
}

// 游標是否在委託線價格標籤所在的價格軸區（host 內 x 座標）。只有價格軸
// 本身，不含繪圖區 — 畫圖物件只畫在繪圖區，兩者不會重疊
export function onPriceAxis(xInHost: number, hostWidth: number, axisWidth: number): boolean {
    return axisWidth > 0 && xInHost >= hostWidth - axisWidth;
}
