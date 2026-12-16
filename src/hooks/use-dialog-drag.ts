// modal 拖曳：按住 modal 頂端的標題列空白處就能移動，重新開啟回到原位。
// 位移用獨立的 CSS `translate` 屬性，疊在各 modal 自己的置中 transform 與
// 進出場動畫上，不需要知道它們怎麼定位。
import { useEffect } from 'react';

const HANDLE_HEIGHT = 48;
// 拖到邊緣時至少留這麼多在畫面內，才抓得回來
const KEEP_VISIBLE = 48;
const INTERACTIVE =
    'button, a, input, textarea, select, label, summary, [contenteditable], ' +
    '[role=button], [role=tab], [role=combobox], [role=slider], [role=checkbox], [role=switch], [role=radio]';

function onHandle(node: HTMLElement, e: PointerEvent): boolean {
    const target = e.target as Element | null;
    if (!target || target.closest(INTERACTIVE)) return false;
    const rect = node.getBoundingClientRect();
    return e.clientY >= rect.top && e.clientY <= rect.top + HANDLE_HEIGHT;
}

export function useDialogDrag(node: HTMLElement | null) {
    useEffect(() => {
        if (!node) return;
        let x = 0;
        let y = 0;
        let drag: { id: number; startX: number; startY: number; minX: number; maxX: number; minY: number; maxY: number } | null = null;

        const down = (e: PointerEvent) => {
            if (drag || e.button !== 0 || e.isPrimary === false || e.pointerType === 'touch' || !onHandle(node, e)) return;
            const rect = node.getBoundingClientRect();
            drag = {
                id: e.pointerId,
                startX: e.clientX - x,
                startY: e.clientY - y,
                minX: x + KEEP_VISIBLE - rect.right,
                maxX: x + window.innerWidth - KEEP_VISIBLE - rect.left,
                minY: y - rect.top,
                maxY: y + window.innerHeight - KEEP_VISIBLE - rect.top,
            };
            e.preventDefault(); // 拖曳時不選取標題文字
            node.setPointerCapture?.(e.pointerId);
            node.style.cursor = 'grabbing';
        };
        const move = (e: PointerEvent) => {
            if (!drag) {
                node.style.cursor = onHandle(node, e) ? 'grab' : '';
                return;
            }
            if (e.pointerId !== drag.id) return;
            x = Math.min(drag.maxX, Math.max(drag.minX, e.clientX - drag.startX));
            y = Math.min(drag.maxY, Math.max(drag.minY, e.clientY - drag.startY));
            node.style.setProperty('translate', `${x}px ${y}px`);
        };
        const end = (e: PointerEvent) => {
            if (e.pointerId !== drag?.id) return;
            drag = null;
            node.style.cursor = '';
        };

        node.addEventListener('pointerdown', down);
        node.addEventListener('pointermove', move);
        node.addEventListener('pointerup', end);
        node.addEventListener('pointercancel', end);
        node.addEventListener('lostpointercapture', end);
        return () => {
            node.removeEventListener('pointerdown', down);
            node.removeEventListener('pointermove', move);
            node.removeEventListener('pointerup', end);
            node.removeEventListener('pointercancel', end);
            node.removeEventListener('lostpointercapture', end);
        };
    }, [node]);
}
