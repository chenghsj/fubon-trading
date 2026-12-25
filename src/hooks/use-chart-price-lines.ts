// K 線圖主圖上的價格線：未成交委託（實線）、觸價單／警示（虛線）與富邦條件單（長虛線，唯讀）。
// 委託線的拖曳改價在 use-order-line-drag。
import { useEffect, type MutableRefObject, type RefObject } from 'react';
import type { IPriceLine, ISeriesApi } from 'lightweight-charts';
import { canUpdateOrderPrice, creditLabel } from '../lib/odd-lot';
import { exitLineTitle, type BrokerExitLine } from '../lib/broker-exit-lines';
import type { ChartColors } from '../lib/theme-store';
import type { TriggerOrder } from '../lib/trigger-engine';
import type { ContractBase } from '../lib/types/contract';
import type { Trade } from '../lib/types/order';
import { roundToTick } from '../lib/utils/ticksize';
import { remainingWorkingOrderQuantity } from '../lib/working-order-quantity';

// draw working-order price lines (buy=up color / sell=down color)
export function useWorkingOrderLines({
    seriesRef, workingOrdersRef, orderLinesRef, orderKey, themeKey, code, orderLineLock, ordersUnverified, colors,
}: {
    seriesRef: RefObject<ISeriesApi<'Candlestick'> | null>;
    workingOrdersRef: RefObject<Trade[]>;
    orderLinesRef: MutableRefObject<Map<string, IPriceLine>>;
    // 委託內容（id／價格／剩餘量）的鍵：變了才重畫
    orderKey: string;
    themeKey: string;
    code: string;
    orderLineLock: boolean;
    ordersUnverified: boolean;
    colors: ChartColors;
}) {
    useEffect(() => {
        const series = seriesRef.current;
        if (!series) return;
        const lines = new Map<string, IPriceLine>();
        for (const t of workingOrdersRef.current) {
            const price = t.status.modified_price || t.order.price;
            const remaining = remainingWorkingOrderQuantity(t);
            lines.set(
                t.order.id,
                series.createPriceLine({
                    price,
                    color: t.order.action === 'Buy' ? colors.up : colors.down,
                    lineWidth: 2,
                    lineStyle: 0, // solid
                    axisLabelVisible: true,
                    // 非現股的委託標出信用條件（融資買2、現沖賣1）
                    title: `${creditLabel(t.order.action, t.order.order_cond, t.order.daytrade_short) ?? ''}${t.order.action === 'Buy' ? '買' : '賣'}${remaining}${ordersUnverified ? ' 未確認' : ''}${orderLineLock || !canUpdateOrderPrice(t.order) ? '' : ' ⠿'}`,
                }),
            );
        }
        orderLinesRef.current = lines;
        return () => {
            for (const line of lines.values()) series.removePriceLine(line);
            orderLinesRef.current = new Map();
        };
        // colors 跟著 themeKey 變；委託內容由 orderKey 代表
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [orderKey, themeKey, code, orderLineLock, ordersUnverified]);
}

// draw trigger price lines on the candle series
export function useTriggerLines({
    seriesRef, triggers, themeKey, contract, colors,
}: {
    seriesRef: RefObject<ISeriesApi<'Candlestick'> | null>;
    triggers: TriggerOrder[];
    themeKey: string;
    contract: ContractBase;
    colors: ChartColors;
}) {
    useEffect(() => {
        const series = seriesRef.current;
        if (!series) return;
        const lines = triggers.map((t) =>
            series.createPriceLine({
                price: t.price,
                color:
                    t.kind === 'stop'
                        ? '#e0a43c'
                        : t.kind === 'alert'
                          ? '#8b94a7'
                          : colors.crosshair,
                lineWidth: 1,
                lineStyle: 2, // dashed
                axisLabelVisible: true,
                // 價格軸標籤依跳動點顯示；觸發價不在跳動點上（警示可以設任意價）時
                // 標題補上實際觸發價，不讓吸附後的標籤被當成觸發價
                title:
                    (t.kind === 'alert'
                        ? '警示'
                        : `${t.kind === 'stop' ? '停損' : '停利'}${t.action === 'Buy' ? '買' : '賣'}${t.quantity}${t.orderLot === 'IntradayOdd' ? '股' : ''}`) +
                    (contract.security_type === 'IND' || roundToTick(contract, t.price) === t.price ? '' : ` ${t.price}`),
            }),
        );
        return () => {
            for (const line of lines) series.removePriceLine(line);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [JSON.stringify(triggers), themeKey, contract.code]);
}

/** 富邦券商端條件單的觸發價。只畫線：不在 orderLinesRef 裡，所以不能拖曳，也不擋點價。 */
export function useBrokerExitPriceLines({
    seriesRef, lines, themeKey, contract, colors,
}: {
    seriesRef: RefObject<ISeriesApi<'Candlestick'> | null>;
    lines: BrokerExitLine[];
    themeKey: string;
    contract: ContractBase;
    colors: ChartColors;
}) {
    useEffect(() => {
        const series = seriesRef.current;
        if (!series) return;
        const drawn = lines.map(line => series.createPriceLine({
            price: line.price,
            color: line.kind === 'stop' ? '#e0a43c' : line.kind === 'take' ? colors.crosshair : '#8b94a7',
            lineWidth: 1,
            lineStyle: 3, // large dashed
            axisLabelVisible: true,
            title: exitLineTitle(line, contract.security_type === 'FUT') + (roundToTick(contract, line.price) === line.price ? '' : ` ${line.price}`),
        }));
        return () => { for (const line of drawn) series.removePriceLine(line); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [JSON.stringify(lines), themeKey, contract.code]);
}
