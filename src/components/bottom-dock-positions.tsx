import { Checkbox } from '@/components/ui/checkbox';
import { Table, TableHeader, TableRow, TableHead, TableBody, TableCell } from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { SelectControl, SelectOption } from '@/components/ui/select-control';
// src/components/bottom-dock-positions.tsx — 持倉 tab：響應式欄位、
// 分帳戶區段、批次市價平倉（arm-lock 防誤觸）

import { batchCloseNotices, closeNotices, closePosition, type CloseMode, type CloseOutcome } from '../lib/position-close';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useTradingLive } from '../hooks/use-stream';
import { ensureContract } from '../lib/contracts-cache';
import { maskMoney, usePrivacyMode, usePrivacyMoney } from '../lib/privacy';
import { useServerInfo, yesterdayQuantityNotice } from '../lib/server-info-store';
import { notify } from '../lib/trade';
import type { AccountedPosition } from '../lib/types/portfolio';
import { legRows, mergedRows, rowReturnPct, type PositionLeg, type PositionRow } from '../lib/position-rows';
import {
    fmtInt,
    fmtPrice,
    fmtSigned,
    fmtStockLots,
} from '../lib/utils/format';
import { vars } from '../theme.css';
import { Orb } from './orb';
import { AsyncStatus } from './async-status';
import * as panel from './panel.css';
import * as styles from './bottom-dock.css';
import {
    accountRefLabel,
    ArmLockButton,
    ConfirmButton,
    positionAccountRef,
    positionMarket,
    refKey,
    useMeasuredWidth,
    sizeClassOf,
    type AccountFallback,
    type MarketFilter,
    type SizeClass,
    type ViewMode,
} from './bottom-dock-shared';

type SortKey = 'code' | 'qty' | 'pnl' | 'ret' | 'value';
interface SortState { key: SortKey; dir: 'asc' | 'desc' }

// 代碼預設由小到大，數字欄預設由大到小
const firstDir = (k: SortKey): 'asc' | 'desc' => (k === 'code' ? 'asc' : 'desc');

/** 點表頭：第一下用預設方向，第二下反向，第三下回到預設排序 */
export function nextSort(cur: SortState | null, key: SortKey): SortState | null {
    if (!cur || cur.key !== key) return { key, dir: firstDir(key) };
    if (cur.dir === firstDir(key)) return { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' };
    return null;
}

function sortRows(rows: PositionRow[], sort: SortState | null): PositionRow[] {
    if (!sort) return rows;
    const val = (r: PositionRow): number | string => {
        switch (sort.key) {
            case 'code': return r.code;
            case 'qty': return r.quantity;
            case 'pnl': return r.pnl;
            case 'ret': return rowReturnPct(r);
            // 市值：last_price × quantity（期貨無乘數資訊，僅供同類相對排序）
            case 'value': return Math.abs(r.last_price * r.quantity);
        }
    };
    const sign = sort.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
        const x = val(a), y = val(b);
        return sign * (typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number));
    });
}

const NARROW_SORTS = ['value:desc', 'pnl:desc', 'code:asc'];
const SORT_LABELS: Record<SortKey, string> = { code: '代碼', qty: '數量', pnl: '損益', ret: '報酬率', value: '市值' };

interface PosGroup {
    key: string;
    label: string;
    rows: PositionRow[];
}

export function PositionsPane({
    positions,
    initialStatus,
    mode,
    market,
    scopeKey,
    fallback,
    onChanged,
    onSelectCode,
}: {
    positions: AccountedPosition[];
    initialStatus: 'loading' | 'failed' | 'ready';
    mode: ViewMode;
    market: MarketFilter;
    scopeKey: string; // '' = 全部帳戶
    fallback: AccountFallback;
    onChanged: () => void;
    onSelectCode: (code: string) => void;
}) {
    const { ref: measureRef, width } = useMeasuredWidth();
    const size = sizeClassOf(width);
    const live = useTradingLive();
    const yesterdayNotice = yesterdayQuantityNotice(useServerInfo());
    const priv = usePrivacyMode();
    const privMoney = usePrivacyMoney();
    const [armed, setArmed] = useState(false);
    const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
    const [busy, setBusy] = useState<{ done: number; total: number } | null>(
        null,
    );
    const [busyKey, setBusyKey] = useState<string | null>(null);
    const [sort, setSort] = useState<SortState | null>(null);
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

    // scope（帳戶範圍）＋市場篩選
    const filtered = useMemo(() => {
        return positions.filter((p) => {
            if (market !== 'all' && positionMarket(p) !== market) return false;
            if (scopeKey) {
                return refKey(positionAccountRef(p, fallback)) === scopeKey;
            }
            return true;
        });
    }, [positions, market, scopeKey, fallback]);

    // 合併：同商品同方向跨帳戶一列；分帳戶：每個帳戶的部位一列。
    // 兩種都先把同帳戶拆成多筆的同一部位併起來（平倉鎖以帳戶＋商品為單位）
    const rows = useMemo(
        () => (mode === 'grouped' ? legRows(filtered) : mergedRows(filtered)),
        [filtered, mode],
    );
    const sortedRows = useMemo(() => sortRows(rows, sort), [rows, sort]);

    const groups = useMemo<PosGroup[]>(() => {
        if (mode !== 'grouped') {
            return [{ key: '', label: '', rows: sortedRows }];
        }
        const map = new Map<string, PosGroup>();
        for (const r of sortedRows) {
            const leg = r.legs[0]!;
            const ref = positionAccountRef(leg, fallback);
            const key = refKey(ref) || `type-${positionMarket(leg)}`;
            let g = map.get(key);
            if (!g) {
                g = { key, label: accountRefLabel(ref, priv), rows: [] };
                map.set(key, g);
            }
            g.rows.push(r);
        }
        return [...map.values()];
    }, [sortedRows, mode, fallback, priv]);

    // 股名 joined from the contract cache
    const [names, setNames] = useState<Record<string, string>>({});
    const codesKey = filtered.map((p) => p.code).join(',');
    useEffect(() => {
        let alive = true;
        void Promise.allSettled(filtered.map((p) => ensureContract(p.code))).then(
            (rs) => {
                if (!alive) return;
                const next: Record<string, string> = {};
                for (const r of rs) {
                    if (r.status === 'fulfilled' && r.value.name) {
                        next[r.value.code] = r.value.name;
                    }
                }
                setNames(next);
            },
        );
        return () => {
            alive = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [codesKey]);

    // 帳戶範圍/市場篩選/檢視切換時清空選取 — 被篩掉的列不能以隱形選取殘留，
    // 切回原篩選時也不該突然「還原」一批已勾選的倉位
    useEffect(() => {
        setSelected(new Set());
    }, [scopeKey, market, mode]);

    // poll 更新後選取集合只保留仍存在的列
    const visibleKeys = useMemo(() => new Set(rows.map((r) => r.key)), [rows]);
    const selCount = [...selected].filter((k) => visibleKeys.has(k)).length;

    const toggleSelect = (r: PositionRow) => {
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(r.key)) next.delete(r.key);
            else next.add(r.key);
            return next;
        });
    };
    const allSelected = rows.length > 0 && selCount === rows.length;
    const toggleAll = () => {
        setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.key)));
    };

    // 捕捉列本身的帳戶；不得以目前選取帳戶補猜持倉歸屬。
    // 平／反／批次平倉 all go through the 平倉 module (CONTEXT.md「平倉」):
    // checks, the cross-window lock, 停損停利 ended first, restore when unfilled
    const closeLeg = async (p: PositionLeg, mode2: CloseMode): Promise<CloseOutcome> => {
        try {
            const contract = await ensureContract(p.code);
            // an unclear direction or a non-positive quantity gives 0: refused as 數量或方向不明
            const sign = p.direction === 'Buy' ? 1 : p.direction === 'Sell' ? -1 : 0;
            const net = p.quantity > 0 ? sign * p.quantity : 0;
            return await closePosition({ account: p.account, contract, net, cond: 'cond' in p ? p.cond : null }, mode2);
        } catch (e) {
            return { kind: 'refused', mode: mode2, code: p.code, reason: `商品資料讀取失敗，未送出委託：${e instanceof Error ? e.message : String(e)}` };
        }
    };

    // 逐帳戶送出（避免撞上游帳務 rate limit）；一筆不成不影響下一筆
    const closeLegs = async (legs: readonly PositionLeg[], mode2: CloseMode, onEach?: () => void) => {
        const outcomes: CloseOutcome[] = [];
        for (const leg of legs) {
            outcomes.push(await closeLeg(leg, mode2));
            onEach?.();
        }
        return outcomes;
    };

    // 平/反 are one-click market orders on the whole position — locked by
    // default like 閃電下單 (issue #1: 存股族一秒反向很可怕)
    const act = async (r: PositionRow, mode2: CloseMode) => {
        if (busyKey || busy) return;
        setBusyKey(r.key);
        try {
            const outcomes = await closeLegs(r.legs, mode2);
            const notices = outcomes.length === 1 || mode2 === 'reverse'
                ? outcomes.flatMap((o) => closeNotices(o))
                : batchCloseNotices(outcomes);
            for (const n of notices) notify(n);
            onChanged();
        } finally {
            setBusyKey(null);
        }
    };

    // 批次市價平倉：逐筆送出；最後彙總
    const runBatchClose = async () => {
        const legs = rows.filter((r) => selected.has(r.key)).flatMap((r) => r.legs);
        if (legs.length === 0 || busy || busyKey) return;
        setBusy({ done: 0, total: legs.length });
        const outcomes = await closeLegs(legs, 'close', () =>
            setBusy((b) => (b ? { done: b.done + 1, total: b.total } : b)));
        setBusy(null);
        setSelected(new Set());
        for (const n of batchCloseNotices(outcomes)) notify(n);
        onChanged();
    };

    const maxAbsPnl = Math.max(1, ...rows.map((r) => Math.abs(r.pnl)));

    const qtyText = (r: { stock: boolean; quantity: number }) =>
        maskMoney(r.stock ? fmtStockLots(r.quantity) : fmtInt(r.quantity), privMoney);

    // 跨帳戶合併的列：tooltip 逐帳戶列出口數與均價
    const rowTitle = (r: PositionRow) => {
        if (r.legs.length < 2) return '點擊連動圖表與下單面板';
        const lines = r.legs.map((leg) => {
            const ref = positionAccountRef(leg, fallback);
            return `${accountRefLabel(ref, priv)}  ${qtyText({ stock: r.stock, quantity: leg.quantity })} @ ${maskMoney(fmtPrice(leg.price), privMoney)}`;
        });
        return [`${r.legs.length} 個帳戶合計，平倉時逐帳戶送出`, ...lines].join('\n');
    };

    const legBadge = (r: PositionRow) =>
        r.legs.length > 1 ? (
            <span className={styles.legBadge}>{r.legs.length} 戶</span>
        ) : null;

    const selectionCell = (r: PositionRow) => (
        <Checkbox
            className={styles.chk}
            disabled={!armed || busy !== null}
            checked={selected.has(r.key)}
            onClick={(e) => e.stopPropagation()}
            onCheckedChange={() => toggleSelect(r)}
            title={armed ? '選取加入批次平倉' : '平倉已鎖定 — 點上方鎖頭解鎖'}
        />
    );

    const sortHead = (k: SortKey, label: string, style?: CSSProperties) => (
        <TableHead
            className={`${styles.th} ${styles.sortTh}`}
            style={style}
            aria-sort={sort?.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
        >
            <button type='button' className={styles.sortBtn} title='點擊排序' onClick={() => setSort((cur) => nextSort(cur, k))}>
                {label}
                {sort?.key === k && (
                    <span className={styles.sortMark}>{sort.dir === 'asc' ? '▲' : '▼'}</span>
                )}
            </button>
        </TableHead>
    );

    const rowActions = (r: PositionRow) => (
        <>
            <Button size="compact" variant="outline"
                className={styles.cancelBtn}
                disabled={busyKey === r.key || busy !== null || !live || !armed}
                title={!live
                    ? '行情或交易狀態未連線，暫停下單'
                    : !armed
                      ? '已鎖定 — 點上方鎖頭解鎖平/反'
                      : r.legs.length > 1 ? `市價沖銷此倉位（${r.legs.length} 個帳戶逐一送出）` : '市價沖銷此倉位'}
                onClick={(e) => {
                    e.stopPropagation();
                    void act(r, 'close');
                }}
            >
                平
            </Button>{' '}
            <Button size="compact" variant="outline"
                className={styles.cancelBtn}
                disabled={busyKey === r.key || busy !== null || !live || !armed || r.legs.length > 1}
                title={r.legs.length > 1
                    ? `跨 ${r.legs.length} 個帳戶的合併列不能一鍵反手 — 請切到「分帳戶」逐帳戶操作`
                    : !live
                    ? '行情或交易狀態未連線，暫停下單'
                    : !armed
                      ? '已鎖定 — 點上方鎖頭解鎖平/反'
                      : '同帳戶市價反向兩倍（翻倉）'}
                onClick={(e) => {
                    e.stopPropagation();
                    void act(r, 'reverse');
                }}
            >
                反
            </Button>
        </>
    );

    const renderTable = (list: PositionRow[], sz: SizeClass) => (
        <Table containerClassName="contents" className={styles.table}>
            <TableHeader>
                <TableRow>
                    <TableHead className={styles.th} style={{ width: '1.4rem' }}>
                        <Checkbox
                            className={styles.chk}
                            disabled={!armed || busy !== null}
                            checked={allSelected}
                            onCheckedChange={toggleAll}
                            title='全選（批次平倉）'
                        />
                    </TableHead>
                    {sortHead('code', '代碼')}
                    {sz === 'wide' && <TableHead className={styles.th}>名稱</TableHead>}
                    <TableHead className={styles.th}>方向</TableHead>
                    {sortHead('qty', '數量')}
                    {sz === 'wide' && <TableHead className={styles.th}>昨餘</TableHead>}
                    <TableHead className={styles.th}>均價</TableHead>
                    <TableHead className={styles.th}>現價</TableHead>
                    {sortHead('pnl', '損益')}
                    {sortHead('ret', '報酬率')}
                    {sz === 'wide' && (
                        <TableHead className={styles.th} style={{ width: '16%' }}>
                            損益分布
                        </TableHead>
                    )}
                    {sz === 'wide' && <TableHead className={styles.th}>操作</TableHead>}
                </TableRow>
            </TableHeader>
            <TableBody>
                {list.map((r) => {
                    const dir = r.pnl > 0 ? 'up' : r.pnl < 0 ? 'down' : 'flat';
                    const retPct = rowReturnPct(r);
                    return (
                        <TableRow
                            key={r.key}
                            className={styles.clickableRow}
                            onClick={() => onSelectCode(r.code)}
                            title={rowTitle(r)}
                        >
                            <TableCell
                                className={styles.td}
                                onClick={(e) => e.stopPropagation()}
                            >
                                {selectionCell(r)}
                            </TableCell>
                            <TableCell className={styles.td}>
                                {r.code}
                                {legBadge(r)}
                            </TableCell>
                            {sz === 'wide' && (
                                <TableCell className={styles.td}>
                                    {names[r.code] ?? ''}
                                </TableCell>
                            )}
                            <TableCell
                                className={`${styles.td} ${panel.dirText[r.direction === 'Buy' ? 'up' : 'down']}`}
                            >
                                {sz === 'wide'
                                    ? r.direction === 'Buy'
                                        ? '多 LONG'
                                        : '空 SHORT'
                                    : r.direction === 'Buy'
                                      ? '多'
                                      : '空'}
                            </TableCell>
                            <TableCell className={`${styles.td} ${styles.qtyCell}`}>
                                {qtyText(r)}
                            </TableCell>
                            {sz === 'wide' && (
                                <TableCell className={`${styles.td} ${styles.qtyCell}`} title={r.stock ? yesterdayNotice ?? undefined : undefined}>
                                    {r.stock
                                        ? yesterdayNotice ? '待確認' : maskMoney(
                                              fmtStockLots(r.yd_quantity ?? 0),
                                              privMoney,
                                          )
                                        : '—'}
                                </TableCell>
                            )}
                            <TableCell className={styles.td}>
                                {maskMoney(fmtPrice(r.price), privMoney)}
                            </TableCell>
                            <TableCell className={styles.td}>
                                {fmtPrice(r.last_price)}
                            </TableCell>
                            <TableCell className={`${styles.td} ${panel.dirText[dir]}`}>
                                {maskMoney(fmtSigned(r.pnl, 0), privMoney)}
                            </TableCell>
                            <TableCell className={`${styles.td} ${panel.dirText[dir]}`}>
                                {retPct > 0 ? '+' : ''}
                                {retPct.toFixed(2)}%
                            </TableCell>
                            {sz === 'wide' && (
                                <TableCell className={styles.td}>
                                    <div className={styles.pnlBar}>
                                        <div
                                            className={styles.pnlFill}
                                            style={{
                                                left: r.pnl >= 0 ? '50%' : undefined,
                                                right: r.pnl < 0 ? '50%' : undefined,
                                                width: `${(Math.abs(r.pnl) / maxAbsPnl) * 50}%`,
                                                background: r.pnl >= 0 ? vars.color.up : vars.color.down,
                                            }}
                                        />
                                    </div>
                                </TableCell>
                            )}
                            {sz === 'wide' && (
                                <TableCell className={styles.td}>
                                    {rowActions(r)}
                                </TableCell>
                            )}
                        </TableRow>
                    );
                })}
            </TableBody>
        </Table>
    );

    // 窄版：兩行卡片式 row（代碼＋方向＋量 / 現價均價疊排＋損益率）
    const renderCards = (list: PositionRow[]) => (
        <div>
            {list.map((r) => {
                const dir = r.pnl > 0 ? 'up' : r.pnl < 0 ? 'down' : 'flat';
                const retPct = rowReturnPct(r);
                return (
                    <div
                        key={r.key}
                        className={styles.cardRow}
                        onClick={() => onSelectCode(r.code)}
                        title={rowTitle(r)}
                    >
                        <div className={styles.cardLine}>
                            <span onClick={(e) => e.stopPropagation()}>
                                {selectionCell(r)}
                            </span>
                            <span className={styles.cardCode}>{r.code}</span>
                            {legBadge(r)}
                            <span className={styles.cardName}>
                                {names[r.code] ?? ''}
                            </span>
                            <span className={styles.dirBadge[r.direction === 'Buy' ? 'up' : 'down']}>
                                {r.direction === 'Buy' ? '多' : '空'}
                            </span>
                            <span className={styles.cardSpacer} />
                            <span className={styles.qtyCell}>{qtyText(r)}</span>
                        </div>
                        <div className={styles.cardLine}>
                            <span className={styles.priceStack}>
                                <span>
                                    <span className={styles.priceStackLabel}>現</span>
                                    {fmtPrice(r.last_price)}
                                </span>
                                <span>
                                    <span className={styles.priceStackLabel}>均</span>
                                    {maskMoney(fmtPrice(r.price), privMoney)}
                                </span>
                            </span>
                            <span className={styles.cardSpacer} />
                            <span className={panel.dirText[dir]}>
                                {maskMoney(fmtSigned(r.pnl, 0), privMoney)}{' '}
                                <span className={styles.sumSub}>
                                    ({retPct > 0 ? '+' : ''}
                                    {retPct.toFixed(2)}%)
                                </span>
                            </span>
                        </div>
                    </div>
                );
            })}
        </div>
    );

    const renderRows = (list: PositionRow[]) =>
        size === 'narrow' ? renderCards(list) : renderTable(list, size);

    const groupSubtotal = (g: PosGroup) => {
        const pnl = g.rows.reduce((s, r) => s + r.pnl, 0);
        const stockRows = g.rows.filter((r) => r.stock);
        const stockValue = stockRows.reduce(
            (s, r) => s + (r.direction === 'Sell' ? -1 : 1) * r.last_price * r.quantity,
            0,
        );
        return { pnl, stockValue, hasStock: stockRows.length > 0 };
    };

    // 平倉操作列：放在表格上方，鎖頭、勾選數與平倉鈕在同一個視線範圍
    const actionBar = rows.length > 0 && (
        <div className={styles.actionBar}>
            <ArmLockButton
                armed={armed}
                onToggle={() => setArmed((v) => !v)}
                hint='平/反與批次平倉'
                label={armed ? ' 已解鎖' : ' 平倉鎖定'}
            />
            {size === 'narrow' && (
                <Checkbox
                    className={styles.chk}
                    disabled={!armed || busy !== null}
                    checked={allSelected}
                    onCheckedChange={toggleAll}
                    title='全選（批次平倉）'
                />
            )}
            {armed && (
                <span>
                    已選 <span className={styles.batchCount}>{selCount}</span> 筆 · 市價
                </span>
            )}
            {busy ? (
                <span className={styles.busyRow}>
                    <Orb size={12} variant='ring' />
                    平倉中 {busy.done}/{busy.total}
                </span>
            ) : armed && (
                <ConfirmButton
                    label={selCount > 0 ? `平倉 ${selCount} 筆` : '平倉'}
                    confirmLabel={`確認市價平倉 ${selCount} 筆？`}
                    disabled={selCount === 0 || !live || busyKey !== null}
                    title={!live
                        ? '行情或交易狀態未連線，暫停下單'
                        : selCount === 0 ? '先勾選要平倉的部位' : `以市價沖銷已選 ${selCount} 筆持倉`}
                    onConfirm={() => void runBatchClose()}
                />
            )}
            <span className={styles.batchSpacer} />
            {size === 'narrow' && (
                <SelectControl
                    className={styles.accountSelect}
                    title='排序'
                    value={sort ? `${sort.key}:${sort.dir}` : 'default'}
                    onValueChange={(v) => {
                        if (v === 'default') return setSort(null);
                        const [key, dir] = v.split(':') as [SortKey, 'asc' | 'desc'];
                        setSort({ key, dir });
                    }}
                >
                    <SelectOption value='default'>預設排序</SelectOption>
                    <SelectOption value='value:desc'>市值</SelectOption>
                    <SelectOption value='pnl:desc'>損益</SelectOption>
                    <SelectOption value='code:asc'>代碼</SelectOption>
                    {sort && !NARROW_SORTS.includes(`${sort.key}:${sort.dir}`) && (
                        <SelectOption value={`${sort.key}:${sort.dir}`}>
                            {SORT_LABELS[sort.key]}{sort.dir === 'asc' ? '↑' : '↓'}
                        </SelectOption>
                    )}
                </SelectControl>
            )}
        </div>
    );

    return (
        <div className={styles.dockBody} ref={measureRef}>
            {actionBar}
            <div className={styles.paneScroll}>
                {rows.length === 0 && initialStatus === 'loading' ? (
                    <div className={styles.emptyState}>
                        <AsyncStatus phase='loading' text='載入持倉…' />
                    </div>
                ) : rows.length === 0 && initialStatus === 'failed' ? (
                    <div className={styles.emptyState}>
                        <AsyncStatus phase='error' text='持倉尚未確認，請更新' />
                    </div>
                ) : rows.length === 0 ? (
                    <div className={styles.emptyState}>
                        <AsyncStatus phase='empty' text='NO OPEN POSITIONS · 無持倉' />
                    </div>
                ) : mode === 'grouped' ? (
                    groups.map((g) => {
                        const sub = groupSubtotal(g);
                        const dir = sub.pnl > 0 ? 'up' : sub.pnl < 0 ? 'down' : 'flat';
                        const isCollapsed = collapsed.has(g.key);
                        return (
                            <div key={g.key}>
                                <Button size="compact" variant="ghost"
                                    className={styles.groupHeader}
                                    onClick={() =>
                                        setCollapsed((prev) => {
                                            const next = new Set(prev);
                                            if (next.has(g.key)) next.delete(g.key);
                                            else next.add(g.key);
                                            return next;
                                        })
                                    }
                                >
                                    {isCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                                    <span className={styles.groupTitle}>{g.label}</span>
                                    <span className={styles.groupStat}>{g.rows.length} 筆</span>
                                    {sub.hasStock && (
                                        <span className={styles.groupStat}>
                                            市值 {maskMoney(fmtInt(Math.round(sub.stockValue)), privMoney)}
                                        </span>
                                    )}
                                    <span className={panel.dirText[dir]}>
                                        {maskMoney(fmtSigned(sub.pnl, 0), privMoney)}
                                    </span>
                                    <span className={styles.groupSpacer} />
                                </Button>
                                {!isCollapsed && renderRows(g.rows)}
                            </div>
                        );
                    })
                ) : (
                    renderRows(sortedRows)
                )}
            </div>
        </div>
    );
}
