// 送出會掛著的平倉單前的提醒：掛單成交前占用可平倉數量，已設定的富邦停損／停利
// 觸發時會因口數不足被拒。與 exit-conflict 相反的順序（那邊是先有掛單、再建條件單）。
// 只提醒，由使用者決定；不取消條件單，也不擋下委託。
import { exitLineRow, knownNoExitLines, type BrokerExitLine, type ConditionLinesResult } from './broker-exit-lines';
import { brokerCapabilities } from './broker-capabilities';
import { heldForExit, pendingExitQuantity, type ExitTarget } from './exit-conflict';
import { fetchConditionLines, fetchPositions, fetchTrades } from './shioaji';
import { knownServerInfo } from './server-info-store';
import type { ContractBase } from './types/contract';
import type { Action, FuturesOCType, FuturesPriceType, OrderType, StockOrderCond } from './types/order';
import type { Account } from './types/portfolio';

export const CLOSE_CONFLICT_UNKNOWN = '無法確認是否有富邦停損停利條件單。若有，這張掛單成交前會占用可平倉數量，條件單觸發時可能被富邦拒絕。';
const CHECK_TIMEOUT_MS = 4000;
const SHARES_PER_LOT = 1000;

/** 這筆委託可能掛著占用可平倉數量：限價 ROD，且不是明確新倉／信用／當沖先賣。 */
export function mayHoldCloseQuantity(contract: Pick<ContractBase, 'security_type'>, o: {
    action: Action; priceType: FuturesPriceType; orderType: OrderType;
    ocType?: FuturesOCType; orderCond?: StockOrderCond; daytradeShort?: boolean;
}): boolean {
    const caps = brokerCapabilities(knownServerInfo());
    if (!caps.brokerExits || !caps.brokerWrites) return false;
    if (o.priceType !== 'LMT' || o.orderType !== 'ROD') return false;
    if (contract.security_type === 'FUT') return o.ocType !== 'New' && o.ocType !== 'DayTrade';
    return contract.security_type === 'STK' && o.action === 'Sell' && !o.daytradeShort && (!o.orderCond || o.orderCond === 'Cash');
}

const conditionQuantity = (line: BrokerExitLine) =>
    line.quantity === null ? 1 : line.unit === '張' ? line.quantity * SHARES_PER_LOT : line.quantity;

/** quantity：期貨為口、股票為股。held／pending 為 null 表示查不到，有條件單就提醒。 */
export function closeConflictText(t: ExitTarget, held: number | null, pending: number | null, result: ConditionLinesResult): string | null {
    // 停損與停利只會有一張先觸發，取最大的一張而不是加總
    const lines = result.conditions.filter(c => c.side === null || c.side === t.side);
    const needed = lines.reduce((max, c) => Math.max(max, conditionQuantity(c)), 0);
    if (lines.length && (held === null || pending === null || held - pending - t.quantity < needed)) {
        const rows = [...new Set(lines.map(c => exitLineRow(c, t.market === 'F')))];
        const shown = rows.slice(0, 3).join('、') + (rows.length > 3 ? ` 等 ${rows.length} 項` : '');
        return `${t.symbol} 已有${shown}。這張${t.side === 'Sell' ? '賣出' : '買進'}掛單成交前可能占用可平倉數量，條件單觸發時富邦會拒絕出場。想預掛停利，可改用圖表的「停利」條件單。`;
    }
    return result.failed.length || result.unreadable ? CLOSE_CONFLICT_UNKNOWN : null;
}

type Owner = Pick<Account, 'account_type' | 'broker_id' | 'account_id'>;

async function readCloseConflict(account: Owner, t: ExitTarget): Promise<string | null> {
    const selector = { broker_id: account.broker_id, account_id: account.account_id };
    const positions = await fetchPositions(t.market, selector).catch(() => null);
    // 沒有反向部位：這筆是建倉，不必再查條件單
    const direction = t.side === 'Sell' ? 'Buy' : 'Sell';
    if (positions && !positions.some(p => p.code === t.symbol && p.direction === direction)) return null;
    const [result, trades] = await Promise.all([
        fetchConditionLines(account, t.symbol),
        fetchTrades(t.market, selector).catch(() => null),
    ]);
    if (!Array.isArray(result?.conditions) || !Array.isArray(result.failed)) return CLOSE_CONFLICT_UNKNOWN;
    return closeConflictText(t, positions && heldForExit(positions, t), trades && pendingExitQuantity(trades, t), result);
}

/**
 * null = 不需要提醒。查不到或太久沒回應時回傳「無法確認」的提醒，不丟錯。
 * trustChart：免確認送單用；圖表剛確認過沒有條件單時不再查，避免拖慢點價。
 */
export async function checkCloseConflict(account: Owner, t: ExitTarget, opts: { trustChart?: boolean } = {}): Promise<string | null> {
    if (opts.trustChart && knownNoExitLines(account, t.symbol)) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<string>(resolve => { timer = setTimeout(() => resolve(CLOSE_CONFLICT_UNKNOWN), CHECK_TIMEOUT_MS); });
    try { return await Promise.race([readCloseConflict(account, t).catch(() => CLOSE_CONFLICT_UNKNOWN), late]); }
    finally { clearTimeout(timer); }
}
