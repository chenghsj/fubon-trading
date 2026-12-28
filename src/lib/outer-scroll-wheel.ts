// src/lib/outer-scroll-wheel.ts — Ctrl + 滾輪捲動最外層工作區
//
// 滑鼠停在面板上時，滾輪由面板自己吃掉（清單捲動、圖表縮放、閃電下單換檔），
// 版面比視窗高時就很難捲到下面的面板。按住 Ctrl 再滾，這一下改捲最外層。

import { wheelDeltaPx } from './price-axis-zoom';

type EventSource = Pick<Window, 'addEventListener' | 'removeEventListener'>;

export interface OuterScroller {
    scrollTop: number;
    readonly scrollHeight: number;
    readonly clientHeight: number;
    contains(node: Node | null): boolean;
}

/**
 * 掛在 window 的 capture 階段，搶在面板自己的滾輪處理之前。
 *
 * 觸控板的雙指縮放也會送出 `ctrlKey` 為 true 的 wheel 事件，所以不看
 * `e.ctrlKey`，而是自己記 Ctrl 鍵有沒有真的按著 —— 縮放手勢照舊交給瀏覽器。
 * 游標不在工作區內（對話框等）時不介入。
 */
export function attachOuterScrollWheel(target: EventSource, getScroller: () => OuterScroller | null): () => void {
    let ctrlHeld = false;
    const onKeyDown = (e: Event) => { if ((e as KeyboardEvent).key === 'Control') ctrlHeld = true; };
    const onKeyUp = (e: Event) => { if ((e as KeyboardEvent).key === 'Control') ctrlHeld = false; };
    // 按著 Ctrl 切走視窗就收不到 keyup
    const onBlur = () => { ctrlHeld = false; };
    const onWheel = (ev: Event) => {
        const e = ev as WheelEvent;
        if (!ctrlHeld || !e.ctrlKey || !e.deltaY) return;
        const scroller = getScroller();
        if (!scroller || !scroller.contains(e.target as Node | null)) return;
        // 版面沒有超出視窗就沒東西可捲：放行，瀏覽器的頁面縮放照舊
        if (scroller.scrollHeight <= scroller.clientHeight) return;
        // 擋掉瀏覽器的頁面縮放，也不讓面板再收到這一下
        e.preventDefault();
        e.stopPropagation();
        scroller.scrollTop += wheelDeltaPx(e.deltaY, e.deltaMode);
    };
    target.addEventListener('keydown', onKeyDown, true);
    target.addEventListener('keyup', onKeyUp, true);
    target.addEventListener('blur', onBlur);
    target.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => {
        target.removeEventListener('keydown', onKeyDown, true);
        target.removeEventListener('keyup', onKeyUp, true);
        target.removeEventListener('blur', onBlur);
        target.removeEventListener('wheel', onWheel, true);
    };
}
