// src/lib/pane-header-inset.ts — 副圖頂端資訊列（不透明）的資料留白
//
// 副圖頂端蓋著一條不透明的資訊列（名稱、讀值、按鈕）。資料最高點必須落在
// 它下方，否則超出的量柱會被蓋住，看起來像好幾根「一樣高」。
//
// 留白以像素交給 autoscaleInfoProvider 的 margins.above：圖表每次自動縮放
// 都用當下的 pane 高度換算，不必先量 pane 高度再換成比例。先量再換的做法在
// 重建副圖（換商品、換週期、新資料）的同時尺寸變動時，會拿到舊高度而算錯，
// 且之後沒有事件觸發修正，造成時好時壞的截頂。

import type { AutoscaleInfo } from 'lightweight-charts';

export type AutoscaleProvider = (base: () => AutoscaleInfo | null) => AutoscaleInfo | null;

/** 資訊列可佔 pane 高度的上限；極矮的 pane 仍保留一點資料區。 */
export const MAX_HEADER_INSET_RATIO = 0.86;

/** 在 pane 高度 `paneHeight` 下，資料區上方要留的像素。 */
export function headerInsetPx(headerPx: number, paneHeight: number): number {
    if (!(paneHeight > 0)) return 0;
    return Math.min(headerPx, paneHeight * MAX_HEADER_INSET_RATIO);
}

/**
 * 包裝既有的 autoscaleInfoProvider，在資料上方加入資訊列的像素留白。
 * 原本回傳 null（不參與縮放）的序列維持 null。
 */
export function withHeaderInset(
    provider: AutoscaleProvider | undefined,
    insetPx: () => number,
): AutoscaleProvider {
    return (base) => {
        const info = provider ? provider(base) : base();
        if (!info) return info;
        const above = Math.max(info.margins?.above ?? 0, insetPx());
        return { ...info, margins: { above, below: info.margins?.below ?? 0 } };
    };
}
