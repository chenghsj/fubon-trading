// 這張圖要顯示的富邦條件單。不適用（Paper／展示、非富邦、組合單、選擇權…）時回傳 null，不查詢。
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { brokerCapabilities } from '../lib/broker-capabilities';
import { exitLinesEnvironment, exitLinesKey, getExitLines, refreshExitLines, subscribeExitLines, type BrokerExitView, type ExitLinesTarget } from '../lib/broker-exit-lines';
import { useServerInfo } from '../lib/server-info-store';
import type { ContractBase } from '../lib/types/contract';
import type { Account } from '../lib/types/portfolio';

export interface ChartExitLines { view: BrokerExitView; futures: boolean; refresh: (() => void) | null }
const NO_ACCOUNT: BrokerExitView = { loading: false, result: null, error: null, at: null, skipped: '沒有可用的下單帳號' };
const NO_SERVER: BrokerExitView = { loading: false, result: null, error: '尚未取得富邦服務狀態', at: null };

export function useBrokerExitLines(contract: ContractBase, account: Account | undefined, isCombo: boolean): ChartExitLines | null {
    const info = useServerInfo();
    const caps = brokerCapabilities(info);
    const futures = contract.security_type === 'FUT';
    const supported = !isCombo && (futures || contract.security_type === 'STK');
    const applies = caps.brokerExits && caps.brokerWrites && supported;
    // 行情斷線時服務資訊會被清掉：之前在查的圖改標未知，不能無聲消失
    const wasShown = useRef(false);
    if (info) wasShown.current = caps.brokerExits && caps.brokerWrites;
    const lost = !info && wasShown.current && supported;
    const environment = exitLinesEnvironment(info);
    const code = contract.target_code || contract.code;
    const [type, broker, id] = [account?.account_type, account?.broker_id, account?.account_id];
    const target = useMemo<ExitLinesTarget | null>(() => applies && type && broker !== undefined && id !== undefined
        ? { environment, account: { account_type: type, broker_id: broker, account_id: id }, code } : null,
    [applies, environment, type, broker, id, code]);
    const key = target && exitLinesKey(target);
    const subscribe = useCallback((listener: () => void) => target ? subscribeExitLines(target, listener) : () => {}, [key]); // eslint-disable-line react-hooks/exhaustive-deps
    const view = useSyncExternalStore(subscribe, () => target ? getExitLines(target) : NO_ACCOUNT);
    return useMemo(() => lost ? { view: NO_SERVER, futures, refresh: null }
        : applies ? { view, futures, refresh: target && (() => refreshExitLines(target)) } : null, [lost, applies, view, futures, target]);
}
