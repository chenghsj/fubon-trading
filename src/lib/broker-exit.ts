// 富邦券商端停損停利：K 線點價 → 一張「成交價觸及就出場」的原生條件單。
// 純邏輯；送出、防重送與結果核對沿用 native-panels。
import { isWarrantContract } from './contract-market';
import type { ChartOrderLot, ChartOrderMarket } from './chart-order-settings';
import type { ServerInfo } from './shioaji';
import type { ContractBase } from './types/contract';
import type { NativeAccount } from './native-panels';

export type ExitKind = 'stop' | 'take';
export type ExitSide = 'Buy' | 'Sell';
export type ExitComparison = 'LessThanOrEqual' | 'GreaterThanOrEqual';
export interface ExitPlan { side: ExitSide; comparison: ExitComparison }

/** 這張圖不能建立券商停損停利的原因；null = 可以。 */
export function brokerExitBlock(
    contract: ContractBase, market: ChartOrderMarket | null, lot: ChartOrderLot, info: ServerInfo | undefined,
): string | null {
    if (info?.native_condition_exit !== 1) return '後端尚未更新至支援券商停損停利的版本，請重新啟動服務';
    if (isWarrantContract(contract)) return '權證尚未支援券商停損停利';
    if (contract.security_type !== 'STK' && contract.security_type !== 'FUT') return '券商停損停利目前僅支援現股整股與期貨';
    if (market === 'S' && lot !== 'Common') return '券商停損停利僅支援整股，請把單位改為張';
    return null;
}

/** 點擊價與現價決定方向；建立當下就會觸發、或股票需要買回的組合一律拒絕。 */
export function planBrokerExit(
    kind: ExitKind, market: ChartOrderMarket, price: number, last: number | null,
): ExitPlan | { error: string } {
    if (!(price > 0)) return { error: '觸發價須大於零' };
    if (last === null || !(last > 0)) return { error: '尚未收到即時成交價，無法判斷方向' };
    if (price === last) return { error: '觸發價等於現價，建立後會立刻觸發；請點在現價上方或下方' };
    const below = price < last;
    const side: ExitSide = below === (kind === 'stop') ? 'Sell' : 'Buy';
    if (market === 'S' && side === 'Buy') {
        return { error: kind === 'stop'
            ? '股票停損須設在現價下方（跌到觸發價賣出現股庫存）'
            : '股票停利須設在現價上方（漲到觸發價賣出現股庫存）' };
    }
    return { side, comparison: below ? 'LessThanOrEqual' : 'GreaterThanOrEqual' };
}

/** 送出前再看一次：等待確認的期間價格可能已經穿過觸發價。 */
export function exitAlreadyCrossed(comparison: ExitComparison, trigger: number, last: number | null): boolean {
    if (last === null || !(last > 0)) return false;
    return comparison === 'LessThanOrEqual' ? last <= trigger : last >= trigger;
}

export interface ExitForm {
    account: Pick<NativeAccount, 'account_type' | 'broker_id' | 'account_id'>;
    instanceId: string;
    requestId: string;
    symbol: string;
    market: ChartOrderMarket;
    plan: ExitPlan;
    /** 張（股票）或口（期貨） */
    quantity: number;
    trigger: number;
    /** null = 市價（期貨為範圍市價） */
    limit: number | null;
    session: 'regular' | 'afterhours';
    start: string;
    end: string;
}

export function brokerExitBody(f: ExitForm): Record<string, unknown> {
    const futures = f.market === 'F';
    return {
        operation: 'condition_exit',
        account: { account_type: f.account.account_type, broker_id: f.account.broker_id, account_id: f.account.account_id },
        instance_id: f.instanceId,
        request_id: f.requestId,
        symbol: f.symbol,
        side: f.plan.side,
        quantity: futures ? f.quantity : f.quantity * 1000,
        price_type: f.limit === null ? 'Market' : 'Limit',
        price: f.limit ?? 0,
        time_in_force: futures && f.limit === null ? 'IOC' : 'ROD',
        order_type: futures ? 'Close' : 'New',
        session: futures ? f.session : 'regular',
        start: f.start,
        end: f.end,
        triggers: [{ trigger: 'MatchedPrice', comparison: f.plan.comparison, value: f.trigger }],
    };
}
