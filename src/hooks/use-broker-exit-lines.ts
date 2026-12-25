// 這張圖要顯示的富邦條件單。不適用（Paper／展示、非富邦、組合單、選擇權…）時回傳 null，不查詢。
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { brokerCapabilities } from '../lib/broker-capabilities';
import { exitLinesKey, getExitLines, refreshExitLines, subscribeExitLines, type BrokerExitView, type ExitLinesTarget } from '../lib/broker-exit-lines';
import { useServerInfo } from '../lib/server-info-store';
import type { ContractBase } from '../lib/types/contract';
import type { Account } from '../lib/types/portfolio';

export interface ChartExitLines { view: BrokerExitView; futures: boolean; refresh: (() => void) | null }
const NO_ACCOUNT: BrokerExitView = { loading: false, result: null, error: '這張圖沒有可用的下單帳號', at: null };

export function useBrokerExitLines(contract: ContractBase, account: Account | undefined, isCombo: boolean): ChartExitLines | null {
    const info = useServerInfo();
    const caps = brokerCapabilities(info);
    const futures = contract.security_type === 'FUT';
    const applies = caps.brokerExits && caps.brokerWrites && !isCombo && (futures || contract.security_type === 'STK');
    const environment = JSON.stringify([info?.instance_id, info?.mode]);
    const code = contract.target_code || contract.code;
    const [type, broker, id] = [account?.account_type, account?.broker_id, account?.account_id];
    const target = useMemo<ExitLinesTarget | null>(() => applies && type && broker !== undefined && id !== undefined
        ? { environment, account: { account_type: type, broker_id: broker, account_id: id }, code } : null,
    [applies, environment, type, broker, id, code]);
    const key = target && exitLinesKey(target);
    const subscribe = useCallback((listener: () => void) => target ? subscribeExitLines(target, listener) : () => {}, [key]); // eslint-disable-line react-hooks/exhaustive-deps
    const view = useSyncExternalStore(subscribe, () => target ? getExitLines(target) : NO_ACCOUNT);
    return useMemo(() => applies ? { view, futures, refresh: target && (() => refreshExitLines(target)) } : null, [applies, view, futures, target]);
}
