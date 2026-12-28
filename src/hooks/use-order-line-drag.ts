// 委託線拖曳改價（CONTEXT.md「委託線」「防拖」）。這個模組只負責「已經
// 決定歸委託線的那一下」：命中測試、拖曳過程、價格取整、Esc 取消、送出
// 改價與失敗回復。這一下該不該歸委託線由指標擁有者（chart-pointer-owner）
// 決定，見 use-chart-pointer。
//
// 可拖曳的富邦條件單線（CONTEXT.md「條件單線」）共用同一套拖曳：放開時不送出
// 任何請求，線回到原價，把新價位交給呼叫端開確認視窗（富邦不能修改條件單）。
import { useEffect, useRef, type MutableRefObject, type RefObject } from 'react';
import type { IChartApi, IPriceLine, ISeriesApi, SeriesType } from 'lightweight-charts';
import { onPriceAxis } from '../lib/chart-pointer-owner';
import { resetEscCancelArm } from '../lib/esc-cancel-arm';
import { canUpdateOrderPrice } from '../lib/odd-lot';
import { reportOrderError } from '../lib/order-outcome';
import { getRiskSettings } from '../lib/risk';
import { updateOrderPrice } from '../lib/shioaji';
import { notify } from '../lib/trade';
import type { ContractBase } from '../lib/types/contract';
import type { Trade } from '../lib/types/order';
import type { BrokerExitLine } from '../lib/broker-exit-lines';
import { fmtPrice } from '../lib/utils/format';
import { roundToTick } from '../lib/utils/ticksize';
import type { ExitLineHandle } from './use-chart-price-lines';

// 拖曳要和畫圖互動互斥：開始前結束畫圖的拖曳／文字／量測，拖曳中畫圖
// 互動序號一變就作廢
export type OrderLineDrawingsPort = {
    prepareOrderDrag: () => void;
    interactionSequence: () => number;
    onInteraction: () => void;
};

export type OrderLinePointer = {
    // 游標 ±6px 內最近的委託線或可拖曳的條件單線；draggable＝未防拖且可改價（零股不可）
    near: (e: MouseEvent) => { draggable: boolean } | null;
    onPriceAxis: (e: MouseEvent) => boolean;
    dragging: () => boolean;
    // 這一下歸委託線（指標擁有者＝orderLine）：開始拖最近的可拖委託線
    begin: (e: MouseEvent) => void;
    // 取消拖曳並還原原價；有拖曳被取消時回傳 true
    cancel: () => boolean;
};

export type OrderLineDragOptions = {
    hostRef: RefObject<HTMLElement | null>;
    chartRef: RefObject<IChartApi | null>;
    seriesRef: RefObject<ISeriesApi<SeriesType> | null>;
    workingOrdersRef: RefObject<readonly Trade[]>;
    orderLinesRef: RefObject<Map<string, IPriceLine>>;
    contractRef: RefObject<ContractBase>;
    // 商品／週期／歷史版本：拖曳中一變就作廢（舊委託線會被重建）
    contextRef: RefObject<string>;
    drawingsRef: RefObject<OrderLineDrawingsPort | null>;
    onOrdersChangedRef: MutableRefObject<(() => void) | undefined>;
    // 現在可以拖曳的條件單線。點價武裝中回傳空陣列：條件單線不擋點價
    exitLines?: () => readonly ExitLineHandle[];
    // 條件單線拖到新價位後放開（價格已取整、與原價不同）
    onExitLineDropRef?: RefObject<((exit: BrokerExitLine, price: number) => void) | undefined>;
};

type Target = { trade: Trade; exit?: undefined } | { exit: BrokerExitLine; trade?: undefined };
type Hit = { target: Target; line: IPriceLine; coord: number };
type Drag = { target: Target; line: IPriceLine; price: number; originalPrice: number; sequence: number; drawingSequence: number; context: string };

export function useOrderLineDrag(opts: OrderLineDragOptions): OrderLinePointer {
    const optsRef = useRef(opts);
    optsRef.current = opts;
    const stateRef = useRef({
        sequence: 0,
        dragging: null as Drag | null,
        activeMove: null as ((e: MouseEvent) => void) | null,
        activeUp: null as ((e: MouseEvent) => void) | null,
    });

    const pointerRef = useRef<OrderLinePointer | null>(null);
    if (!pointerRef.current) {
        const s = stateRef.current;
        const o = () => optsRef.current;

        const yOf = (e: MouseEvent) => e.clientY - (o().hostRef.current?.getBoundingClientRect().top ?? 0);

        const escape = (e: KeyboardEvent) => {
            if (e.key !== 'Escape' || !s.dragging) return;
            o().drawingsRef.current?.onInteraction();
            cancel();
            e.preventDefault();
            resetEscCancelArm();
        };

        const releasePointer = () => {
            if (s.activeMove) document.removeEventListener('mousemove', s.activeMove, true);
            if (s.activeUp) document.removeEventListener('mouseup', s.activeUp, true);
            s.activeMove = null;
            s.activeUp = null;
            window.removeEventListener('keydown', escape, true);
            o().chartRef.current?.applyOptions({ handleScroll: true, handleScale: true });
            const host = o().hostRef.current;
            if (host?.style.cursor === 'ns-resize') host.style.cursor = '';
        };

        const cancel = () => {
            s.sequence++;
            const d = s.dragging;
            s.dragging = null;
            if (!d) return false;
            // cleanup 時圖表可能已移除；仍必須釋放 document listeners。
            try { d.line.applyOptions({ price: d.originalPrice }); } catch { /* series 已釋放 */ }
            releasePointer();
            return true;
        };

        const current = (d: Drag) => s.dragging === d && d.sequence === s.sequence &&
            d.drawingSequence === o().drawingsRef.current?.interactionSequence() && d.context === o().contextRef.current;

        // includeFixed：連不能改價的線（零股）也算 — 「點在線上不下單」要涵蓋圖上每一條委託線
        const findNear = (y: number, includeFixed: boolean): Hit | null => {
            const height = o().chartRef.current?.paneSize(0).height;
            if (typeof height === 'number' && (y < 0 || y >= height)) return null;
            const series = o().seriesRef.current;
            if (!series) return null;
            // 兩條線很近時抓離游標最近的那條；距離相同取先出現的（委託線先於條件單線）
            let best: Hit | null = null;
            const consider = (target: Target, line: IPriceLine) => {
                const coord = series.priceToCoordinate(line.options().price);
                if (coord !== null && Math.abs(coord - y) <= 6 &&
                    (!best || Math.abs(coord - y) < Math.abs(best.coord - y))) {
                    best = { target, line, coord };
                }
            };
            for (const t of o().workingOrdersRef.current ?? []) {
                // 零股委託不能改價（#204）：委託線不可拖曳
                if (!includeFixed && !canUpdateOrderPrice(t.order)) continue;
                const line = o().orderLinesRef.current?.get(t.order.id);
                if (line) consider({ trade: t }, line);
            }
            // 條件單線只在「找可以拖的線」時算：它不擋點價，不可拖時等於不存在
            if (!includeFixed) for (const { exit, line } of o().exitLines?.() ?? []) consider({ exit }, line);
            return best;
        };

        const near = (e: MouseEvent) => {
            const y = yOf(e);
            if (!getRiskSettings().orderLineLock && findNear(y, false)) return { draggable: true };
            return findNear(y, true) ? { draggable: false } : null;
        };

        const begin = (e: MouseEvent) => {
            if (getRiskSettings().orderLineLock) return;
            const hit = findNear(yOf(e), false);
            if (!hit) return;
            // 不能與未結束的畫圖拖曳／文字／量測共存
            o().drawingsRef.current?.prepareOrderDrag();
            e.preventDefault();
            e.stopPropagation();
            o().chartRef.current?.applyOptions({ handleScroll: false, handleScale: false });
            const session: Drag = {
                target: hit.target,
                line: hit.line,
                price: hit.line.options().price,
                originalPrice: hit.line.options().price,
                sequence: ++s.sequence,
                drawingSequence: o().drawingsRef.current?.interactionSequence() ?? -1,
                context: o().contextRef.current ?? '',
            };
            s.dragging = session;

            const move = (ev: MouseEvent) => {
                const series = o().seriesRef.current;
                if (!series || s.dragging !== session) return;
                if (!current(session)) { cancel(); return; }
                const raw = series.coordinateToPrice(yOf(ev));
                if (raw === null) return;
                const np = roundToTick(o().contractRef.current!, Number(raw));
                // 拖出圖外會外推到 0 以下：保留上一個有效價
                if (!(np > 0)) return;
                session.price = np;
                session.line.applyOptions({ price: np });
            };
            const up = (ev: MouseEvent) => {
                // 遲到的舊 mouseup 不得接手新拖曳，更不能送出舊的改價。
                if (s.dragging !== session) return;
                if (!current(session)) { cancel(); return; }
                // 在主窗格外放開視為取消（host 還含副圖與時間軸）：窗格外的價格
                // 是外推的，送出可能遠離市價而成交。
                const host = o().hostRef.current;
                const pane = o().chartRef.current?.panes()[0]?.getHTMLElement() ?? host;
                const rect = pane?.getBoundingClientRect();
                if (!rect || ev.clientX < rect.left || ev.clientX > rect.right || ev.clientY < rect.top || ev.clientY > rect.bottom) {
                    cancel();
                    return;
                }
                releasePointer();
                const d = session;
                s.dragging = null;
                s.sequence++;
                if (d.target.exit) {
                    // 條件單還在原價：線回原位，新價位交給確認視窗，這裡不送出任何請求
                    try { d.line.applyOptions({ price: d.originalPrice }); } catch { /* series 已釋放 */ }
                    if (d.price !== d.originalPrice) o().onExitLineDropRef?.current?.(d.target.exit, d.price);
                    return;
                }
                const trade = d.target.trade;
                const orig = trade.status.modified_price || trade.order.price;
                if (d.price === orig) return;
                updateOrderPrice(trade.order.id, d.price)
                    .then(() => {
                        notify({
                            kind: 'ok',
                            title: '✏️ 改價已送出',
                            body: `${trade.contract.code} ${fmtPrice(orig)} → ${fmtPrice(d.price)}`,
                        });
                        o().onOrdersChangedRef.current?.();
                    })
                    .catch((err) => {
                        // 失敗時委託價沒變，orderKey 不變，畫線 effect 不會重跑。
                        if (o().orderLinesRef.current?.get(trade.order.id) === d.line) {
                            // 正在拖同一條線：只改取消時的還原目標，不搶游標下的線。
                            if (s.dragging?.line === d.line) s.dragging.originalPrice = orig;
                            else try { d.line.applyOptions({ price: orig }); } catch { /* series 已釋放 */ }
                        }
                        reportOrderError('改價', err, notify);
                        o().onOrdersChangedRef.current?.();
                    });
            };
            document.addEventListener('mousemove', move, true);
            document.addEventListener('mouseup', up, true);
            s.activeMove = move;
            s.activeUp = up;
            window.addEventListener('keydown', escape, true);
        };

        pointerRef.current = {
            near,
            onPriceAxis: (e) => {
                const host = o().hostRef.current;
                if (!host) return false;
                const rect = host.getBoundingClientRect();
                const axis = o().chartRef.current?.priceScale('right').width() ?? 60;
                return onPriceAxis(e.clientX - rect.left, rect.width, axis);
            },
            dragging: () => s.dragging !== null,
            begin,
            cancel,
        };
    }

    // 卸載時取消拖曳、釋放 document／window listeners
    useEffect(() => {
        const pointer = pointerRef.current!;
        return () => { pointer.cancel(); };
    }, []);

    return pointerRef.current;
}
