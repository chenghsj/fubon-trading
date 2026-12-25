// K 線圖左上角的清單：模式提示、這檔商品的未成交委託（可刪單）與觸價單／警示。
import { Bell, Crosshair, OctagonX, RefreshCw, X } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { Button } from '@/components/ui/button';
import type { ChartExitLines } from '../hooks/use-broker-exit-lines';
import { exitLineRow, exitLinesDetail, exitLinesSummary } from '../lib/broker-exit-lines';
import { isCancelUnconfirmed } from '../lib/cancel-verification';
import { currentProtectionEnv } from '../lib/protection-env';
import { cancelOrder } from '../lib/shioaji';
import { notify } from '../lib/trade';
import { cancellationSummary } from '../lib/trade-mutations';
import { removeTrigger, type TriggerOrder } from '../lib/trigger-engine';
import type { Trade } from '../lib/types/order';
import { fmtPrice } from '../lib/utils/format';
import { remainingWorkingOrderQuantity } from '../lib/working-order-quantity';
import * as styles from './candle-chart.css';
import * as panel from './panel.css';

export function ChartOrderList({
    hint, workingOrders, triggers, brokerExits, onOrdersChangedRef,
}: {
    // 交易／畫圖模式提示（排在清單最上面）
    hint: ReactNode;
    workingOrders: Trade[];
    triggers: TriggerOrder[];
    // null = 這張圖不查富邦條件單
    brokerExits: ChartExitLines | null;
    onOrdersChangedRef: RefObject<(() => void) | undefined>;
}) {
    if (!hint && workingOrders.length === 0 && triggers.length === 0 && !brokerExits) return null;
    return (
        <div className={styles.triggerList}>
            {hint}
            {workingOrders.map((t) => {
                const price =
                    t.status.modified_price || t.order.price;
                const remaining = remainingWorkingOrderQuantity(t);
                return (
                    <div
                        key={t.order.id}
                        className={styles.triggerRow}
                    >
                        <span
                            className={
                                panel.dirText[
                                    t.order.action === 'Buy'
                                        ? 'up'
                                        : 'down'
                                ]
                            }
                        >
                            委{t.order.action === 'Buy' ? '買' : '賣'}
                            {remaining} @{fmtPrice(price)}
                        </span>
                        <Button size="compact" variant="ghost"
                            className={styles.orderCancel}
                            title='刪單'
                            onClick={() =>
                                cancelOrder(t.order.id)
                                    .then((trade) => {
                                        // Cancelled, filled first, or a working-looking
                                        // broker status whose cancel covers everything.
                                        const summary = cancellationSummary([{ status: 'fulfilled', value: trade }]);
                                        notify({
                                            kind: summary.kind,
                                            title: '刪單結果',
                                            body: `${t.contract.code} @${fmtPrice(price)}：${summary.body}`,
                                        });
                                        onOrdersChangedRef.current?.();
                                    })
                                    .catch((e) =>
                                        notify({
                                            kind: 'err',
                                            title: isCancelUnconfirmed(e) ? '刪單未確認' : '刪單失敗',
                                            // cancelOrder 失敗後會自動更新委託一次：舊線（已成交／已刪）會消失
                                            body: `${t.contract.code} @${fmtPrice(price)}：${e instanceof Error ? e.message : String(e)}。已自動更新委託；委託線消失代表這筆已成交或已刪除`,
                                        }),
                                    )
                            }
                        >
                            CANCEL
                        </Button>
                    </div>
                );
            })}
            {triggers.map((t) => (
                <div key={t.id} className={styles.triggerRow}>
                    <span>
                        {t.kind === 'stop' ? (
                            <OctagonX size={10} />
                        ) : t.kind === 'take' ? (
                            <Crosshair size={10} />
                        ) : (
                            <Bell size={10} />
                        )}{' '}
                        {t.condition === 'below' ? '≤' : '≥'}
                        {fmtPrice(t.price)}
                        {t.kind !== 'alert' &&
                            ` ${t.action === 'Buy' ? '買' : '賣'}${t.quantity}${t.orderLot === 'IntradayOdd' ? '股' : ''}`}
                        {t.suspended && (
                            <span title={t.suspended}> 未啟用</span>
                        )}
                        {t.pending && (
                            <span title='離線期間已穿價，未自動送出；請在待確認視窗選擇送出、保留或取消'>
                                {' '}待確認
                            </span>
                        )}
                        {t.awaitingRecross && (
                            <span title='價格回到觸價另一側後，再次穿價才會觸發'>
                                {' '}待重新穿價
                            </span>
                        )}
                        {!t.suspended &&
                            t.kind !== 'alert' &&
                            t.env !== currentProtectionEnv() && (
                                <span title='建立於其他伺服器或模擬／正式模式，目前不執行'>
                                    {' '}未在此環境
                                </span>
                            )}
                    </span>
                    <Button size="compact" variant="destructive"
                        className={styles.triggerRemove}
                        onClick={() => removeTrigger(t.id)}
                    >
                        <X size={10} />
                    </Button>
                </div>
            ))}
            {brokerExits && <BrokerExitRows {...brokerExits} />}
        </div>
    );
}

const MAX_EXIT_ROWS = 6;

// 富邦條件單：觸發價常在畫面外，圖線之外也列出來。只有重新查詢鈕吃滑鼠，其餘不擋圖表點擊。
function BrokerExitRows({ view, futures, refresh }: ChartExitLines) {
    const summary = exitLinesSummary(view, futures);
    const lines = view.result?.conditions ?? [];
    return (
        <>
            <div className={styles.exitRow[summary.unknown ? 'unknown' : 'normal']} role={summary.unknown ? 'alert' : 'status'}>
                {summary.text}
                {refresh && (
                    <Button size="compact" variant="ghost" type="button" className={styles.exitRefresh} data-drawing-overlay
                        aria-label="重新查詢富邦條件單" title={exitLinesDetail(view)} disabled={view.loading} onClick={refresh}>
                        <RefreshCw size={10} />
                    </Button>
                )}
            </div>
            {lines.slice(0, MAX_EXIT_ROWS).map(line => (
                <div key={line.id} className={styles.exitRow[line.state === 'unknown' ? 'unknown' : 'normal']}>{exitLineRow(line, futures)}</div>
            ))}
            {lines.length > MAX_EXIT_ROWS && <div className={styles.exitRow.normal}>另有 {lines.length - MAX_EXIT_ROWS} 條，見圖線或「富邦智慧條件單」面板</div>}
        </>
    );
}
