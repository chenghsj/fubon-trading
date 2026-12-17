import { Children, useState } from 'react';
import { levelNames, levelPrice, levelTitle, type ChartLevel, type LevelKind, type SetChartLevels } from '../lib/chart-ai-levels';
import type { ComponentPropsWithoutRef } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
    TrendingDown,
    TrendingUp,
    ChartNoAxesGantt,
    Check,
    ChevronDown,
    ChevronUp,
    History,
    NotebookPen,
    Activity,
    Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/textarea';
import {
    formatFibPrice,
    type ChartAiFibProposal,
    type ChartAiSummary,
} from '../lib/chart-ai';
import { fibLevelPrice } from '../lib/chart-drawing-fib';
import * as styles from './chart-ai-dialog.css';

export type ChartAiTab = 'live' | 'history';

const MARKDOWN_DISALLOWED = ['img'];
const MARKDOWN_COMPONENTS: Components = {
    a: ({ href, children, ...rest }: ComponentPropsWithoutRef<'a'>) => (
        <a {...rest} href={href} target="_blank" rel="noopener noreferrer">
            {children}
        </a>
    ),
};

export interface ChartAiTabsBarProps {
    activeTab: ChartAiTab;
    onTabChange: (tab: ChartAiTab) => void;
    recordsTotal: number;
}

export function ChartAiTabsBar({ activeTab, onTabChange, recordsTotal }: ChartAiTabsBarProps) {
    return (
        <div className={styles.tabsBar}>
            <div className={styles.tabsGroup} role="tablist" aria-label="AI K 線分析分頁">
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'live'}
                    className={styles.tabBtn[activeTab === 'live' ? 'active' : 'normal']}
                    onClick={() => onTabChange('live')}
                >
                    <Activity size={12} aria-hidden />
                    <span>即時分析</span>
                </button>
                <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === 'history'}
                    className={styles.tabBtn[activeTab === 'history' ? 'active' : 'normal']}
                    onClick={() => onTabChange('history')}
                >
                    <History size={12} aria-hidden />
                    <span>分析記錄</span>
                    {recordsTotal > 0 && (
                        <span className={styles.tabBadge} data-testid="chart-ai-records-count">
                            {recordsTotal}
                        </span>
                    )}
                </button>
            </div>
        </div>
    );
}

interface LevelActions {
    hasAiLevels?: boolean;
    setAiLevels?: SetChartLevels;
}

function LevelTable({ levels, hasAiLevels, setAiLevels }: LevelActions & { levels: ChartLevel[] }) {
    const [excluded, setExcluded] = useState<LevelKind[]>([]);
    const [message, setMessage] = useState('');
    const selected = levels.filter(row => !excluded.includes(row.kind));
    const kinds = (Object.keys(levelNames) as LevelKind[]).filter(kind => levels.some(l => l.kind === kind));
    const change = (next: ChartLevel[] | null) => {
        if (!setAiLevels?.(next)) {
            setMessage('未套用，請確認圖表已載入、價位有效且畫圖數量未達上限。');
            return;
        }
        setMessage(next ? `已套用 ${next.length} 個價位圖層並鎖定，可在物件列表的「AI 價位」群組解鎖。` : '已清除 AI 價位圖層。');
    };
    return (
        <section className={styles.fibCard} aria-label="AI 價位圖層">
            <div className={styles.fibCardHeader}>
                <strong className={styles.fibCardTitle}>價位與條件</strong>
                <div className={styles.fibCardActions}>
                    {setAiLevels && <Button size="compact" variant="outline" disabled={!selected.length}
                        className={styles.fibActionBtn} onClick={() => change(selected)}>
                        <ChartNoAxesGantt size={13} aria-hidden />
                        {hasAiLevels ? '更新圖層' : '套用至 K 線圖'}
                    </Button>}
                    {setAiLevels && hasAiLevels && <Button size="compact" variant="ghost" onClick={() => change(null)}>
                        <Trash2 size={12} aria-hidden />清除 AI 價位
                    </Button>}
                </div>
            </div>
            {setAiLevels && <div className={styles.levelFilters} role="group" aria-label="選擇要套用的圖層">
                {kinds.map(kind => <label className={styles.checkboxLabel} key={kind}>
                    <Checkbox aria-label={levelNames[kind]} checked={!excluded.includes(kind)} onCheckedChange={() => {
                        setMessage('');
                        setExcluded(prev => prev.includes(kind) ? prev.filter(k => k !== kind) : [...prev, kind]);
                    }} />
                    {levelNames[kind]}
                </label>)}
            </div>}
            <div className={styles.levelList}>
                {levels.map((level, index) => (
                    <div key={index} className={styles.levelRow}>
                        <span className={styles.levelType[level.kind]}>{levelTitle(level)}</span>
                        <strong className={styles.levelPrice}>{levelPrice(level)}</strong>
                        <span className={styles.levelBasis}>{level.label}</span>
                    </div>
                ))}
            </div>
            <div className={styles.fibReason} role="status">
                {message || (!setAiLevels ? '切換到相同商品、週期及盤別的 K 線圖即可套用。'
                    : hasAiLevels ? '更新只替換本週期的 AI 價位，其他週期的價位、手動畫線與費波那契都保留。'
                    : '勾選要畫出的類別，套用後自動鎖定。')}
            </div>
        </section>
    );
}

// Match plain prices after Markdown parsing so adjacent Chinese text, existing
// emphasis and link destinations do not interfere with price highlighting.
const priceNumber = String.raw`(?:[1-9]\d{0,2}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const planToken = new RegExp(
    String.raw`(?<![\w.,:#/-])(?:\d{4}-\d{1,2}-\d{1,2}|(?<price>${priceNumber}(?:\s*[-–—~～至]\s*${priceNumber})?))(?![\w:/-]|[.,]\d)`,
    'g',
);
const nonPriceUnit = /^\s*[%％年月日時分秒根倍口張]/;
const priceCue = /(?:價[位格]?|目標|站[上回穩]|守住|跌破|突破|觸及|回測|反彈至|跌至|上看|下看)\s*[：:]?\s*$/;

function groupDigits(value: string) {
    return value.replace(/(?<![\d.,])\d{4,}(?![\d,])/g, n => n.replace(/\B(?=(\d{3})+(?!\d))/g, ','));
}

function highlightPlanPrices(text: string) {
    const parts = [];
    let cursor = 0;
    for (const match of text.matchAll(planToken)) {
        const price = match.groups?.price;
        const end = match.index + match[0].length;
        if (!price || nonPriceUnit.test(text.slice(end))) continue;
        // A standalone fraction can be a Fibonacci ratio. Require nearby price wording.
        if (/^0(?:\.\d+)?$/.test(price) && !priceCue.test(text.slice(0, match.index))) continue;
        parts.push(text.slice(cursor, match.index), <strong key={match.index}>{groupDigits(price)}</strong>);
        cursor = end;
    }
    parts.push(text.slice(cursor));
    return parts;
}

const PLAN_COMPONENTS: Components = {
    ...MARKDOWN_COMPONENTS,
    p: ({ children }) => (
        <p>{Children.map(children, child => typeof child === 'string' ? highlightPlanPrices(child) : child)}</p>
    ),
    li: ({ children }) => (
        <li>{Children.map(children, child => typeof child === 'string' ? highlightPlanPrices(child) : child)}</li>
    ),
    strong: ({ children }) => (
        <strong>{typeof children === 'string' && /^[\d.,–—~～至 -]+$/.test(children)
            ? groupDigits(children) : children}</strong>
    ),
};

function PlanComparison({ summary }: { summary: ChartAiSummary }) {
    const sides = summary.bias === 'bearish' ? ['short', 'long'] as const : ['long', 'short'] as const;
    const scenarios = sides.map(side => ({
        key: side,
        label: side === 'long' ? '做多' : '做空',
        text: summary[`${side}_plan`],
        target: summary[`${side}_target`],
        invalid: summary.levels?.filter(l => l.kind === 'invalidation' && l.side === side) ?? [],
    }));
    const showTarget = scenarios.some(s => s.target);
    const showInvalid = scenarios.some(s => s.invalid.length);
    return (
        <section className={styles.planWrap} aria-label="多空對照">
            <div className={styles.planGrid}>
                {scenarios.map(({ key, label, text, target, invalid }) => {
                    const Trend = key === 'long' ? TrendingUp : TrendingDown;
                    const fields = [
                        { name: '觸發條件', value: text },
                        ...(showTarget ? [{ name: '目標', value: target }] : []),
                        ...(showInvalid ? [{ name: '失效條件', value: invalid.map(l => `**${levelPrice(l)}** ${l.label}`).join('、') }] : []),
                    ];
                    return (
                        <section key={key} className={styles.planColumn} aria-label={label}
                            style={{ gridRow: `span ${fields.length + 1}` }}>
                            <h4 className={styles.planHeading} data-side={key}>
                                <Trend size={16} aria-hidden />{label}
                            </h4>
                            {fields.map(({ name, value }) => (
                                <div className={styles.planRow} key={name}>
                                    <span className={styles.planField}>{name}</span>
                                    <div className={styles.briefContent}>
                                        {value ? (
                                            <Markdown remarkPlugins={[remarkGfm]} disallowedElements={MARKDOWN_DISALLOWED}
                                                components={PLAN_COMPONENTS}>{value}</Markdown>
                                        ) : <span className={styles.fibReason}>未提供</span>}
                                    </div>
                                </div>
                            ))}
                        </section>
                    );
                })}
            </div>
        </section>
    );
}

export interface ChartAiSummaryViewProps extends LevelActions {
    summary?: ChartAiSummary | null;
    analysis: string;
    showDetails: boolean;
    onToggleDetails: () => void;
}

export function ChartAiSummaryView({
    summary,
    analysis,
    showDetails,
    onToggleDetails,
    hasAiLevels,
    setAiLevels,
}: ChartAiSummaryViewProps) {
    if (!summary) {
        return (
            <div className={styles.markdownBody}>
                <Markdown remarkPlugins={[remarkGfm]} disallowedElements={MARKDOWN_DISALLOWED} components={MARKDOWN_COMPONENTS}>{analysis}</Markdown>
            </div>
        );
    }

    const dirTone: 'bull' | 'bear' | 'neutral' =
        summary.bias === 'bullish' ? 'bull' : summary.bias === 'bearish' ? 'bear' : 'neutral';
    const rows: { key: string; label: string; tone: 'bull' | 'bear' | 'neutral'; text: string }[] = [
        { key: 'direction', label: '方向', tone: dirTone, text: summary.direction },
    ];
    if (summary.bias === 'bearish') {
        if (summary.short_plan) rows.push({ key: 'short', label: '做空', tone: 'bear', text: summary.short_plan });
        if (summary.long_plan) rows.push({ key: 'long', label: '做多', tone: 'bull', text: summary.long_plan });
    } else {
        if (summary.long_plan) rows.push({ key: 'long', label: '做多', tone: 'bull', text: summary.long_plan });
        if (summary.short_plan) rows.push({ key: 'short', label: '做空', tone: 'bear', text: summary.short_plan });
    }

    return (
        <>
            {summary.answer && (
                <div className={styles.fibCard} data-testid="chart-ai-answer">
                    <div className={styles.fibCardTitle}>提問回答</div>
                    <div className={styles.briefContent}>
                        <Markdown remarkPlugins={[remarkGfm]} disallowedElements={MARKDOWN_DISALLOWED} components={MARKDOWN_COMPONENTS}>{summary.answer}</Markdown>
                    </div>
                </div>
            )}
            {summary.levels !== undefined || summary.long_target || summary.short_target ? (
                <>
                    <div className={styles.fibCard} data-testid="chart-ai-summary">
                        <div className={styles.fibCardTitle}>
                            盤勢摘要
                            <span className={styles.briefLabel[dirTone]}>
                                {dirTone === 'bull' ? '偏多' : dirTone === 'bear' ? '偏空' : '中性'}
                            </span>
                        </div>
                        <div className={styles.briefContent}>
                            <Markdown remarkPlugins={[remarkGfm]} disallowedElements={MARKDOWN_DISALLOWED} components={MARKDOWN_COMPONENTS}>{summary.direction}</Markdown>
                        </div>
                    </div>
                    {!!summary.levels?.length && <LevelTable levels={summary.levels} hasAiLevels={hasAiLevels} setAiLevels={setAiLevels} />}
                    <PlanComparison summary={summary} />
                </>
            ) : <div className={styles.briefList} data-testid="chart-ai-summary">
                {rows.map((row) => (
                    <div key={row.key} className={styles.briefRow}>
                        <span className={styles.briefDot[row.tone]} aria-hidden />
                        <span className={styles.briefLabel[row.tone]}>{row.label}：</span>
                        <div className={styles.briefContent}>
                            <Markdown remarkPlugins={[remarkGfm]} disallowedElements={MARKDOWN_DISALLOWED} components={MARKDOWN_COMPONENTS}>{row.text}</Markdown>
                        </div>
                    </div>
                ))}
            </div>}

            {analysis.trim() && (
                <>
                    <div className={styles.detailsToggle}>
                        <Button size="compact" variant="ghost" onClick={onToggleDetails}>
                            {showDetails ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                            {showDetails ? '收合詳細補充' : '展開詳細補充'}
                        </Button>
                    </div>
                    {showDetails && (
                        <div className={styles.markdownBody}>
                            <Markdown remarkPlugins={[remarkGfm]} disallowedElements={MARKDOWN_DISALLOWED} components={MARKDOWN_COMPONENTS}>{analysis}</Markdown>
                        </div>
                    )}
                </>
            )}
        </>
    );
}

export interface ChartAiFibCardProps {
    fib: ChartAiFibProposal;
    hasAiFib?: boolean;
    onApplyClick?: (fib: ChartAiFibProposal) => void;
    onClearClick?: () => void;
    mismatchHint?: string;
}

export function ChartAiFibCard({
    fib,
    hasAiFib = false,
    onApplyClick,
    onClearClick,
    mismatchHint,
}: ChartAiFibCardProps) {
    const startLabel = fib.start.label ? ` (${fib.start.label})` : '';
    const endLabel = fib.end.label ? ` (${fib.end.label})` : '';
    const keyLevels = [0.382, 0.5, 0.618].map((lvl) => ({
        lvl,
        price: fibLevelPrice(fib.start.price, fib.end.price, lvl, false),
    }));

    return (
        <div className={styles.fibCard} data-testid="chart-ai-fib-card">
            <div className={styles.fibCardHeader}>
                <div className={styles.fibCardTitle}>
                    <ChartNoAxesGantt size={13} aria-hidden />
                    <span>費波那契建議</span>
                    <span className={styles.fibTrendBadge[fib.trend]}>
                        {fib.trend === 'up' ? '上升回撤' : '下跌反彈'}
                    </span>
                </div>
                {onApplyClick && (
                    <div className={styles.fibCardActions}>
                        <Button
                            size="compact"
                            variant="outline"
                            className={styles.fibActionBtn}
                            onClick={() => onApplyClick(fib)}
                        >
                            <ChartNoAxesGantt size={12} aria-hidden />
                            {hasAiFib ? '更新圖表費波那契' : '套用費波那契到圖表'}
                        </Button>
                        {hasAiFib && onClearClick && (
                            <Button size="compact" variant="ghost" onClick={onClearClick}>
                                <Trash2 size={12} aria-hidden />
                                清除
                            </Button>
                        )}
                    </div>
                )}
            </div>
            <div className={styles.fibAnchorRow}>
                {`${formatFibPrice(fib.start.price)}${startLabel} → ${formatFibPrice(fib.end.price)}${endLabel}`}
            </div>
            <div className={styles.fibLevelsRow}>
                {keyLevels.map((item) => `${item.lvl} ${formatFibPrice(item.price)}`).join(' · ')}
            </div>
            {fib.reason && <div className={styles.fibReason}>{fib.reason}</div>}
            {mismatchHint && <div className={styles.fibMismatchHint}>{mismatchHint}</div>}
        </div>
    );
}

export interface ChartAiNoteEditorProps {
    draft: string;
    baseline: string;
    saving: boolean;
    savedNotice: boolean;
    error: string | null;
    onChange: (value: string) => void;
    onSave: () => void;
}

export function ChartAiNoteEditor({
    draft,
    baseline,
    saving,
    savedNotice,
    error,
    onChange,
    onSave,
}: ChartAiNoteEditorProps) {
    const dirty = draft.trim() !== baseline.trim();

    return (
        <div className={styles.noteCard} data-testid="chart-ai-note-editor">
            <div className={styles.noteHeader}>
                <span className={styles.noteTitle}>
                    <NotebookPen size={12} aria-hidden />
                    <span>交易備註</span>
                </span>
                <span className={styles.noteHint}>Cmd/Ctrl+Enter 儲存</span>
            </div>
            <Textarea
                aria-label="交易備註"
                className={styles.noteTextarea}
                value={draft}
                maxLength={2000}
                placeholder="記錄觀察想法、事後驗證結果或加減碼紀律…"
                onChange={(e) => onChange(e.target.value)}
                onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !saving && dirty) {
                        e.preventDefault();
                        onSave();
                    }
                }}
            />
            <div className={styles.noteFooter}>
                <div>
                    {error && <span className={styles.noteStatusErr}>{error}</span>}
                    {!error && savedNotice && (
                        <span className={styles.noteStatusOk}>已儲存備註</span>
                    )}
                </div>
                <Button
                    size="compact"
                    variant="outline"
                    disabled={saving || !dirty}
                    onClick={onSave}
                >
                    {savedNotice && !dirty ? <Check size={12} aria-hidden /> : null}
                    {saving ? '儲存中…' : '儲存備註'}
                </Button>
            </div>
        </div>
    );
}
