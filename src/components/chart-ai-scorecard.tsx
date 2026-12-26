import { useEffect, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
    fetchChartAnalysisScorecard,
    formatFibPrice,
    formatR,
    formatRecordTimestamp,
    formatShare,
    getChartAiFocusLabel,
    type ChartAiOutcomeSide,
    type ChartAiScorecardBase,
    type ChartAiScorecardItem,
    type ChartAiScorecardResponse,
    type ChartAiScorecardStats,
} from '../lib/chart-ai';
import * as styles from './chart-ai-dialog.css';
import * as s from './chart-ai-scorecard.css';

/** Records graded per request; the backend keeps finished grades, so repeats are cheap. */
export const SCORECARD_LIMIT = 300;
/** Below this many graded trades the totals mostly show luck. */
export const SCORECARD_MIN_SAMPLE = 30;
/** A scorecard loaded this recently is shown again without asking the server. */
export const SCORECARD_FRESH_MS = 60_000;
/** Entry days needed before the gap to random entries gets a verdict; fewer cannot say how days differ. */
export const SCORECARD_MIN_DAYS = 10;

/** The last loaded scorecard, kept by the history view so returning from a record is instant. */
export interface ChartAiScorecardCache {
    symbol?: string;
    reloadTick: number;
    loadedAt: number;
    response: ChartAiScorecardResponse;
}

const RESULT_LABEL: Record<ChartAiOutcomeSide['result'], string> = {
    target: '目標先到',
    stop: '停損先到',
    open: '都沒到',
    pending: '進行中',
    skip: '不評',
    no_fill: '未進場',
};

function toneOf(value: number | null | undefined): string {
    if (value === null || value === undefined || value === 0) return s.tone.flat;
    return value > 0 ? s.tone.up : s.tone.down;
}

interface StatsRowData {
    label: string;
    stats: ChartAiScorecardStats;
}

/** The baseline may cover fewer sides than the row, so its tooltip names both shares for the same sides. */
function baselineTitle(base: ChartAiScorecardBase): string {
    return `有對照的 ${base.n} 筆：目標率 ${formatShare(base.target, base.n)}，隨機進場 ${formatShare(base.expected, base.n)}`;
}

/** A gap between two shares in signed percentage points, e.g. +19, −4, 0. */
function points(gap: number): string {
    const value = Math.round(Math.abs(gap) * 100);
    const sign = value === 0 ? '' : gap > 0 ? '+' : '−';
    return `${sign}${value}`;
}

/** Entry days it takes before the error can be trusted: more when walks run into later days and overlap. */
function daysNeeded(base: ChartAiScorecardBase): number {
    return Math.ceil(SCORECARD_MIN_DAYS * Math.max(1, base.span || 1));
}

function verdictOf(base: ChartAiScorecardBase): string {
    if (base.excess_se === null) return '這些分析都在同一天進場，沒辦法估計誤差，先別下結論。';
    const needed = daysNeeded(base);
    if (base.days < needed) {
        return needed > SCORECARD_MIN_DAYS
            ? `進場日只有 ${base.days} 天；這一組有些判讀一筆會走到之後的交易日、彼此重疊，至少要 ${needed} 天才估得準誤差，先別下結論。`
            : `進場日只有 ${base.days} 天，誤差估不準，先別下結論。`;
    }
    // A gap past its error over a handful of trades is still mostly luck, as the hint below the table says.
    if (base.n < SCORECARD_MIN_SAMPLE) return `有對照的只有 ${base.n} 筆，少於 ${SCORECARD_MIN_SAMPLE} 筆，先別下結論。`;
    if (Math.abs(base.excess) <= 2 * base.excess_se) return '相差不到誤差的兩倍，還分不出是判讀有用還是運氣。';
    if (base.excess < 0) return '相差超過誤差的兩倍，比隨機進場差。';
    // Random entries go both ways, so in a one-sided market any call with the trend beats them.
    return '相差超過誤差的兩倍，比隨機進場好，不太像運氣；但行情單邊時順勢那一邊也會這樣，請對照上面「全部做多」「全部做空」兩列。';
}

/** The favoured side against random entries, with how far the gap is from luck. */
function BaselineNote({ base }: { base: ChartAiScorecardBase }) {
    return (
        <div className={s.note} data-testid="chart-ai-scorecard-baseline">
            {`照判讀方向有對照的 ${base.n} 筆（${base.days} 個進場日），目標率 ${formatShare(base.target, base.n)}；`}
            {`同樣的停損與目標距離，在前幾週同一時段隨機進場、多空各一次是 ${formatShare(base.expected, base.n)}（平均 ${formatR(base.avg_r)}），`}
            {`相差 ${points(base.excess)} 個百分點`}
            {base.excess_se === null ? '。' : `（誤差 ±${Math.round(base.excess_se * 100)}）。`}
            {verdictOf(base)}
        </div>
    );
}

function StatsTable({ caption, rows }: { caption: string; rows: StatsRowData[] }) {
    return (
        <div className={s.tableWrap}>
            <table className={s.table} aria-label={caption}>
                <thead>
                    <tr>
                        <th className={s.headCell} scope="col">{caption}</th>
                        <th className={s.headCell} scope="col">筆數</th>
                        <th className={s.headCell} scope="col" title="平均每筆賺賠幾個 R">平均 R</th>
                        <th className={s.headCell} scope="col" title="目標先到的比例">目標率</th>
                        <th className={s.headCell} scope="col" title="同樣的停損與目標距離，在前幾週同一時段隨機進場、多空各一次的目標率">
                            隨機對照
                        </th>
                        <th className={s.headCell} scope="col" title="目標先到的筆數">目標</th>
                        <th className={s.headCell} scope="col" title="停損先到的筆數">停損</th>
                        <th className={s.headCell} scope="col" title="都沒到、以最後一根收盤計的筆數">未到</th>
                    </tr>
                </thead>
                <tbody>
                    {rows.map(({ label, stats }) => (
                        <tr key={label}>
                            <th className={s.labelCell} scope="row">{label}</th>
                            <td className={s.cell}>{stats.n}</td>
                            <td className={cn(s.cell, toneOf(stats.avg_r))}>{formatR(stats.avg_r)}</td>
                            <td className={s.cell}>{formatShare(stats.target, stats.n)}</td>
                            <td className={s.cell} title={stats.base ? baselineTitle(stats.base) : undefined}>
                                {stats.base ? formatShare(stats.base.expected, stats.base.n) : '—'}
                                {/* Some sides have no baseline: the share is for fewer than the row holds. */}
                                {stats.base && stats.base.n < stats.n && (
                                    <span className={s.cellNote}>{` ${stats.base.n} 筆`}</span>
                                )}
                            </td>
                            <td className={s.cell}>{stats.target}</td>
                            <td className={s.cell}>{stats.stop}</td>
                            <td className={s.cell}>{stats.open}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

/** What a side shows in place of a result: one not graded, or a plan whose entry price never traded. */
function sideText(side: ChartAiOutcomeSide): string {
    if (side.result === 'skip') return `不評（${side.reason ?? '缺價位'}）`;
    if (side.result === 'no_fill') return side.reason ? `未進場（${side.reason}）` : '未進場';
    // A plan that is still waiting for its price has no entry time yet.
    if (side.result === 'pending' && side.how === 'plan' && !side.entry_time) return '等進場價';
    return RESULT_LABEL[side.result];
}

function SideResult({ label, side }: { label: string; side: ChartAiOutcomeSide }) {
    const graded = side.result !== 'skip' && side.result !== 'no_fill';
    const base = graded ? side.base : null;
    const planned = side.how === 'plan' && typeof side.entry === 'number';
    return (
        <span>
            <span className={s.sideLabel}>{label}</span>
            {planned && (
                <span className={s.muted} title={side.entry_time ? '照計畫的進場價進場' : '計畫的進場價'}>
                    {`${formatFibPrice(side.entry as number)} `}
                </span>
            )}
            <span className={graded ? undefined : s.muted}>{sideText(side)}</span>
            {graded && side.r !== null && <span className={toneOf(side.r)}> {formatR(side.r)}</span>}
            {base && (
                <span
                    className={s.muted}
                    title={`同樣的停損與目標距離，在前幾週同一時段隨機進場、多空各一次，共 ${base.n} 次：目標先到 ${formatShare(base.target, base.n)}、停損先到 ${formatShare(base.stop, base.n)}、都沒到 ${formatShare(base.open, base.n)}，平均 ${formatR(base.avg_r)}`}
                >
                    {` 隨機對照 ${formatShare(base.target, base.n)}`}
                </span>
            )}
        </span>
    );
}

function ScorecardItem({ item, onOpen }: { item: ChartAiScorecardItem; onOpen: (id: string) => void }) {
    const tone = item.bias === 'bullish' ? 'bull' : item.bias === 'bearish' ? 'bear' : 'neutral';
    const statusPrefix = item.status === 'pending' ? '待評分' : '不評分';
    return (
        <div className={styles.historyCard} data-testid="chart-ai-scorecard-item">
            <button type="button" className={styles.historyCardMain} onClick={() => onOpen(item.id)}>
                <div className={styles.historyCardTop}>
                    <span className={styles.briefDot[tone]} aria-hidden />
                    <span className={styles.historySymbol}>
                        {item.symbol}{item.name ? ` ${item.name}` : ''}
                    </span>
                    <span className={styles.contextBadge}>{item.interval}</span>
                    <span className={styles.contextBadge}>{getChartAiFocusLabel(item.focus)}</span>
                    {item.provider_label && <span className={styles.contextBadge}>{item.provider_label}</span>}
                    <span className={styles.historyTime}>
                        {formatRecordTimestamp(item.generated_at || item.created_at)}
                    </span>
                </div>
                {item.entry === null ? (
                    <div className={cn(s.sideLine, s.muted)}>{statusPrefix}：{item.reason ?? '—'}</div>
                ) : (
                    <>
                        <div className={s.sideLine}>
                            <span>
                                {/* A planned side is entered at its own price, shown beside it. */}
                                <span className={s.sideLabel}>
                                    {item.long.how === 'plan' || item.short.how === 'plan' ? '分析時' : '進場'}
                                </span>
                                {formatFibPrice(item.entry)}
                            </span>
                            <SideResult label="做多" side={item.long} />
                            <SideResult label="做空" side={item.short} />
                        </div>
                        {item.reason && <div className={cn(s.sideLine, s.muted)}>{item.reason}</div>}
                    </>
                )}
            </button>
        </div>
    );
}

export interface ChartAiScorecardProps {
    active: boolean;
    /** Only this symbol's records; all records when absent. */
    symbol?: string;
    /** Bump to grade again, e.g. from the history refresh button. */
    reloadTick: number;
    onOpenRecord: (id: string) => void;
    /** The last loaded scorecard; shown at once when it matches the scope and refresh count. */
    cache?: ChartAiScorecardCache | null;
    onLoaded?: (cache: ChartAiScorecardCache) => void;
}

export function ChartAiScorecard({
    active,
    symbol,
    reloadTick,
    onOpenRecord,
    cache = null,
    onLoaded,
}: ChartAiScorecardProps) {
    const [loaded, setLoaded] = useState<{ symbol?: string; response: ChartAiScorecardResponse } | null>(
        () => (cache ? { symbol: cache.symbol, response: cache.response } : null),
    );
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [retryTick, setRetryTick] = useState(0);

    useEffect(() => {
        if (!active) return;
        const kept = cache && cache.symbol === symbol && cache.reloadTick === reloadTick ? cache : null;
        if (kept) {
            setLoaded({ symbol, response: kept.response });
            // A recent one is enough; an older one stays on screen while it is graded again.
            if (Date.now() - kept.loadedAt < SCORECARD_FRESH_MS) {
                // A read for another scope may have been stopped mid-way; its state is not this one's.
                setLoading(false);
                setError(null);
                return;
            }
        }
        const controller = new AbortController();
        setLoading(true);
        setError(null);
        void fetchChartAnalysisScorecard({ symbol, limit: SCORECARD_LIMIT }, controller.signal)
            .then((response) => {
                if (controller.signal.aborted) return;
                setLoaded({ symbol, response });
                setLoading(false);
                onLoaded?.({ symbol, reloadTick, loadedAt: Date.now(), response });
            })
            .catch((err) => {
                if (controller.signal.aborted) return;
                setLoading(false);
                if (err instanceof Error && err.name === 'AbortError') return;
                setError(err instanceof Error ? err.message : String(err));
            });
        return () => controller.abort();
        // onLoaded only reports; a new callback must not grade again.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [active, symbol, reloadTick, retryTick, cache]);

    // A response for another scope is not shown while the new one loads.
    const data = loaded && loaded.symbol === symbol ? loaded.response : null;
    const summary = data?.summary;
    const horizon = data?.horizon_bars ?? 20;
    const [baselineDays, baselineMaxDays] = data?.baseline_days ?? [30, 45];
    const baselineNear = data?.baseline_near ?? 15;
    // Said only when the server applies it: an older one grades every stop, however close.
    const minRiskAtr = data?.min_risk_atr;
    // What a record still waits for: such a server measures its stops along with the baseline,
    // and a record may lack either.
    const awaited = minRiskAtr === undefined ? '隨機對照' : '隨機對照或停損距離';
    const baselinePending = data?.baseline_pending ?? 0;
    const baselineWaiting = data?.baseline_waiting ?? 0;

    return (
        <>
            {loading && (
                <div className={styles.statusBar} role="status">
                    <span className={styles.statusLeft}>
                        <Loader2 size={14} className={`${styles.spinner} animate-spin`} aria-hidden />
                        正在比對分析之後的行情…
                    </span>
                </div>
            )}

            {error && (
                <div className={styles.errorBox} role="alert">
                    <div className={styles.statusLeft}>
                        <AlertTriangle size={14} aria-hidden />
                        <span>{error}</span>
                    </div>
                    <div className={styles.errorActions}>
                        <Button size="compact" variant="outline" onClick={() => setRetryTick((t) => t + 1)}>
                            重試
                        </Button>
                    </div>
                </div>
            )}

            {data && summary && (
                <>
                    <p className={s.intro} data-testid="chart-ai-scorecard-method">
                        {[
                            '假設分析一完成就照該方向進場：停損用失效價，要該週期 K 棒收盤越過才出場；目標用目標價，碰到就出場。',
                            `之後 ${horizon} 根 K 棒內都沒到，就用第 ${horizon} 根的收盤計算。R 是賺賠除以進場到停損的距離。`,
                            minRiskAtr === undefined
                                ? ''
                                : `停損離進場價不到當時平均波動（該週期的 ATR）的 ${minRiskAtr} 倍時，那一邊不評：停損要等 K 棒收盤才認定，離得這麼近，一越過往往已是好幾 R，R 失去意義。這要讀到分析之前的行情才量得出來，和隨機對照同時算。`,
                            '隨機進場平均約 0R，但行情單邊時，順勢的一邊本來就偏正，所以也分開列出做多、做空。',
                            `「隨機對照」是把同樣的停損與目標距離（依當時的波動換算），改在分析之前 ${baselineDays} 天內（長週期最多 ${baselineMaxDays} 天）、同一時段前後 ${baselineNear} 分鐘內的隨機時間，多空各進場一次，目標先到的比例。`,
                            '目標近、停損遠時這個比例本來就高，開盤前後也比盤中高，目標率要跟它比，才看得出判讀有沒有幫助。',
                            '進出場視角的新紀錄附有計畫的進場、停損、目標價，改照計畫評分：價格到進場價才算進場，停損與目標用計畫自己的；',
                            `等了 ${horizon} 根沒到，或還沒進場就先失效，就算「未進場」，不列入統計。計畫裡「等收盤確認」的條件沒有模擬。`,
                            '其餘紀錄仍是分析一完成就進場，沒有模擬「等回測」。都未計手續費與滑價。',
                        ].join('')}
                    </p>
                    {summary.plans && summary.plans.sides > 0 && (
                        <div className={s.intro} data-testid="chart-ai-scorecard-plans">
                            {`照計畫評分的有 ${summary.plans.sides} 個計畫，其中 ${summary.plans.filled} 個到了進場價；沒進場的不在下表內。`}
                        </div>
                    )}

                    <StatsTable
                        caption="方向"
                        rows={[
                            { label: '照判讀方向', stats: summary.favored },
                            { label: '反方向', stats: summary.opposite },
                            { label: '全部做多', stats: summary.long },
                            { label: '全部做空', stats: summary.short },
                        ]}
                    />
                    {summary.favored.base && <BaselineNote base={summary.favored.base} />}
                    {baselinePending > 0 && (
                        <div className={s.intro} data-testid="chart-ai-scorecard-baseline-pending">
                            還有 {baselinePending} 筆的{awaited}沒算完，按上方的「重新評分」鈕會接著補上。
                        </div>
                    )}
                    {baselineWaiting > 0 && (
                        <div className={s.intro} data-testid="chart-ai-scorecard-baseline-waiting">
                            有 {baselineWaiting} 筆的{awaited}這次沒算出來，過一陣子再開成績單會自動再試。
                        </div>
                    )}
                    {summary.favored.n < SCORECARD_MIN_SAMPLE && (
                        <div className={s.hint} data-testid="chart-ai-scorecard-sample-hint">
                            照判讀方向只有 {summary.favored.n} 筆。少於 {SCORECARD_MIN_SAMPLE} 筆時，結果主要是運氣，先別據此下結論。
                        </div>
                    )}

                    {summary.favored.n > 0 && <h3 className={s.sectionTitle}>照判讀方向，分組看</h3>}
                    {summary.by_focus.length > 0 && (
                        <StatsTable
                            caption="視角"
                            rows={summary.by_focus.map((group) => ({ label: getChartAiFocusLabel(group.key), stats: group }))}
                        />
                    )}
                    {summary.by_provider.length > 0 && (
                        <StatsTable
                            caption="引擎"
                            rows={summary.by_provider.map((group) => ({ label: group.key, stats: group }))}
                        />
                    )}
                    {summary.by_interval.length > 0 && (
                        <StatsTable
                            caption="週期"
                            rows={summary.by_interval.map((group) => ({ label: group.key, stats: group }))}
                        />
                    )}

                    <div className={s.intro}>
                        {`共 ${summary.records} 筆：已評分 ${summary.final}、待評分 ${summary.pending}、不評分 ${summary.ungraded}。`}
                        {summary.records >= SCORECARD_LIMIT ? `只看最新 ${SCORECARD_LIMIT} 筆。` : ''}
                    </div>

                    {data.errors.length > 0 && (
                        <div className={styles.warningBox}>{data.errors.join('；')}</div>
                    )}

                    {data.items.length === 0 ? (
                        <div className={styles.emptyWrap}>
                            <div className={styles.emptyText}>還沒有分析紀錄可以評分。</div>
                        </div>
                    ) : (
                        <>
                            <h3 className={s.sectionTitle}>逐筆結果</h3>
                            <div className={styles.historyList} data-testid="chart-ai-scorecard-list">
                                {data.items.map((item) => (
                                    <ScorecardItem key={item.id} item={item} onOpen={onOpenRecord} />
                                ))}
                            </div>
                        </>
                    )}
                </>
            )}
        </>
    );
}
