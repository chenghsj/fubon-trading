// src/components/chart-ai-mtf-overview.tsx — AI 面板頂部「多週期總覽」：同商品各週期結論一次看，並可把各週期價位疊到圖上

import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Layers } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { levelPrice } from '../lib/chart-ai-levels';
import { biasText, buildMtfRows, mtfVerdict, plainLine, type MtfRow } from '../lib/chart-ai-mtf';
import {
    setActiveChartAiSource,
    triggerChartAiAnalysis,
    type ChartAiCachedEntry,
    type ChartAiSource,
} from '../lib/chart-ai-registry';
import * as styles from './chart-ai-mtf-overview.css';

export interface ChartAiMtfOverviewProps {
    sources: readonly ChartAiSource[];
    activeSource: ChartAiSource;
    cachedByKey: ReadonlyMap<string, ChartAiCachedEntry>;
    now?: number;
}

function formatAge(generatedAt: string | null, now: number): string {
    if (!generatedAt) return '';
    const at = Date.parse(generatedAt);
    if (!Number.isFinite(at)) return '';
    const minutes = Math.max(0, Math.round((now - at) / 60_000));
    if (minutes < 1) return '剛剛';
    if (minutes < 60) return `${minutes} 分前`;
    const hours = Math.round(minutes / 60);
    return hours < 24 ? `${hours} 小時前` : `${Math.round(hours / 24)} 天前`;
}

type RowLevel = NonNullable<MtfRow['support']>;

/** 區間只取靠近現價的那一端：支撐取上緣、壓力取下緣，窄面板才放得下。 */
function nearEdge(level: RowLevel, side: 'support' | 'resistance'): string {
    const edges = level.upper == null ? [level.price] : [level.price, level.upper];
    return edgeFormat.format(side === 'support' ? Math.max(...edges) : Math.min(...edges));
}

const edgeFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 8 });

function rowLevels(row: MtfRow): { short: string; full: string } {
    const parts = (fmt: (l: RowLevel, side: 'support' | 'resistance') => string) => [
        row.support ? `撐 ${fmt(row.support, 'support')}` : '',
        row.resistance ? `壓 ${fmt(row.resistance, 'resistance')}` : '',
    ].filter(Boolean).join(' ｜ ');
    return { short: parts(nearEdge), full: parts((l) => levelPrice(l)) };
}

/** 同商品開了兩個以上週期的 K 線圖時才顯示。 */
export function ChartAiMtfOverview({ sources, activeSource, cachedByKey, now: nowProp }: ChartAiMtfOverviewProps) {
    const [open, setOpen] = useState(true);
    const [message, setMessage] = useState('');
    const [tick, setTick] = useState(() => Date.now());
    useEffect(() => {
        if (nowProp !== undefined || !open) return;
        const timer = setInterval(() => setTick(Date.now()), 30_000);
        return () => clearInterval(timer);
    }, [nowProp, open]);
    const now = nowProp ?? tick;

    // 共用同一組畫線的圖才放在一起，價位疊加才會落在同一處
    const group = activeSource.levelGroup ?? activeSource.symbol;
    const siblings = useMemo(
        () => sources.filter((s) => (s.levelGroup ?? s.symbol) === group),
        [sources, group],
    );
    const sourceById = useMemo(() => new Map(siblings.map((s) => [s.id, s])), [siblings]);
    const rows = useMemo(() => buildMtfRows(siblings.map((s) => {
        const entry = cachedByKey.get(s.contextKey);
        return {
            sourceId: s.id,
            interval: s.interval,
            sessionMode: s.sessionMode,
            summary: entry?.result.summary ?? null,
            generatedAt: entry?.result.generated_at ?? null,
        };
    }), now), [siblings, cachedByKey, now]);

    if (rows.length < 2) return null;

    const verdict = mtfVerdict(rows);
    const showSession = new Set(rows.map((r) => r.sessionMode)).size > 1;
    const withLevels = rows.filter((r) => r.summary?.levels?.length && sourceById.get(r.sourceId)?.setAiLevels);
    const anyApplied = siblings.some((s) => s.hasAnyAiLevels ?? s.hasAiLevels);

    const applyAll = () => {
        let ok = 0;
        for (const row of withLevels) {
            if (sourceById.get(row.sourceId)?.setAiLevels?.(row.summary!.levels!)) ok += 1;
        }
        setMessage(ok === withLevels.length
            ? `已疊加 ${ok} 個週期的價位`
            : `${withLevels.length - ok} 個週期套用失敗，可到該週期的分析結果重新套用`);
    };
    const clearAll = () => {
        // 一次清掉整組畫線的 AI 價位，包括已關閉圖表留下的
        const cleared = activeSource.clearAllAiLevels
            ? activeSource.clearAllAiLevels()
            : rows.every((r) => sourceById.get(r.sourceId)?.setAiLevels?.(null) ?? true);
        setMessage(cleared ? '已清除各週期 AI 價位' : '清除失敗，請從畫線清單移除');
    };

    return (
        <section className={styles.root} aria-label="多週期總覽" data-testid="chart-ai-mtf-overview">
            <div className={styles.header}>
                <button type="button" className={styles.title} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
                    {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
                    多週期總覽
                </button>
                {open && withLevels.length > 0 && (
                    <Button size="compact" variant="outline" onClick={applyAll} title="把各週期分析出的價位一起畫到圖上">
                        <Layers size={12} aria-hidden /> 疊加價位
                    </Button>
                )}
                {open && anyApplied && (
                    <Button size="compact" variant="ghost" onClick={clearAll}>清除</Button>
                )}
            </div>
            {open && (
                <>
                    <div className={styles.table}>
                        {rows.map((row) => {
                            const active = row.sourceId === activeSource.id;
                            const bias = row.summary?.bias;
                            return (
                                <button
                                    key={row.sourceId}
                                    type="button"
                                    aria-current={active || undefined}
                                    className={styles.row[active ? 'active' : 'normal']}
                                    title={row.summary ? '切換到此週期的完整分析' : '分析此週期'}
                                    onClick={() => (row.summary
                                        ? setActiveChartAiSource(row.sourceId)
                                        : triggerChartAiAnalysis(row.sourceId))}
                                >
                                    <span className={styles.interval}>
                                        {active && <span className={styles.activeMark} aria-hidden>›</span>}
                                        {row.interval}{showSession && row.sessionMode === 'day' ? ' 日' : ''}
                                    </span>
                                    <span className={styles.chip[bias ?? 'none']}>{bias ? biasText[bias] : '—'}</span>
                                    {row.summary
                                        ? <span className={styles.levels} title={rowLevels(row).full || undefined}>{rowLevels(row).short}</span>
                                        : <span className={styles.levels}>尚未分析</span>}
                                    <span className={styles.age}>
                                        {row.summary
                                            ? <span className={row.stale ? styles.stale : undefined}>
                                                {formatAge(row.generatedAt, now)}{row.stale ? '・可能過時' : ''}
                                            </span>
                                            : '點擊分析'}
                                    </span>
                                    {row.summary && (
                                        <span className={styles.summary} title={plainLine(row.summary.direction)}>
                                            {plainLine(row.summary.direction)}
                                        </span>
                                    )}
                                </button>
                            );
                        })}
                    </div>
                    {verdict && <div className={styles.verdict} data-testid="chart-ai-mtf-verdict">→ {verdict}</div>}
                    {message && <div className={styles.message} role="status">{message}</div>}
                </>
            )}
        </section>
    );
}
