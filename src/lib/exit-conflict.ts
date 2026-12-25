// 建立券商停損停利前的提醒：同方向的平倉掛單會占用可平倉口數，條件單觸發時
// 富邦會以「超過客戶可平倉口數」拒絕。只提醒，不取消委託。
import { fetchPositions, fetchTrades } from './shioaji';
import type { ChartOrderMarket } from './chart-order-settings';
import type { ExitSide } from './broker-exit';
import type { NativeAccount } from './native-panels';
import { ACTIVE_ORDER_STATUSES, type Trade } from './types/order';
import type { Position } from './types/portfolio';

export interface ExitTarget {
    market: ChartOrderMarket;
    symbol: string;
    side: ExitSide;
    /** 張（股票）或口（期貨） */
    quantity: number;
}

/** 可能占用同一批部位的未成交數量：期貨為口、股票為股。明確新倉（New）不占用。 */
export function pendingExitQuantity(trades: readonly Trade[], t: Pick<ExitTarget, 'market' | 'symbol' | 'side'>): number {
    let total = 0;
    for (const { contract, order, status } of trades) {
        if ((contract.target_code || contract.code) !== t.symbol || order.action !== t.side) continue;
        if (!ACTIVE_ORDER_STATUSES.has(status.status) || t.market === 'F' && order.octype === 'New') continue;
        const open = status.order_quantity - status.deal_quantity - status.cancel_quantity;
        if (open > 0) total += t.market === 'S' && (order.order_lot ?? 'Common') === 'Common' ? open * 1000 : open;
    }
    return Math.round(total);
}

/** 平倉方向的相反邊才是要出場的部位。期貨為口、股票為股。 */
export function heldForExit(positions: readonly Position[], t: Pick<ExitTarget, 'market' | 'symbol' | 'side'>): number {
    const direction = t.side === 'Sell' ? 'Buy' : 'Sell';
    return positions.reduce((sum, p) => p.code === t.symbol && p.direction === direction
        && (t.market === 'F' || !('cond' in p) || !p.cond || p.cond === 'Cash') ? sum + p.quantity : sum, 0);
}

/** null = 不需要提醒。held 為 null（查不到部位）時，有平倉掛單就提醒。 */
export function exitConflictText(pending: number, held: number | null, t: ExitTarget): string | null {
    const needed = t.market === 'S' ? t.quantity * 1000 : t.quantity;
    if (pending <= 0 || held !== null && held - pending >= needed) return null;
    const amount = t.market === 'F' ? `${pending} 口` : pending % 1000 ? `${pending} 股` : `${pending / 1000} 張`;
    return `${t.symbol} 已有 ${amount}${t.side === 'Sell' ? '賣出' : '買進'}掛單可能占用可平倉數量。條件單觸發時若掛單還在，富邦會拒絕出場。建議先取消掛單，或改用條件單停利。`;
}

export const EXIT_CONFLICT_UNKNOWN = '無法確認是否有平倉掛單占用可平倉數量。若有，條件單觸發時可能被富邦拒絕；請先到委託清單核對。';

const CHECK_TIMEOUT_MS = 6000;

/** 直接向券商讀一次委託（有掛單時再讀部位）；讀不到或太久沒回應時回傳提醒，不擋停損。 */
export async function checkExitConflict(account: Pick<NativeAccount, 'account_type' | 'broker_id' | 'account_id'>, t: ExitTarget): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>(resolve => { timer = setTimeout(() => resolve(EXIT_CONFLICT_UNKNOWN), CHECK_TIMEOUT_MS); });
    try { return await Promise.race([readExitConflict(account, t), late]); }
    finally { clearTimeout(timer); }
}

async function readExitConflict(account: Pick<NativeAccount, 'account_type' | 'broker_id' | 'account_id'>, t: ExitTarget): Promise<string | null> {
    const selector = { broker_id: account.broker_id, account_id: account.account_id };
    let pending: number;
    try { pending = pendingExitQuantity(await fetchTrades(t.market, selector), t); }
    catch { return EXIT_CONFLICT_UNKNOWN; }
    if (pending <= 0) return null;
    const held = await fetchPositions(t.market, selector).then(rows => heldForExit(rows, t), () => null);
    return exitConflictText(pending, held, t);
}
