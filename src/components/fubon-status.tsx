import { Button } from '@/components/ui/button';
import { useEffect, useState } from 'react';
import { fetchInfo, type ServerInfo } from '../lib/shioaji';
import { onStreamEvent } from '../lib/stream';
import { applyPushedFills, getTradingState, refreshTradingStateForModeChange, subscribeTradingState } from '../lib/trading-state';
import { brokerReportFollowUps, createFubonReconciler, createQueryRetry, isBrokerFill } from '../lib/fubon-reconcile';
import { onConditionFailedEvent, reportConditionFailures } from '../lib/condition-failure';
import { logoutFubonSession } from '../lib/fubon-session';
import * as styles from './fubon-status.css';
import { FubonModeSettings } from './fubon-mode-settings';
import { FubonCredentialSettings } from './fubon-credential-settings';
import { FubonCertificateNotice } from './fubon-certificate-notice';

export function FubonStatus() {
    const [info, setInfo] = useState<ServerInfo>();
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        let disposed = false;
        let timer: ReturnType<typeof setTimeout>;
        const load = async () => {
            try {
                const next = await fetchInfo();
                if (!disposed) { setInfo(next); setFailed(false); }
            } catch {
                if (!disposed) setFailed(true);
            } finally {
                if (!disposed) timer = setTimeout(load, 5000);
            }
        };
        void load();
        const reconcile = createFubonReconciler(refreshTradingStateForModeChange);
        const stop = onStreamEvent('fubon_reconcile_required', (raw) => {
            if (isBrokerFill(raw)) void applyPushedFills();
            reconcile.request(brokerReportFollowUps(raw));
        });
        const retry = createQueryRetry(() => {
            const state = getTradingState();
            if (state.loading) return 'loading';
            return (['orders', 'positions'] as const).some(key => state.queries[key].reasons.includes('query-failed'));
        }, () => reconcile.request());
        const stopRetry = subscribeTradingState(retry.check);
        retry.check();
        // 條件單觸發後被富邦拒絕：即時回報，加上委託清單補漏
        const stopFailed = onStreamEvent('fubon_condition_failed', onConditionFailedEvent);
        let lastTrades: ReturnType<typeof getTradingState>['trades'] | undefined;
        const checkTrades = () => {
            const { trades } = getTradingState();
            if (trades !== lastTrades) { lastTrades = trades; reportConditionFailures(trades); }
        };
        const stopTrades = subscribeTradingState(checkTrades);
        const firstCheck = setTimeout(checkTrades); // 等通知元件掛上，否則第一則不會跳出
        return () => { stopFailed(); stopTrades(); clearTimeout(firstCheck); disposed = true; clearTimeout(timer); retry.stop(); stopRetry(); reconcile.stop(); stop(); };
    }, []);
    const unavailable = failed || !info || info.broker !== 'fubon' || !info.connected;
    const label = unavailable ? (info?.error || '富邦服務尚未連線，請啟動 pnpm start')
        : info.mode === 'demo' ? '展示模式 · 合成行情／本機模擬委託，非市場資料'
        : info.mode === 'paper' ? '模擬模式 · 富邦真實行情／本機模擬委託，不送券商'
        : info.mode === 'sandbox' ? '富邦測試環境 · 共用測試帳戶／券商模擬委託，帳務僅供串接測試'
        : '正式交易 · 委託會送至富邦';
    return <div className={unavailable || info?.mode === 'live' ? styles.warning : styles.banner} role="status">
        <strong>Fubon Trading</strong>
        <span>{label}</span>
        <span>{['sandbox', 'paper'].includes(info?.mode ?? '') ? `${info?.mode === 'paper' ? 'Paper' : 'Sandbox'} 策略可由「自動交易」面板啟動 · 圖表括號單尚未支援` : '手動交易 · 自動停損停利尚未支援'}</span>
        {info?.mode !== 'demo' && info?.connected && <span>{info.session === 'auto' ? '盤別自動（依商品）' : info.session === 'afterhours' ? '夜盤' : '日盤'} · {info.market_connected ? '行情已連線' : '行情等待連線'}{info.error && ` · ${info.error}`}</span>}
        <FubonCertificateNotice instance={failed ? undefined : info?.instance_id} />
        <FubonModeSettings />
        <FubonCredentialSettings />
        <Button size="compact" variant="ghost" type="button" title="鎖定此工作階段，不會取消委託或平倉" onClick={() => { void logoutFubonSession(); }} >鎖定介面</Button>
        <a className={styles.link} href="https://github.com/chenghsj/fubon-trading" target="_blank" rel="noreferrer">專案與設定說明</a>
    </div>;
}
