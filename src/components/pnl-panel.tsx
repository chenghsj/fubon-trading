import { canTrade } from '../lib/account-tradable';
import { RefreshButton } from './refresh-button';
// src/components/pnl-panel.tsx — realized P&L analytics (30 days)

import { useCallback, useState } from 'react';
import { useQuery } from '../hooks/use-query';
import { useAccounts } from '../lib/account-store';
import { apiPost } from '../lib/api';
import { createAccountQuery } from '../lib/account-query';
import type { Account } from '../lib/types/portfolio';
import { maskMoney, usePrivacyMoney } from '../lib/privacy';
import { fmtMoney, fmtSigned } from '../lib/utils/format';
import { dateStrOffset } from '../lib/utils/kbars';
import * as dock from './bottom-dock.css';
import * as panel from './panel.css';
import * as styles from './pnl-panel.css';
import * as api from './fubon-api-panel.css';
import { AsyncStatus } from './async-status';
import { useServerInfo } from '../lib/server-info-store';
import { brokerCapabilities } from '../lib/broker-capabilities';

interface PnlRow {
    date: string;
    pnl: number;
}

/** 損益查詢區間（YYYY-MM-DD，含頭尾）。 */
export type PnlRange = { start: string; end: string };

async function fetchPnl(accounts: Account[], range: PnlRange): Promise<PnlRow[]> {
    const query = createAccountQuery();
    const rows: PnlRow[] = [];
    for (const account of accounts) {
        const result = await query.read(account.account_type as 'S' | 'F', account, current => apiPost<PnlRow[]>('/api/v1/portfolio/profit_loss', {
            begin_date: range.start, end_date: range.end,
            account_type: current.account_type, broker_id: current.broker_id,
            account_id: current.account_id, ...(current.account_type === 'S' ? { unit: 'Common' } : {}),
        }, { beforeDispatch: query.assertCurrent }));
        rows.push(...result);
    }
    return rows.map(r => {
        if (typeof r.date !== 'string' || r.pnl === null || r.pnl === undefined || !Number.isFinite(Number(r.pnl))) {
            throw new Error('損益來源缺少有效日期或金額，未將未知資料補成零');
        }
        return { date: r.date, pnl: Number(r.pnl) };
    }).sort((a, b) => a.date.localeCompare(b.date));
}

function EquityCurve({ rows }: { rows: PnlRow[] }) {
    if (rows.length < 2) return null;
    // cumulative by trade order
    const cum: number[] = [];
    let acc = 0;
    for (const r of rows) {
        acc += r.pnl;
        cum.push(acc);
    }
    const w = 100;
    const h = 36;
    const min = Math.min(0, ...cum);
    const max = Math.max(0, ...cum);
    const span = max - min || 1;
    const pts = cum
        .map(
            (v, i) =>
                `${((i / (cum.length - 1)) * w).toFixed(2)},${(h - ((v - min) / span) * h).toFixed(2)}`,
        )
        .join(' ');
    const zeroY = h - ((0 - min) / span) * h;
    const last = cum[cum.length - 1] ?? 0;
    return (
        <svg
            viewBox={`0 0 ${w} ${h}`}
            preserveAspectRatio='none'
            className={styles.curve}
        >
            <line
                x1='0'
                y1={zeroY}
                x2={w}
                y2={zeroY}
                className={styles.zeroLine}
            />
            <polyline
                points={pts}
                fill='none'
                strokeWidth='1.5'
                className={last >= 0 ? styles.curveUp : styles.curveDown}
            />
        </svg>
    );
}

/**
 * 已實現損益。range／onRange 由外層控制時（底部面板）與券商損益項目共用
 * 同一組日期；未傳時自己保存；沒選的一端用當天。market 只查該市場的帳戶。
 */
export function PnlPanel({ range: rangeProp, onRange, market = 'all' }: {
    /** 沒填的一端用當天（每次算，App 跨日開著也不會停在舊日期） */
    range?: Partial<PnlRange>;
    onRange?: (range: PnlRange) => void;
    market?: 'all' | 'S' | 'F';
} = {}) {
    const ledger = brokerCapabilities(useServerInfo()).accountLedger;
    const { accounts } = useAccounts();
    const privMoney = usePrivacyMoney();
    const [ownRange, setOwnRange] = useState<Partial<PnlRange>>({});
    const picked = rangeProp ?? ownRange;
    const today = dateStrOffset(0);
    const range: PnlRange = { start: picked.start ?? today, end: picked.end ?? today };
    const setRange = (patch: Partial<PnlRange>) => {
        const next = { ...range, ...patch };
        if (onRange) onRange(next); else setOwnRange(next);
    };
    const rangeValid = !!range.start && !!range.end && range.start <= range.end;
    const tradable = accounts.filter(a => canTrade(a) && ['S', 'F'].includes(a.account_type)
        && (market === 'all' || a.account_type === market));
    const key = tradable.map(a => `${a.account_type}:${a.broker_id}:${a.account_id}`).join(',');
    const { data, error, loading, refresh } = useQuery<PnlRow[]>(
        useCallback(() => fetchPnl(tradable, range), [key, range.start, range.end]),
        `pnl:${range.start}:${range.end}:${key}`, tradable.length > 0 && rangeValid, tradable,
    );
    // 查詢列和同一個分頁群組裡的富邦查詢面板（期權配對損益、平倉紀錄）用同一套欄位樣式
    const controls = <div className={styles.rangeBar}>
        <div className={api.fields}>
            <label className={api.label}>開始日期<input type='date' className={api.input} value={range.start} max={range.end || undefined} onChange={e => setRange({ start: e.target.value })} /></label>
            <label className={api.label}>結束日期<input type='date' className={api.input} value={range.end} min={range.start || undefined} onChange={e => setRange({ end: e.target.value })} /></label>
        </div>
        <div className={styles.rangeMeta}>
            <div className={styles.rangeNotes}>
                {!rangeValid && <span role='status'>開始日期不能晚於結束日期</span>}
                {ledger !== 'broker-api' && <span className={api.muted}>{ledger === 'local-sim'
                    ? '本機平均成本平倉損益；未設定費稅的商品不含完整費稅'
                    : '僅涵蓋券商目前回傳的紀錄，未保證完整歷史區間'}</span>}
                {error && <span role="status">查詢失敗，保留上次資料：{error}</span>}
            </div>
            <RefreshButton label="更新已實現損益" loading={loading} disabled={tradable.length === 0 || !rangeValid} onClick={() => void refresh()} />
        </div>
    </div>;
    const rows = data ?? [];
    const total = rows.reduce((s, r) => s + r.pnl, 0);
    const wins = rows.filter((r) => r.pnl > 0);
    const losses = rows.filter((r) => r.pnl < 0);
    const winRate = rows.length
        ? (wins.length / rows.length) * 100
        : 0;
    const avgWin = wins.length
        ? wins.reduce((s, r) => s + r.pnl, 0) / wins.length
        : 0;
    const avgLoss = losses.length
        ? losses.reduce((s, r) => s + r.pnl, 0) / losses.length
        : 0;

    if (rows.length === 0) {
        return (
            <div className={panel.panelBody}>{controls}<div className={dock.emptyState}>
                <AsyncStatus
                    phase={loading && !data ? 'loading' : error && !data ? 'error' : data ? 'empty' : 'idle'}
                    text={loading && !data ? '載入已實現損益…' : error && !data ? '損益資料無法取得' : data ? '此區間無已實現損益' : '尚無帳戶資料'}
                />
            </div></div>
        );
    }

    const dir = total > 0 ? 'up' : total < 0 ? 'down' : 'flat';
    return (
        <div className={panel.panelBody}>{controls}
            <div className={styles.summary}>
                <div className={styles.bigStat}>
                    <span className={styles.bigLabel}>{range.start}～{range.end} 已實現損益</span>
                    <span
                        className={`${styles.bigValue} ${panel.dirText[dir]}`}
                    >
                        {maskMoney(fmtSigned(total, 0), privMoney)}
                    </span>
                </div>
                <EquityCurve rows={rows} />
            </div>
            <div className={dock.accountGrid}>
                <div className={dock.statCard}>
                    <span className={dock.statCardLabel}>筆數 / 勝率</span>
                    <span className={dock.statCardValue}>
                        {rows.length} 筆 · {winRate.toFixed(0)}%
                    </span>
                </div>
                <div className={dock.statCard}>
                    <span className={dock.statCardLabel}>平均獲利</span>
                    <span
                        className={`${dock.statCardValue} ${panel.dirText.up}`}
                    >
                        {maskMoney(fmtMoney(Math.round(avgWin)), privMoney)}
                    </span>
                </div>
                <div className={dock.statCard}>
                    <span className={dock.statCardLabel}>平均虧損</span>
                    <span
                        className={`${dock.statCardValue} ${panel.dirText.down}`}
                    >
                        {maskMoney(fmtMoney(Math.round(avgLoss)), privMoney)}
                    </span>
                </div>
                <div className={dock.statCard}>
                    <span className={dock.statCardLabel}>賺賠比</span>
                    <span className={dock.statCardValue}>
                        {avgLoss !== 0
                            ? Math.abs(avgWin / avgLoss).toFixed(2)
                            : '—'}
                    </span>
                </div>
            </div>
        </div>
    );
}
