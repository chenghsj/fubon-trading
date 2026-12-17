// K 線圖滑鼠的唯一入口（CONTEXT.md「指標擁有者」）。host 上只有這裡掛
// mousedown／mousemove／dblclick：先向各參與者收集事實，依 pointerOwner 的
// 優先順序表決定這一下歸誰，再交給它。不再靠各參與者 listener 的註冊先後
// 或 defaultPrevented 互相讓位。
//
// 圖表點擊（lightweight-charts 的 subscribeClick）不經過 host listener：
// takePressOwner 交出這一下按下時的擁有者，點擊只在擁有者是 trade／chart
// 時才下單或帶入價格。
import { useEffect, useRef, type RefObject } from 'react';
import { pointerOwner, type PointerFacts, type PointerOwner } from '../lib/chart-pointer-owner';
import type { OrderLinePointer } from './use-order-line-drag';

// 畫圖這個參與者（use-chart-drawings 的 pointer）
export type DrawingsPointer = {
    toolArmed: () => boolean;
    busy: () => boolean;
    hitAt: (e: MouseEvent) => boolean;
    // 價格軸上：游標壓在畫圖物件自己畫的價格標籤上
    labelAt: (clientY: number) => boolean;
    // 每一下按下都會收到（浮動 UI 上的除外）：先做圖表層級的事（取得鍵盤、
    // 結束文字編輯），擁有者是 drawing 時才真的畫／選取／拖曳
    press: (e: MouseEvent, owner: PointerOwner) => void;
    hover: (e: MouseEvent, owner: PointerOwner) => void;
    dblclick: (e: MouseEvent) => void;
};

export type ChartPointerOptions = {
    hostRef: RefObject<HTMLElement | null>;
    drawings: () => DrawingsPointer | null;
    orderLine?: () => OrderLinePointer | null;
    tradeArmed: () => boolean;
};

export type ChartPointer = {
    // 交出這一下按下的擁有者（交出後清空）；沒有記錄時回傳 null。記錄只屬於
    // 同一個手勢：這一下的 DOM click 結束（或沒有變成點擊）後就清掉
    takePressOwner: () => PointerOwner | null;
    // 忘掉這一下的記錄（例如重新武裝點價：之後的點擊與之前的按下無關）
    forgetPress: () => void;
};

const onOverlay = (e: Event) =>
    !!(e.target as HTMLElement | null)?.closest?.('[data-drawing-overlay]');

export function useChartPointer(opts: ChartPointerOptions): ChartPointer {
    const optsRef = useRef(opts);
    optsRef.current = opts;
    const pressOwnerRef = useRef<PointerOwner | null>(null);

    useEffect(() => {
        const host = opts.hostRef.current;
        if (!host) return;

        const facts = (e: MouseEvent, withHit: boolean): PointerFacts => {
            const o = optsRef.current;
            const d = o.drawings();
            const line = o.orderLine?.() ?? null;
            const tradeArmed = o.tradeArmed();
            const axis = line?.onPriceAxis(e) ?? false;
            return {
                onOverlay: onOverlay(e),
                drawingToolArmed: d?.toolArmed() ?? false,
                tradeArmed,
                drawingBusy: d?.busy() ?? false,
                orderLineNear: line?.near(e) ?? null,
                onPriceAxis: axis,
                // 價格軸上沒有畫圖物件（只畫在繪圖區）
                drawingLabelAtPointer: axis && !tradeArmed && (d?.labelAt(e.clientY) ?? false),
                drawingHit: () => withHit && !axis && (d?.hitAt(e) ?? false),
            };
        };

        const down = (e: MouseEvent) => {
            if (e.button !== 0) return;
            const o = optsRef.current;
            const owner = pointerOwner(facts(e, true));
            pressOwnerRef.current = owner;
            if (owner === 'overlay') return;
            if (owner === 'orderLine') o.orderLine?.()?.begin(e);
            else if (owner === 'blocked') {
                // lightweight-charts 不看 defaultPrevented；擋住傳遞才不會變成點價單
                e.preventDefault();
                e.stopPropagation();
            }
            o.drawings()?.press(e, owner);
        };

        const hover = (e: MouseEvent) => {
            const o = optsRef.current;
            const line = o.orderLine?.() ?? null;
            const dragging = line?.dragging() ?? false;
            // 滑過只決定游標：不必分辨畫圖物件／圖表（不做 pick）
            const owner: PointerOwner = dragging ? 'orderLine' : pointerOwner(facts(e, false));
            // 游標顯示「按下去會發生什麼」：委託線的改價游標由這裡管，其餘交給畫圖
            if (!dragging && owner !== 'overlay') {
                if (owner === 'orderLine') host.style.cursor = 'ns-resize';
                else if (host.style.cursor === 'ns-resize') host.style.cursor = '';
            }
            o.drawings()?.hover(e, owner);
        };

        const dbl = (e: MouseEvent) => {
            if (pointerOwner(facts(e, true)) !== 'drawing') return;
            optsRef.current.drawings()?.dblclick(e);
        };

        host.addEventListener('mousedown', down, true); // capture：在圖表平移之前
        host.addEventListener('mousemove', hover, true);
        host.addEventListener('dblclick', dbl, true);
        // 圖表點擊在 mouseup 時就送出；冒泡到 host 的 DOM click 已在它之後，
        // 這時這一下的記錄不再需要（拖曳委託線後的記錄不能留給下一次點擊）
        const endGesture = () => { pressOwnerRef.current = null; };
        host.addEventListener('click', endGesture);
        return () => {
            host.removeEventListener('click', endGesture);
            host.removeEventListener('mousedown', down, true);
            host.removeEventListener('mousemove', hover, true);
            host.removeEventListener('dblclick', dbl, true);
        };
    }, [opts.hostRef]);

    const pointerRef = useRef<ChartPointer | null>(null);
    if (!pointerRef.current) {
        pointerRef.current = {
            takePressOwner: () => {
                const owner = pressOwnerRef.current;
                pressOwnerRef.current = null;
                return owner;
            },
            forgetPress: () => { pressOwnerRef.current = null; },
        };
    }
    return pointerRef.current;
}
