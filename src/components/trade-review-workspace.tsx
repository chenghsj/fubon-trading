import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
    AlertTriangle,
    Check,
    ChevronDown,
    ChevronUp,
    ClipboardList,
    Copy,
    History,
    Loader2,
    Maximize2,
    RefreshCw,
    ShieldAlert,
    Sparkles,
    Trash2,
    X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { SelectControl, SelectOption } from '@/components/ui/select-control';
import { AiProviderOptions } from './ai-provider-options';
import { FuturesCostFields } from './futures-cost-fields';
import { reviewFee, reviewTaxRate, useCostSettings, useTradeReviewCost } from '../lib/costs';
import { TerminalDialog } from './terminal-dialog';
import { TradeReviewFollowUps } from './trade-review-followups';
import { cn } from '@/lib/utils';
import {
    CHART_AI_EFFORT_OPTIONS,
    fetchChartAiProviders,
    onAiProvidersChanged,
    resolveModelAndEffort,
    updateChartAiPrefs,
    useChartAiPrefs,
    type ChartAiConcreteProviderId,
    type ChartAiEffort,
    type ChartAiPrefs,
    type ChartAiProviderId,
    type ChartAiProviderInfo,
    type ChartAiProvidersResponse,
} from '../lib/chart-ai';
import {
    askTradeReview,
    deleteTradeReview,
    fetchDailyTradeSummary,
    fetchTradeReviewAccounts,
    fetchTradeReviews,
    fillPositionText,
    fillPositionTitle,
    formatTradeReviewForCopy,
    requestTradeReview,
    TRADE_REVIEW_FOCUS_OPTIONS,
    type DailyTradeSnapshot,
    TRADE_REVIEW_MAX_RANGE_DAYS,
    tradeReviewPeriodLabel,
    type NativeAccountSelector,
    type TradeReviewAccount,
    type TradeReviewAccountsResponse,
    type TradeReviewFocus,
    type TradeReviewResponse,
    type TradeSource,
} from '../lib/trade-review';
import { maskAccountId, maskMoney, revealText, usePrivacyMode, usePrivacyMoney } from '../lib/privacy';
import { nextSortState, sortRows, taifexTimeSortKey, type SortDir, type SortState } from '../lib/table-sort';
import { fmtMoney, fmtPrice, fmtSigned } from '../lib/utils/format';
import { todayStr } from '../lib/utils/date';
import { compactDateTime, compactSessionTime } from '../lib/native-display';
import * as dialogStyles from './chart-ai-dialog.css';
import * as styles from './trade-review-workspace.css';

const DEFAULT_MODEL_VALUE = '__default__';
const ALL_ACCOUNTS_VALUE = '__all__';
const REVIEW_MONEY_SORT_KEYS = new Set(['quantity', 'estimated_gross_pnl', 'unrealized_pnl', 'filled_quantity']);
const REVIEW_DEFAULT_SORT_DIR: Record<string, SortDir> = {
    time: 'desc',
    price: 'desc',
    quantity: 'desc',
    range_pct: 'desc',
    after_15m_move: 'desc',
    entry_time: 'desc',
    exit_time: 'desc',
    holding_minutes: 'desc',
    estimated_gross_pnl: 'desc',
    filled_quantity: 'desc',
    cost_price: 'desc',
    market_price: 'desc',
    unrealized_pnl: 'desc',
};

const ROUND_TRIP_QUICK_SORTS: { key: string; label: string; defaultDir: SortDir }[] = [
    { key: 'estimated_gross_pnl', label: '毛利估', defaultDir: 'desc' },
    { key: 'exit_time', label: '出場', defaultDir: 'desc' },
    { key: 'holding_minutes', label: '持有', defaultDir: 'desc' },
    { key: 'quantity', label: '數量', defaultDir: 'desc' },
    { key: 'code', label: '商品', defaultDir: 'asc' },
    { key: 'direction', label: '方向', defaultDir: 'asc' },
];

type DetailTab = 'fills' | 'round_trips' | 'orders' | 'positions';

function SortableTh({
    colKey,
    label,
    sort,
    disabled = false,
    onToggle,
}: {
    colKey: string;
    label: string;
    sort: SortState | null;
    disabled?: boolean;
    onToggle: (key: string) => void;
}) {
    const active = sort?.key === colKey;
    return (
        <th className={styles.th} aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
            <button
                type="button"
                className={styles.thBtn}
                disabled={disabled}
                title={disabled ? '金額遮罩啟用時停用此欄排序' : `依${label}排序`}
                onClick={() => onToggle(colKey)}
            >
                <span>{label}</span>
                {active && (
                    <span className={styles.sortArrow} aria-hidden>
                        {sort.dir === 'desc' ? '▼' : '▲'}
                    </span>
                )}
            </button>
        </th>
    );
}

function accountKeyOf(acc: NativeAccountSelector): string {
    return `${acc.account_type}:${acc.broker_id}:${acc.account_id}`;
}

export interface TradeReviewController {
    accountsResp: TradeReviewAccountsResponse | null;
    accountsError: string | null;
    source: TradeSource;
    setSource: (source: TradeSource) => void;
    // 檢討期間的迄日；單日檢討時起訖相同
    date: string;
    setDate: (date: string) => void;
    startDate: string;
    setStartDate: (date: string) => void;
    accountKey: string;
    setAccountKey: (key: string) => void;
    availableAccounts: TradeReviewAccount[];
    includeMarketContext: boolean;
    setIncludeMarketContext: (value: boolean) => void;
    focus: TradeReviewFocus;
    setFocus: (focus: TradeReviewFocus) => void;
    userNotes: string;
    setUserNotes: (notes: string) => void;
    prefs: ChartAiPrefs;
    updatePrefs: (updater: (prev: ChartAiPrefs) => ChartAiPrefs) => void;
    providersResp: ChartAiProvidersResponse | null;
    providersError: string | null;
    loadingProviders: boolean;
    snapshot: DailyTradeSnapshot | null;
    loadingSummary: boolean;
    summaryError: string | null;
    refreshSummary: (force?: boolean) => void;
    review: TradeReviewResponse | null;
    selectReview: (item: TradeReviewResponse) => void;
    analyzing: boolean;
    elapsedSec: number;
    reviewError: string | null;
    failedProvider: ChartAiConcreteProviderId | null;
    runReview: (overrideProvider?: ChartAiProviderId) => void;
    cancelReview: () => void;
    history: TradeReviewResponse[];
    loadingHistory: boolean;
    removeHistoryItem: (id: string) => void;
    asking: boolean;
    askError: string | null;
    // 對目前這份檢討追問一題；成功時回傳 true（呼叫端清空輸入框）
    askQuestion: (question: string) => Promise<boolean>;
}

export function useTradeReviewController({ active }: { active: boolean }): TradeReviewController {
    const [accountsResp, setAccountsResp] = useState<TradeReviewAccountsResponse | null>(null);
    const [accountsError, setAccountsError] = useState<string | null>(null);
    const [source, setSourceState] = useState<TradeSource>('broker');
    const [sourceInitialized, setSourceInitialized] = useState(false);
    const [date, setDateState] = useState<string>(() => todayStr());
    const [startDate, setStartDateState] = useState<string>(() => todayStr());
    const [accountKey, setAccountKeyState] = useState<string>(ALL_ACCOUNTS_VALUE);
    const [includeMarketContext, setIncludeMarketContext] = useState(true);
    const [focus, setFocus] = useState<TradeReviewFocus>('comprehensive');
    const [userNotes, setUserNotes] = useState('');
    // Engine, model and effort are the same AI agent settings the chart analysis uses.
    const prefs = useChartAiPrefs();

    const [providersResp, setProvidersResp] = useState<ChartAiProvidersResponse | null>(null);
    const [providersError, setProvidersError] = useState<string | null>(null);
    const [loadingProviders, setLoadingProviders] = useState(false);

    const [snapshot, setSnapshot] = useState<DailyTradeSnapshot | null>(null);
    const [loadingSummary, setLoadingSummary] = useState(false);
    const [summaryError, setSummaryError] = useState<string | null>(null);

    const [review, setReview] = useState<TradeReviewResponse | null>(null);
    const [analyzing, setAnalyzing] = useState(false);
    const [elapsedSec, setElapsedSec] = useState(0);
    const [reviewError, setReviewError] = useState<string | null>(null);
    const [failedProvider, setFailedProvider] = useState<ChartAiConcreteProviderId | null>(null);

    const [history, setHistory] = useState<TradeReviewResponse[]>([]);
    const [loadingHistory, setLoadingHistory] = useState(false);

    const [asking, setAsking] = useState(false);
    const [askError, setAskError] = useState<string | null>(null);
    const askAbortRef = useRef<AbortController | null>(null);

    const summaryAbortRef = useRef<AbortController | null>(null);
    const reviewAbortRef = useRef<AbortController | null>(null);
    const sourceInitializedRef = useRef(false);

    const updatePrefs = updateChartAiPrefs;

    const resetReviewScope = useCallback(() => {
        summaryAbortRef.current?.abort();
        summaryAbortRef.current = null;
        reviewAbortRef.current?.abort();
        reviewAbortRef.current = null;
        askAbortRef.current?.abort();
        askAbortRef.current = null;
        setAsking(false);
        setAskError(null);
        setSnapshot(null);
        setSummaryError(null);
        setAnalyzing(false);
        setFailedProvider(null);
        setReview(null);
        setReviewError(null);
    }, []);

    const setSource = useCallback((next: TradeSource) => {
        if (sourceInitialized && next === source) return;
        resetReviewScope();
        sourceInitializedRef.current = true;
        setSourceInitialized(true);
        setSourceState(next);
        setAccountKeyState(ALL_ACCOUNTS_VALUE);
    }, [resetReviewScope, source, sourceInitialized]);

    // 起訖互相夾住：迄日早於起日時把起日拉到同一天，期間超過上限時把另一端拉近
    const setDate = useCallback((next: string) => {
        if (next === date) return;
        resetReviewScope();
        setDateState(next);
        setStartDateState((prev) => clampRangeStart(prev, next));
    }, [date, resetReviewScope]);

    const setStartDate = useCallback((next: string) => {
        if (next === startDate) return;
        resetReviewScope();
        setStartDateState(next);
        setDateState((prev) => clampRangeEnd(next, prev));
    }, [resetReviewScope, startDate]);

    const rangeParams = useMemo(() => (startDate < date ? { start_date: startDate } : {}), [date, startDate]);

    const setAccountKey = useCallback((next: string) => {
        if (next === accountKey) return;
        resetReviewScope();
        setAccountKeyState(next);
    }, [accountKey, resetReviewScope]);

    const availableAccounts = useMemo(() => {
        if (!accountsResp) return [];
        return source === 'broker' ? accountsResp.broker_accounts : accountsResp.paper_accounts;
    }, [accountsResp, source]);

    const selectedAccount = useMemo<NativeAccountSelector | null>(() => {
        if (accountKey === ALL_ACCOUNTS_VALUE) return null;
        const found = availableAccounts.find((a) => accountKeyOf(a) === accountKey);
        return found ? { account_type: found.account_type, broker_id: found.broker_id, account_id: found.account_id } : null;
    }, [accountKey, availableAccounts, setAccountKey]);

    useEffect(() => {
        if (accountKey !== ALL_ACCOUNTS_VALUE && !availableAccounts.some((a) => accountKeyOf(a) === accountKey)) {
            setAccountKey(ALL_ACCOUNTS_VALUE);
        }
    }, [accountKey, availableAccounts]);

    // Bootstrap accounts, AI providers, and saved history when activated.
    useEffect(() => {
        if (!active) return;
        let disposed = false;
        const controller = new AbortController();
        let providersController: AbortController | null = null;

        setAccountsError(null);
        void fetchTradeReviewAccounts(controller.signal)
            .then((data) => {
                if (disposed || controller.signal.aborted) return;
                setAccountsResp(data);
                if (!sourceInitializedRef.current) {
                    sourceInitializedRef.current = true;
                    setSourceState(data.default_source);
                    setSourceInitialized(true);
                }
            })
            .catch((err) => {
                if (disposed || controller.signal.aborted) return;
                if (err instanceof Error && err.name === 'AbortError') return;
                setAccountsError(err instanceof Error ? err.message : String(err));
            });

        const loadProviders = () => {
            providersController?.abort();
            const nextController = new AbortController();
            providersController = nextController;
            setLoadingProviders(true);
            setProvidersError(null);
            void fetchChartAiProviders(nextController.signal)
                .then((data) => {
                    if (disposed || nextController.signal.aborted) return;
                    setProvidersResp(data);
                    setLoadingProviders(false);
                })
                .catch((err) => {
                    if (disposed || nextController.signal.aborted) return;
                    setLoadingProviders(false);
                    if (err instanceof Error && err.name === 'AbortError') return;
                    setProvidersError(err instanceof Error ? err.message : String(err));
                });
        };
        loadProviders();
        const offProviders = onAiProvidersChanged(loadProviders);

        setLoadingHistory(true);
        void fetchTradeReviews(20, controller.signal)
            .then((rows) => {
                if (disposed || controller.signal.aborted) return;
                setHistory(rows);
                setLoadingHistory(false);
            })
            .catch(() => {
                if (!disposed && !controller.signal.aborted) setLoadingHistory(false);
            });

        return () => {
            disposed = true;
            offProviders();
            controller.abort();
            providersController?.abort();
        };
    }, [active]);

    const cost = useTradeReviewCost();

    const loadSummary = useCallback((forceRefresh = false) => {
        if (!active) return;
        summaryAbortRef.current?.abort();
        const controller = new AbortController();
        summaryAbortRef.current = controller;

        setLoadingSummary(true);
        setSummaryError(null);
        void fetchDailyTradeSummary(
            {
                date,
                ...rangeParams,
                source,
                account: selectedAccount,
                include_market_context: includeMarketContext,
                refresh: forceRefresh,
                ...(source === 'broker' ? cost : {}),
            },
            controller.signal,
        )
            .then((data) => {
                if (summaryAbortRef.current !== controller) return;
                setSnapshot(data);
                setLoadingSummary(false);
            })
            .catch((err) => {
                if (summaryAbortRef.current !== controller) return;
                if (err instanceof Error && err.name === 'AbortError') return;
                setSummaryError(err instanceof Error ? err.message : String(err));
                setSnapshot(null);
                setLoadingSummary(false);
            });
    }, [active, cost, date, includeMarketContext, rangeParams, selectedAccount, source]);

    useEffect(() => {
        if (!active || !sourceInitialized) return;
        loadSummary(false);
        return () => summaryAbortRef.current?.abort();
    }, [active, loadSummary, sourceInitialized]);

    useEffect(() => {
        if (!analyzing) {
            setElapsedSec(0);
            return;
        }
        const started = Date.now();
        const timer = window.setInterval(() => {
            setElapsedSec(Math.floor((Date.now() - started) / 1000));
        }, 500);
        return () => window.clearInterval(timer);
    }, [analyzing]);

    useEffect(() => () => {
        summaryAbortRef.current?.abort();
        reviewAbortRef.current?.abort();
        askAbortRef.current?.abort();
    }, []);

    const cancelReview = useCallback(() => {
        reviewAbortRef.current?.abort();
        setAnalyzing(false);
    }, []);

    // 引擎、模型、思考強度：檢討與追問都用同一組 AI 設定
    const resolveAiRequest = useCallback((overrideProvider?: ChartAiProviderId) => {
        const requestedProvider = overrideProvider ?? prefs.provider;
        const concreteProviderId: ChartAiConcreteProviderId | null = requestedProvider === 'auto'
            ? (providersResp?.default_provider ?? null)
            : requestedProvider;
        const targetInfo = concreteProviderId
            ? providersResp?.providers.find((p) => p.id === concreteProviderId) ?? null
            : null;
        const resolved = resolveModelAndEffort(
            targetInfo,
            concreteProviderId ? (prefs.modelByProvider[concreteProviderId] ?? '') : '',
            prefs.effort,
        );
        return { requestedProvider, concreteProviderId, resolved };
    }, [prefs, providersResp]);

    const runReview = useCallback((overrideProvider?: ChartAiProviderId) => {
        reviewAbortRef.current?.abort();
        const controller = new AbortController();
        reviewAbortRef.current = controller;

        const { requestedProvider, concreteProviderId, resolved } = resolveAiRequest(overrideProvider);

        setAnalyzing(true);
        setReviewError(null);
        setFailedProvider(null);

        void requestTradeReview(
            {
                date,
                ...rangeParams,
                source,
                account: selectedAccount,
                include_market_context: includeMarketContext,
                focus,
                user_notes: userNotes,
                provider: requestedProvider,
                model: resolved.model,
                effort: resolved.effectiveEffort,
                save: true,
                ...(source === 'broker' ? cost : {}),
            },
            controller.signal,
        )
            .then((result) => {
                if (reviewAbortRef.current !== controller) return;
                // 新的檢討取代畫面上那份：前一份還在跑的追問不再顯示在新的這份上
                askAbortRef.current?.abort();
                askAbortRef.current = null;
                setAsking(false);
                setAskError(null);
                setReview(result);
                setHistory((prev) => [result, ...prev.filter((item) => item.id !== result.id)].slice(0, 20));
                setAnalyzing(false);
            })
            .catch((err) => {
                if (reviewAbortRef.current !== controller) return;
                if (err instanceof Error && err.name === 'AbortError') return;
                setReviewError(err instanceof Error ? err.message : String(err));
                setFailedProvider(concreteProviderId);
                setAnalyzing(false);
            });
    }, [cost, date, focus, includeMarketContext, rangeParams, resolveAiRequest, selectedAccount, source, userNotes]);

    const selectReview = useCallback((item: TradeReviewResponse) => {
        askAbortRef.current?.abort();
        askAbortRef.current = null;
        setAsking(false);
        setAskError(null);
        setReview(item);
    }, []);

    const askQuestion = useCallback(async (question: string): Promise<boolean> => {
        const trimmed = question.trim();
        if (!review || !trimmed) return false;
        askAbortRef.current?.abort();
        const controller = new AbortController();
        askAbortRef.current = controller;
        const { requestedProvider, resolved } = resolveAiRequest();
        setAsking(true);
        setAskError(null);
        try {
            const updated = await askTradeReview(
                review.id,
                { question: trimmed, provider: requestedProvider, model: resolved.model, effort: resolved.effectiveEffort },
                controller.signal,
            );
            if (askAbortRef.current !== controller) return false;
            setReview((prev) => (prev?.id === updated.id ? updated : prev));
            setHistory((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
            setAsking(false);
            return true;
        } catch (err) {
            if (askAbortRef.current !== controller) return false;
            if (err instanceof Error && err.name === 'AbortError') return false;
            setAskError(err instanceof Error ? err.message : String(err));
            setAsking(false);
            return false;
        }
    }, [resolveAiRequest, review]);

    const removeHistoryItem = useCallback((id: string) => {
        void deleteTradeReview(id)
            .then(() => {
                setHistory((prev) => prev.filter((item) => item.id !== id));
                setReview((prev) => (prev?.id === id ? null : prev));
            })
            .catch((err) => {
                setReviewError(err instanceof Error ? err.message : String(err));
            });
    }, []);

    return {
        accountsResp,
        accountsError,
        source,
        setSource,
        date,
        setDate,
        startDate,
        setStartDate,
        accountKey,
        setAccountKey,
        availableAccounts,
        includeMarketContext,
        setIncludeMarketContext,
        focus,
        setFocus,
        userNotes,
        setUserNotes,
        prefs,
        updatePrefs,
        providersResp,
        providersError,
        loadingProviders,
        snapshot: snapshot?.source === source && snapshot.date === date && (snapshot.start_date ?? snapshot.date) === startDate
            ? snapshot
            : null,
        loadingSummary,
        summaryError,
        refreshSummary: loadSummary,
        review,
        selectReview,
        analyzing,
        elapsedSec,
        reviewError,
        failedProvider,
        runReview,
        cancelReview,
        history,
        loadingHistory,
        removeHistoryItem,
        asking,
        askError,
        askQuestion,
    };
}

function shiftDate(day: string, days: number): string {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

function clampRangeStart(start: string, end: string): string {
    if (start > end) return end;
    const earliest = shiftDate(end, -(TRADE_REVIEW_MAX_RANGE_DAYS - 1));
    return start < earliest ? earliest : start;
}

function clampRangeEnd(start: string, end: string): string {
    if (end < start) return start;
    const latest = shiftDate(start, TRADE_REVIEW_MAX_RANGE_DAYS - 1);
    return end > latest ? latest : end;
}

const COST_OPEN_KEY = 'fubon.tradeReview.costOpen.v1';

function readCostOpen(): boolean {
    try { return localStorage.getItem(COST_OPEN_KEY) === '1'; } catch { return false; }
}

function writeCostOpen(open: boolean): void {
    try { localStorage.setItem(COST_OPEN_KEY, open ? '1' : '0'); } catch { /* 無法保存時只影響下次開啟的預設 */ }
}

// 費率摘要：去掉浮點雜訊，不補多餘的 0
function fmtCost(value: number): string {
    return String(Number(value.toFixed(4)));
}

function hasSnapshotActivity(snapshot: DailyTradeSnapshot | null): boolean {
    if (!snapshot) return false;
    return (
        snapshot.orders.length > 0
        || snapshot.fills.length > 0
        || snapshot.close_records.length > 0
        || snapshot.realized_rows.length > 0
        || snapshot.positions.length > 0
    );
}

function dirTone(value: number | null | undefined): 'up' | 'down' | 'neutral' {
    if (value === null || value === undefined || !Number.isFinite(value) || value === 0) return 'neutral';
    return value > 0 ? 'up' : 'down';
}

export function TradeReviewView({
    controller,
    compact = false,
    expanded = false,
}: {
    controller: TradeReviewController;
    compact?: boolean;
    expanded?: boolean;
}) {
    const priv = usePrivacyMode();
    const privMoney = usePrivacyMoney();
    const [detailTab, setDetailTab] = useState<DetailTab>('fills');
    const [tableSort, setTableSort] = useState<SortState | null>(null);
    const [showTables, setShowTables] = useState(true);
    const [showDetails, setShowDetails] = useState(false);
    const [showHistory, setShowHistory] = useState(false);
    const [copied, setCopied] = useState(false);
    const [showReportModal, setShowReportModal] = useState(false);
    // 費稅設定很少改又佔版面：預設收合，只顯示目前費率摘要；展開狀態記在本機
    const [showCost, setShowCost] = useState(() => readCostOpen());
    const costSettings = useCostSettings();
    const costSummary = [
        `臺指 ${fmtCost(reviewFee('TXF', costSettings).perSide * 2)}`,
        `小台 ${fmtCost(reviewFee('MXF', costSettings).perSide * 2)}`,
        `微台 ${fmtCost(reviewFee('TMF', costSettings).perSide * 2)}`,
        `股期 ${fmtCost(reviewFee('STOCK_FUT', costSettings).perSide * 2)}`,
        `其他 ${fmtCost(reviewFee('OTHER_FUT', costSettings).perSide * 2)}`,
        `稅 ${fmtCost(reviewTaxRate(costSettings) * 100)}%`,
    ].join(' · ');
    const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => () => {
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    }, []);

    const {
        accountsResp,
        accountsError,
        source,
        setSource,
        date,
        setDate,
        startDate,
        setStartDate,
        accountKey,
        setAccountKey,
        availableAccounts,
        includeMarketContext,
        setIncludeMarketContext,
        focus,
        setFocus,
        userNotes,
        setUserNotes,
        prefs,
        updatePrefs,
        providersResp,
        providersError,
        loadingProviders,
        snapshot,
        loadingSummary,
        summaryError,
        refreshSummary,
        review,
        selectReview,
        analyzing,
        elapsedSec,
        reviewError,
        failedProvider,
        runReview,
        cancelReview,
        history,
        loadingHistory,
        removeHistoryItem,
        asking,
        askError,
        askQuestion,
    } = controller;

    const knownAccountIds = useMemo(() => {
        if (!accountsResp) return [];
        return [...accountsResp.broker_accounts, ...accountsResp.paper_accounts].flatMap((a) => [a.account_id, a.broker_id]);
    }, [accountsResp]);

    const sanitizeText = useCallback(
        (text: string) => revealText(text, { priv, privMoney, accountIds: knownAccountIds }),
        [knownAccountIds, priv, privMoney],
    );

    const resolvedProviderInfo: ChartAiProviderInfo | null = useMemo(() => {
        if (!providersResp) return null;
        const targetId = prefs.provider === 'auto' ? providersResp.default_provider : prefs.provider;
        if (!targetId) return null;
        return providersResp.providers.find((p) => p.id === targetId) ?? null;
    }, [prefs.provider, providersResp]);

    // There is no "auto" option: store the engine the menu shows, or it could change on its own.
    useEffect(() => {
        if (prefs.provider !== 'auto' || !resolvedProviderInfo?.available) return;
        const id = resolvedProviderInfo.id;
        updatePrefs((prev) => (prev.provider === 'auto' ? { ...prev, provider: id } : prev));
    }, [prefs.provider, resolvedProviderInfo, updatePrefs]);

    const {
        model: currentModel,
        availableEfforts,
        effectiveEffort,
    } = useMemo(() => resolveModelAndEffort(
        resolvedProviderInfo,
        resolvedProviderInfo ? (prefs.modelByProvider[resolvedProviderInfo.id] ?? '') : '',
        prefs.effort,
    ), [resolvedProviderInfo, prefs.modelByProvider, prefs.effort]);

    const showEffortSelect = availableEfforts.length > 0 || (!providersResp && prefs.provider === 'auto');
    const effortOptions = availableEfforts.length > 0
        ? CHART_AI_EFFORT_OPTIONS.filter((opt) => availableEfforts.includes(opt.id))
        : CHART_AI_EFFORT_OPTIONS;
    const availableAlternatives = (providersResp?.providers ?? []).filter(
        (p) => p.available && p.id !== failedProvider,
    );
    const toggleSort = useCallback((key: string, overrideDir?: SortDir) => {
        const defaultDir = overrideDir ?? REVIEW_DEFAULT_SORT_DIR[key] ?? 'asc';
        setTableSort((prev) => nextSortState(prev, key, defaultDir));
    }, []);

    const effectiveTableSort = tableSort && !(privMoney && REVIEW_MONEY_SORT_KEYS.has(tableSort.key))
        ? tableSort
        : null;

    const sortedFills = useMemo(
        () =>
            sortRows(snapshot?.fills ?? [], effectiveTableSort, (row, key) =>
                key === 'time' ? taifexTimeSortKey(row.time, row.session, row.date) : row[key as keyof typeof row],
            ),
        [snapshot?.fills, effectiveTableSort],
    );
    const sortedRoundTrips = useMemo(
        () =>
            sortRows(snapshot?.round_trips ?? [], effectiveTableSort, (row, key) => {
                if (key === 'entry_time') return row.entry_at || row.entry_time;
                if (key === 'exit_time') return row.exit_at || row.exit_time;
                return row[key as keyof typeof row];
            }),
        [snapshot?.round_trips, effectiveTableSort],
    );
    const sortedOrders = useMemo(
        () =>
            sortRows(snapshot?.orders ?? [], effectiveTableSort, (row, key) =>
                key === 'time' ? taifexTimeSortKey(row.time, row.session, row.date) : row[key as keyof typeof row],
            ),
        [snapshot?.orders, effectiveTableSort],
    );
    const sortedPositions = useMemo(
        () => sortRows(snapshot?.positions ?? [], effectiveTableSort, (row, key) => row[key as keyof typeof row]),
        [snapshot?.positions, effectiveTableSort],
    );

    const activeEngineLabel = resolvedProviderInfo?.label
        ?? (prefs.provider === 'auto' ? 'AI 引擎' : prefs.provider);

    const selectCls = compact ? dialogStyles.panelSelectTrigger : dialogStyles.selectTrigger;
    const canAnalyze = hasSnapshotActivity(snapshot) && !loadingSummary && !analyzing;
    const m = snapshot?.metrics ?? (review?.source === source && review.date === date && (review.start_date ?? review.date) === startDate
        ? review.metrics
        : null);
    const periodText = startDate < date ? `${startDate} ~ ${date}` : date;
    const sectionStatus = Object.entries(snapshot?.section_status ?? {});
    const sectionUnavailable = (section: string) => sectionStatus.some(
        ([key, status]) => key.endsWith(`:${section}`) && ['error', 'partial', 'unavailable'].includes(status),
    );

    const handleCopy = async () => {
        if (!review || privMoney) return;
        const text = sanitizeText(formatTradeReviewForCopy(review));
        if (!text) return;
        try {
            await navigator.clipboard?.writeText(text);
            setCopied(true);
            if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
            copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
        } catch {
            // Clipboard unavailable in restricted contexts.
        }
    };

    const bannerText = source === 'broker'
        ? accountsResp?.mode === 'paper'
            ? 'Paper 模式唯讀讀取富邦真實交易資料 · 不可下單／改刪'
            : accountsResp?.mode === 'sandbox'
                ? '富邦 Sandbox 測試帳戶 · 唯讀交易檢討（不送單）'
                : '富邦真實交易資料 · 唯讀交易檢討'
        : '本機 Paper 模擬帳簿資料（非真實券商成交）';

    const realizedPrimary = m?.authoritative_realized_pnl !== null && m?.authoritative_realized_pnl !== undefined
        ? { label: '已實現損益', value: m.authoritative_realized_pnl, sub: '券商／帳簿權威' }
        : m?.estimated_intraday_gross_pnl !== null && m?.estimated_intraday_gross_pnl !== undefined
            ? { label: '盤中配對毛利估', value: m.estimated_intraday_gross_pnl, sub: '未扣費稅／不含隔夜' }
            : { label: '已實現損益', value: null, sub: '無已實現紀錄' };

    // 檢討報告本體：面板內與報告視窗共用。視窗裡詳細補充直接展開
    const renderReport = (inModal: boolean) => {
        if (!review) return null;
        return (
privMoney ? (
                            <div className={dialogStyles.emptyState}>金額遮罩已開啟，AI 檢討內容已隱藏。</div>
                        ) : review.review ? (
                            <>
                                <div className={styles.verdictCard} data-testid={inModal ? 'trade-review-modal-verdict' : 'trade-review-verdict'}>
                                    <span
                                        className={styles.gradeBadge[review.review.grade ?? 'none']}
                                        aria-label={`交易評等 ${review.review.grade ?? '未評等'}`}
                                    >
                                        {review.review.grade ?? '—'}
                                    </span>
                                    <div className={styles.verdictBody}>
                                        <Markdown remarkPlugins={[remarkGfm]}>
                                            {sanitizeText(review.review.verdict)}
                                        </Markdown>
                                    </div>
                                </div>

                                {review.review.strengths.length > 0 && (
                                    <div className={styles.listBlock}>
                                        <div className={styles.listTitle}>做得好的地方</div>
                                        <ul className={styles.listUl}>
                                            {review.review.strengths.map((item, i) => (
                                                <li key={i}>
                                                    <Markdown remarkPlugins={[remarkGfm]}>{sanitizeText(item)}</Markdown>
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                )}

                                {review.review.issues.length > 0 && (
                                    <div className={styles.listBlock}>
                                        <div className={styles.listTitle}>需要改進的問題</div>
                                        <ul className={styles.listUl}>
                                            {review.review.issues.map((item, i) => (
                                                <li key={i}>
                                                    <Markdown remarkPlugins={[remarkGfm]}>{sanitizeText(item)}</Markdown>
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                )}

                                {review.review.trade_notes.length > 0 && (
                                    <div className={styles.listBlock}>
                                        <div className={styles.listTitle}>關鍵交易點評</div>
                                        {review.review.trade_notes.map((note, i) => (
                                            <div key={i} className={styles.noteItem}>
                                                <span className={styles.noteTag[note.tag]}>
                                                    {note.tag === 'good' ? '佳' : note.tag === 'mistake' ? '失誤' : '注意'}
                                                </span>
                                                {(note.symbol || note.time_range) && (
                                                    <span className={styles.noteScope}>
                                                        {[note.symbol, note.time_range].filter(Boolean).join(' · ')}
                                                    </span>
                                                )}
                                                <div className={dialogStyles.briefContent}>
                                                    <Markdown remarkPlugins={[remarkGfm]}>
                                                        {sanitizeText(note.comment)}
                                                    </Markdown>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {review.review.action_items.length > 0 && (
                                    <div className={styles.listBlock}>
                                        <div className={styles.listTitle}>下個交易日行動清單</div>
                                        <ul className={styles.listUl}>
                                            {review.review.action_items.map((item, i) => (
                                                <li key={i}>
                                                    <Markdown remarkPlugins={[remarkGfm]}>{sanitizeText(item)}</Markdown>
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                )}

                                {review.analysis.trim() && (
                                    <>
                                        {!inModal && (
                                            <div className={dialogStyles.detailsToggle}>
                                                <Button
                                                    size="compact"
                                                    variant="ghost"
                                                    onClick={() => setShowDetails((prev) => !prev)}
                                                >
                                                    {showDetails ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                                                    {showDetails ? '收合詳細補充' : '展開詳細補充'}
                                                </Button>
                                            </div>
                                        )}
                                        {(inModal || showDetails) && (
                                            <div className={dialogStyles.markdownBody}>
                                                <Markdown remarkPlugins={[remarkGfm]}>
                                                    {sanitizeText(review.analysis)}
                                                </Markdown>
                                            </div>
                                        )}
                                    </>
                                )}
                            </>
                        ) : (
                            <div className={dialogStyles.markdownBody}>
                                <Markdown remarkPlugins={[remarkGfm]}>
                                    {sanitizeText(review.analysis)}
                                </Markdown>
                            </div>
                        )
        );
    };

    const followUps = review && !analyzing ? (
        <TradeReviewFollowUps
            key={review.id}
            review={review}
            asking={asking}
            engineLabel={activeEngineLabel}
            error={askError}
            onAsk={askQuestion}
            sanitizeText={sanitizeText}
        />
    ) : null;
    const reportModalOpen = showReportModal && !!review;

    const feeTaxTotal = m && m.total_fee !== null && m.total_tax !== null
        ? m.total_fee + m.total_tax
        : null;

    return (
        <>
            <div className={dialogStyles.controls}>
                <div
                    className={styles.safetyBanner[source === 'broker' ? 'readonly' : 'paper']}
                    data-testid="trade-review-safety-banner"
                >
                    <span>{bannerText}</span>
                    {snapshot && (
                        <span className={styles.kpiSub}>
                            {tradeReviewPeriodLabel(snapshot)} · {snapshot.accounts.length} 帳戶
                        </span>
                    )}
                </div>

                <div className={dialogStyles.controlRow}>
                    <label className={dialogStyles.controlField}>
                        <span>資料來源</span>
                        <SelectControl
                            aria-label="交易資料來源"
                            className={selectCls}
                            value={source}
                            onValueChange={(value) => setSource(value as TradeSource)}
                        >
                            <SelectOption value="broker">富邦真實交易（唯讀）</SelectOption>
                            <SelectOption value="paper">Paper 模擬帳簿</SelectOption>
                        </SelectControl>
                    </label>

                    <div className={dialogStyles.controlField}>
                        <span>日期</span>
                        <Input
                            aria-label="起始日期"
                            title={`起始日期（一次最多 ${TRADE_REVIEW_MAX_RANGE_DAYS} 天）`}
                            type="date"
                            max={todayStr()}
                            className={styles.dateInput}
                            value={startDate}
                            onChange={(e) => {
                                if (e.target.value) setStartDate(e.target.value);
                            }}
                        />
                        <span>至</span>
                        <Input
                            aria-label="結束日期"
                            title={`結束日期（一次最多 ${TRADE_REVIEW_MAX_RANGE_DAYS} 天）`}
                            type="date"
                            max={todayStr()}
                            className={styles.dateInput}
                            value={date}
                            onChange={(e) => {
                                if (e.target.value) setDate(e.target.value);
                            }}
                        />
                    </div>

                    <label className={dialogStyles.controlField}>
                        <span>帳戶</span>
                        <SelectControl
                            aria-label="交易帳戶"
                            className={selectCls}
                            value={accountKey}
                            onValueChange={setAccountKey}
                        >
                            <SelectOption value={ALL_ACCOUNTS_VALUE}>全部帳戶</SelectOption>
                            {availableAccounts.map((acc) => {
                                const key = accountKeyOf(acc);
                                const kindLabel = acc.account_type === 'S' ? '證券' : '期權';
                                return (
                                    <SelectOption key={key} value={key}>
                                        {`${kindLabel} ${maskAccountId(acc.broker_id, priv)}-${maskAccountId(acc.account_id, priv)}`}
                                    </SelectOption>
                                );
                            })}
                        </SelectControl>
                    </label>

                    <Button
                        size="compact"
                        variant="outline"
                        disabled={loadingSummary}
                        onClick={() => refreshSummary(true)}
                    >
                        <RefreshCw size={12} className={loadingSummary ? 'animate-spin' : undefined} />
                        重新讀取
                    </Button>
                </div>

                <div className={dialogStyles.controlRow}>
                    <label className={dialogStyles.controlField}>
                        <span>引擎</span>
                        <SelectControl
                            aria-label="AI 引擎"
                            className={selectCls}
                            value={resolvedProviderInfo?.id ?? (prefs.provider === 'auto' ? '' : prefs.provider)}
                            onValueChange={(value) => {
                                updatePrefs((prev) => ({ ...prev, provider: value as ChartAiProviderId }));
                            }}
                        >
                            <AiProviderOptions providers={providersResp?.providers ?? [
                                { id: 'agy', label: 'AGY (Antigravity CLI)', available: true },
                                { id: 'gemini_api', label: 'Gemini API', available: false },
                            ]} />
                        </SelectControl>
                    </label>

                    <label className={dialogStyles.controlField}>
                        <span>模型</span>
                        <SelectControl
                            aria-label="AI 模型"
                            className={selectCls}
                            value={currentModel || DEFAULT_MODEL_VALUE}
                            disabled={!resolvedProviderInfo}
                            onValueChange={(value) => {
                                if (!resolvedProviderInfo) return;
                                const modelValue = value === DEFAULT_MODEL_VALUE ? '' : value;
                                updatePrefs((prev) => ({
                                    ...prev,
                                    modelByProvider: {
                                        ...prev.modelByProvider,
                                        [resolvedProviderInfo.id]: modelValue,
                                    },
                                }));
                            }}
                        >
                            <SelectOption value={DEFAULT_MODEL_VALUE}>
                                {resolvedProviderInfo?.default_model
                                    ? `預設（${resolvedProviderInfo.default_model}）`
                                    : '預設模型'}
                            </SelectOption>
                            {(resolvedProviderInfo?.models ?? []).map((item) => (
                                <SelectOption key={item.id} value={item.id}>
                                    {item.label}
                                </SelectOption>
                            ))}
                        </SelectControl>
                    </label>

                    {showEffortSelect && (
                        <label className={dialogStyles.controlField}>
                            <span>推理</span>
                            <SelectControl
                                aria-label="推理強度"
                                className={selectCls}
                                value={effectiveEffort}
                                onValueChange={(value) => {
                                    updatePrefs((prev) => ({ ...prev, effort: value as ChartAiEffort }));
                                }}
                            >
                                {effortOptions.map((opt) => (
                                    <SelectOption key={opt.id} value={opt.id}>
                                        {opt.label}
                                    </SelectOption>
                                ))}
                            </SelectControl>
                        </label>
                    )}

                    <label className={dialogStyles.checkboxLabel}>
                        <Checkbox
                            aria-label="附帶當日 5 分 K 脈絡"
                            checked={includeMarketContext}
                            onCheckedChange={(checked) => setIncludeMarketContext(checked === true)}
                        />
                        <span>附帶當日 5 分 K 脈絡</span>
                    </label>
                </div>

                <div className={dialogStyles.controlRow}>
                    <div className={dialogStyles.focusGroup} role="group" aria-label="檢討視角">
                        {TRADE_REVIEW_FOCUS_OPTIONS.map((opt) => (
                            <Button
                                key={opt.id}
                                size="compact"
                                variant="outline"
                                aria-pressed={focus === opt.id}
                                className={dialogStyles.focusBtn[focus === opt.id ? 'active' : 'normal']}
                                onClick={() => setFocus(opt.id)}
                            >
                                {opt.label}
                            </Button>
                        ))}
                    </div>
                </div>

                {source === 'broker' && (
                    <div>
                        <Button
                            size="compact"
                            variant="ghost"
                            className={styles.costToggle}
                            aria-expanded={showCost}
                            title="手續費（元／口，來回）與期交稅率，用於估算配對損益"
                            onClick={() => {
                                const next = !showCost;
                                setShowCost(next);
                                writeCostOpen(next);
                            }}
                        >
                            {showCost ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                            <span>手續費／期交稅</span>
                            {!showCost && <span className={styles.costSummary}>{costSummary}</span>}
                        </Button>
                        {showCost && <FuturesCostFields className={styles.costFields} />}
                    </div>
                )}

                <div className={dialogStyles.promptRow}>
                    <Input
                        aria-label="今日心態或交易筆記"
                        className={dialogStyles.promptInput}
                        value={userNotes}
                        maxLength={1000}
                        placeholder="今日心態／交易筆記（選填，例如：早盤追價停損慢、尾盤守住紀律）"
                        onChange={(e) => setUserNotes(e.target.value)}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing && canAnalyze) {
                                e.preventDefault();
                                runReview();
                            }
                        }}
                    />
                    {analyzing ? (
                        <Button size="sm" variant="outline" onClick={cancelReview}>
                            取消
                        </Button>
                    ) : (
                        <Button
                            size="sm"
                            variant="default"
                            disabled={!canAnalyze}
                            onClick={() => runReview()}
                        >
                            <Sparkles size={13} />
                            {review ? '重新檢討' : '開始 AI 檢討'}
                        </Button>
                    )}
                </div>

                {resolvedProviderInfo && !resolvedProviderInfo.available && resolvedProviderInfo.reason && (
                    <div className={dialogStyles.providerHint}>{resolvedProviderInfo.reason}</div>
                )}
                {providersError && (
                    <div className={dialogStyles.providerHint}>無法讀取本機引擎清單：{providersError}</div>
                )}
                {accountsError && (
                    <div className={dialogStyles.providerHint}>無法讀取交易帳戶：{sanitizeText(accountsError)}</div>
                )}
            </div>

            <div className={cn(dialogStyles.body, compact && dialogStyles.panelBody, expanded && dialogStyles.expandedBody)}>
                {(loadingSummary || analyzing || loadingProviders) && (
                    <div className={dialogStyles.statusBar} role="status">
                        <span className={dialogStyles.statusLeft}>
                            <Loader2 size={14} className={`${dialogStyles.spinner} animate-spin`} aria-hidden />
                            {analyzing
                                ? `正在以 ${activeEngineLabel} 分析 ${periodText} 交易紀錄（${elapsedSec}s）…`
                                : loadingSummary
                                    ? `正在讀取 ${periodText} 交易資料…`
                                    : '正在檢查本機 AI 引擎…'}
                        </span>
                        {analyzing && (
                            <Button size="compact" variant="ghost" onClick={cancelReview}>
                                停止
                            </Button>
                        )}
                    </div>
                )}

                {summaryError && (
                    <div className={dialogStyles.errorBox} role="alert">
                        <div className={dialogStyles.statusLeft}>
                            <ShieldAlert size={14} aria-hidden />
                            <span>{sanitizeText(summaryError)}</span>
                        </div>
                    </div>
                )}

                {reviewError && (
                    <div className={dialogStyles.errorBox} role="alert">
                        <div className={dialogStyles.statusLeft}>
                            <AlertTriangle size={14} aria-hidden />
                            <span>{sanitizeText(reviewError)}</span>
                        </div>
                        {availableAlternatives.length > 0 && (
                            <div className={dialogStyles.errorActions}>
                                {availableAlternatives.map((alt) => (
                                    <Button
                                        key={alt.id}
                                        size="compact"
                                        variant="outline"
                                        onClick={() => {
                                            updatePrefs((prev) => ({ ...prev, provider: alt.id }));
                                            runReview(alt.id);
                                        }}
                                    >
                                        改用 {alt.label} 重試
                                    </Button>
                                ))}
                            </div>
                        )}
                    </div>
                )}

                {m && (
                    <div className={styles.kpiGrid} data-testid="trade-review-kpis">
                        <div className={styles.kpiCard}>
                            <span className={styles.kpiLabel}>委託 / 成交</span>
                            <span className={styles.kpiValue.neutral}>
                                {m.order_count} 筆 / {m.fill_count} 筆
                            </span>
                            <span className={styles.kpiSub}>
                                {m.cancel_rate !== null ? `撤單 ${(m.cancel_rate * 100).toFixed(0)}%` : '撤單率 —'}
                            </span>
                        </div>
                        <div className={styles.kpiCard}>
                            <span className={styles.kpiLabel}>{realizedPrimary.label}</span>
                            <span className={styles.kpiValue[privMoney ? 'neutral' : dirTone(realizedPrimary.value)]}>
                                {realizedPrimary.value !== null
                                    ? maskMoney(fmtSigned(realizedPrimary.value, 0), privMoney)
                                    : '—'}
                            </span>
                            <span className={styles.kpiSub}>{realizedPrimary.sub}</span>
                        </div>
                        <div className={styles.kpiCard}>
                            <span className={styles.kpiLabel}>未實現損益</span>
                            <span className={styles.kpiValue[privMoney ? 'neutral' : dirTone(m.authoritative_unrealized_pnl)]}>
                                {m.authoritative_unrealized_pnl !== null
                                    ? maskMoney(fmtSigned(m.authoritative_unrealized_pnl, 0), privMoney)
                                    : '—'}
                            </span>
                            <span className={styles.kpiSub}>{snapshot?.is_today ? '現有部位' : '歷史日不提供'}</span>
                        </div>
                        <div className={styles.kpiCard}>
                            <span className={styles.kpiLabel}>{source === 'broker' ? '估算費稅' : '來源費稅'}</span>
                            <span className={styles.kpiValue.neutral}>
                                {feeTaxTotal !== null ? maskMoney(fmtMoney(Math.round(feeTaxTotal)), privMoney) : '—'}
                            </span>
                            <span className={styles.kpiSub}>
                                {m.total_fee !== null || m.total_tax !== null
                                    ? `費 ${m.total_fee === null ? '—' : maskMoney(fmtMoney(Math.round(m.total_fee)), privMoney)} / 稅 ${m.total_tax === null ? '—' : maskMoney(fmtMoney(Math.round(m.total_tax)), privMoney)}`
                                    : '來源未提供'}
                            </span>
                        </div>
                        <div className={styles.kpiCard}>
                            <span className={styles.kpiLabel}>盤中配對勝率</span>
                            <span className={styles.kpiValue.neutral}>
                                {m.round_trip_count > 0 && m.win_rate !== null
                                    ? `${(m.win_rate * 100).toFixed(0)}%`
                                    : '—'}
                            </span>
                            <span className={styles.kpiSub}>
                                {m.round_trip_count > 0
                                    ? `${m.win_count}勝 ${m.loss_count}負 · ${m.round_trip_count}段`
                                    : '無盤中配對'}
                            </span>
                        </div>
                    </div>
                )}

                {snapshot && snapshot.warnings.length > 0 && (
                    <div className={dialogStyles.warningBox}>
                        {snapshot.warnings.map((w) => sanitizeText(w)).join('；')}
                    </div>
                )}

                {snapshot && hasSnapshotActivity(snapshot) && (
                    <section className={styles.sectionCard} aria-label="當日交易資料明細">
                        <div className={styles.sectionHeader}>
                            <div className={styles.subTabs} role="tablist" aria-label="交易資料頁籤">
                                <Button
                                    size="compact"
                                    variant="outline"
                                    aria-pressed={detailTab === 'fills'}
                                    className={dialogStyles.focusBtn[detailTab === 'fills' ? 'active' : 'normal']}
                                    onClick={() => { setDetailTab('fills'); setTableSort(null); setShowTables(true); }}
                                >
                                    成交明細 ({snapshot.fills.length})
                                </Button>
                                <Button
                                    size="compact"
                                    variant="outline"
                                    aria-pressed={detailTab === 'round_trips'}
                                    className={dialogStyles.focusBtn[detailTab === 'round_trips' ? 'active' : 'normal']}
                                    onClick={() => { setDetailTab('round_trips'); setTableSort(null); setShowTables(true); }}
                                >
                                    配對交易段 ({snapshot.round_trips.length})
                                </Button>
                                <Button
                                    size="compact"
                                    variant="outline"
                                    aria-pressed={detailTab === 'orders'}
                                    className={dialogStyles.focusBtn[detailTab === 'orders' ? 'active' : 'normal']}
                                    onClick={() => { setDetailTab('orders'); setTableSort(null); setShowTables(true); }}
                                >
                                    當日委託 ({snapshot.orders.length})
                                </Button>
                                <Button
                                    size="compact"
                                    variant="outline"
                                    aria-pressed={detailTab === 'positions'}
                                    className={dialogStyles.focusBtn[detailTab === 'positions' ? 'active' : 'normal']}
                                    onClick={() => { setDetailTab('positions'); setTableSort(null); setShowTables(true); }}
                                >
                                    目前持倉 ({snapshot.positions.length})
                                </Button>
                            </div>
                            <Button size="compact" variant="ghost" onClick={() => setShowTables((prev) => !prev)}>
                                {showTables ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                                {showTables ? '收合明細' : '顯示明細'}
                            </Button>
                        </div>

                        {showTables && detailTab === 'round_trips' && snapshot.round_trips.length > 1 && (
                            <div className={styles.sortBar} role="group" aria-label="配對交易段快速排序">
                                <span className={styles.sortLabel}>快速排序：</span>
                                {ROUND_TRIP_QUICK_SORTS
                                    .filter((opt) => !(privMoney && REVIEW_MONEY_SORT_KEYS.has(opt.key)))
                                    .map((opt) => {
                                        const active = effectiveTableSort?.key === opt.key;
                                        return (
                                            <Button
                                                key={opt.key}
                                                size="compact"
                                                variant={active ? 'secondary' : 'outline'}
                                                aria-pressed={active}
                                                onClick={() => toggleSort(opt.key, opt.defaultDir)}
                                            >
                                                {opt.label}
                                                {active ? (effectiveTableSort.dir === 'desc' ? ' ↓' : ' ↑') : ''}
                                            </Button>
                                        );
                                    })}
                                {effectiveTableSort && (
                                    <Button size="compact" variant="ghost" onClick={() => setTableSort(null)}>
                                        恢復預設
                                    </Button>
                                )}
                            </div>
                        )}

                        {showTables && (
                            <div className={styles.tableWrap}>
                                {detailTab === 'fills' && (
                                    <table className={styles.table}>
                                        <thead>
                                            <tr>
                                                <SortableTh colKey="time" label="時間" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="code" label="商品" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="side" label="買賣" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="price" label="成交價" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="quantity" label="數量" sort={effectiveTableSort} disabled={privMoney} onToggle={toggleSort} />
                                                <SortableTh colKey="range_pct" label="位階 / 較開" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="after_15m_move" label="15m / 30m 後" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="anonymized_account" label="帳戶" sort={effectiveTableSort} onToggle={toggleSort} />
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {sortedFills.length === 0 ? (
                                                <tr><td className={styles.td} colSpan={8}>{sectionUnavailable('fills') ? '成交明細取得不完整' : '當日無成交明細'}</td></tr>
                                            ) : sortedFills.map((f) => (
                                                <tr key={f.id}>
                                                    <td className={styles.td} title={[f.date, f.time].filter(Boolean).join(' ') || undefined}>{compactDateTime(f.date, f.time, snapshot?.date)}</td>
                                                    <td className={styles.td}>{f.code}</td>
                                                    <td className={styles.tdDir[f.side === 'Buy' ? 'up' : 'down']}>
                                                        {f.side === 'Buy' ? '買' : '賣'}
                                                    </td>
                                                    <td className={styles.td}>{fmtPrice(f.price)}</td>
                                                    <td className={styles.td}>{maskMoney(`${f.quantity} ${f.unit}`, privMoney)}</td>
                                                    <td className={styles.td} title={fillPositionTitle(f)}>{fillPositionText(f)}</td>
                                                    <td className={styles.td}>
                                                        {f.after_15m_move !== undefined || f.after_30m_move !== undefined
                                                            ? `${f.after_15m_move !== undefined ? fmtSigned(f.after_15m_move, 1) : '—'} / ${f.after_30m_move !== undefined ? fmtSigned(f.after_30m_move, 1) : '—'}`
                                                            : '—'}
                                                    </td>
                                                    <td className={styles.td}>{f.anonymized_account}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                )}

                                {detailTab === 'round_trips' && (
                                    <table className={styles.table}>
                                        <thead>
                                            <tr>
                                                <SortableTh colKey="code" label="商品" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="direction" label="方向" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="quantity" label="數量" sort={effectiveTableSort} disabled={privMoney} onToggle={toggleSort} />
                                                <SortableTh colKey="entry_time" label="進場" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="exit_time" label="出場" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="holding_minutes" label="持有" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="estimated_gross_pnl" label="毛利估" sort={effectiveTableSort} disabled={privMoney} onToggle={toggleSort} />
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {sortedRoundTrips.length === 0 ? (
                                                <tr><td className={styles.td} colSpan={7}>無當日同向配對交易段（可能為隔夜留倉或單邊部位）</td></tr>
                                            ) : sortedRoundTrips.map((rt, idx) => (
                                                <tr key={`${rt.code}-${rt.entry_time}-${rt.exit_time}-${idx}`}>
                                                    <td className={styles.td}>{rt.code}</td>
                                                    <td className={styles.tdDir[rt.direction === 'long' ? 'up' : 'down']}>
                                                        {rt.direction === 'long' ? '做多' : '做空'}
                                                    </td>
                                                    <td className={styles.td}>{maskMoney(`${rt.quantity} ${rt.unit}`, privMoney)}</td>
                                                    <td className={styles.td} title={rt.entry_at || undefined}>{rt.entry_at ? compactSessionTime(rt.entry_at, snapshot?.date) : compactDateTime(undefined, rt.entry_time)} @ {fmtPrice(rt.entry_price)}</td>
                                                    <td className={styles.td} title={rt.exit_at || undefined}>{rt.exit_at ? compactSessionTime(rt.exit_at, snapshot?.date) : compactDateTime(undefined, rt.exit_time)} @ {fmtPrice(rt.exit_price)}</td>
                                                    <td className={styles.td}>{rt.holding_minutes !== null ? `${rt.holding_minutes} 分` : '—'}</td>
                                                    <td className={styles.tdDir[privMoney ? 'neutral' : dirTone(rt.estimated_gross_pnl)]}>
                                                        {rt.estimated_gross_pnl !== null
                                                            ? maskMoney(fmtSigned(rt.estimated_gross_pnl, 0), privMoney)
                                                            : '—'}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                )}

                                {detailTab === 'orders' && (
                                    <table className={styles.table}>
                                        <thead>
                                            <tr>
                                                <SortableTh colKey="time" label="時間" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="code" label="商品" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="side" label="買賣" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="price" label="價格" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="filled_quantity" label="委託/成交" sort={effectiveTableSort} disabled={privMoney} onToggle={toggleSort} />
                                                <SortableTh colKey="status" label="狀態" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="message" label="訊息" sort={effectiveTableSort} onToggle={toggleSort} />
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {sortedOrders.length === 0 ? (
                                                <tr><td className={styles.td} colSpan={7}>{sectionUnavailable('orders') ? '委託紀錄取得不完整' : '當日無委託紀錄'}</td></tr>
                                            ) : sortedOrders.map((o) => (
                                                <tr key={o.id}>
                                                    <td className={styles.td} title={[o.date, o.time].filter(Boolean).join(' ') || undefined}>{compactDateTime(o.date, o.time, snapshot?.date)}</td>
                                                    <td className={styles.td}>{o.code}</td>
                                                    <td className={styles.tdDir[o.side === 'Buy' ? 'up' : 'down']}>
                                                        {o.side === 'Buy' ? '買' : '賣'}
                                                    </td>
                                                    <td className={styles.td}>{fmtPrice(o.price)}</td>
                                                    <td className={styles.td}>{maskMoney(`${o.filled_quantity}/${o.quantity} ${o.unit}`, privMoney)}</td>
                                                    <td className={styles.td}>{o.status}</td>
                                                    <td className={styles.td}>{sanitizeText(o.message || '—')}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                )}

                                {detailTab === 'positions' && (
                                    <table className={styles.table}>
                                        <thead>
                                            <tr>
                                                <SortableTh colKey="code" label="商品" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="direction" label="方向" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="quantity" label="數量" sort={effectiveTableSort} disabled={privMoney} onToggle={toggleSort} />
                                                <SortableTh colKey="cost_price" label="成本價" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="market_price" label="現價" sort={effectiveTableSort} onToggle={toggleSort} />
                                                <SortableTh colKey="unrealized_pnl" label="未實現損益" sort={effectiveTableSort} disabled={privMoney} onToggle={toggleSort} />
                                                <SortableTh colKey="anonymized_account" label="帳戶" sort={effectiveTableSort} onToggle={toggleSort} />
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {sortedPositions.length === 0 ? (
                                                <tr><td className={styles.td} colSpan={7}>目前無未平倉部位</td></tr>
                                            ) : sortedPositions.map((p, idx) => (
                                                <tr key={`${p.account_key}-${p.code}-${idx}`}>
                                                    <td className={styles.td}>{p.code}</td>
                                                    <td className={styles.tdDir[p.direction === 'Buy' ? 'up' : 'down']}>
                                                        {p.direction === 'Buy' ? '多' : '空'}
                                                    </td>
                                                    <td className={styles.td}>{maskMoney(`${p.quantity} ${p.unit}`, privMoney)}</td>
                                                    <td className={styles.td}>{fmtPrice(p.cost_price)}</td>
                                                    <td className={styles.td}>{p.market_price !== null ? fmtPrice(p.market_price) : '—'}</td>
                                                    <td className={styles.tdDir[privMoney ? 'neutral' : dirTone(p.unrealized_pnl)]}>
                                                        {p.unrealized_pnl !== null
                                                            ? maskMoney(fmtSigned(p.unrealized_pnl, 0), privMoney)
                                                            : '—'}
                                                    </td>
                                                    <td className={styles.td}>{p.anonymized_account}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                )}
                            </div>
                        )}
                    </section>
                )}

                {snapshot && !hasSnapshotActivity(snapshot) && !loadingSummary && !summaryError && (
                    <div className={dialogStyles.emptyState}>
                        {sectionUnavailable('fills') || sectionUnavailable('orders') || sectionUnavailable('positions')
                            ? `${tradeReviewPeriodLabel(snapshot)} 交易資料取得不完整，請參考查詢提示。`
                            : `${tradeReviewPeriodLabel(snapshot)} 查無任何委託、成交或持倉資料；可切換日期或資料來源後重新讀取。`}
                    </div>
                )}

                {review && (
                    <>
                        <div className={dialogStyles.metaRow}>
                            <div className={dialogStyles.metaItems}>
                                <span>{review.provider_label}</span>
                                {review.model && <span>模型 {review.model}</span>}
                                <span>{tradeReviewPeriodLabel(review)}</span>
                                <span>{review.source === 'broker' ? '富邦真實交易' : 'Paper 模擬'}</span>
                                <span>{review.duration_seconds}s</span>
                            </div>
                            <div className={dialogStyles.metaActions}>
                                <Button
                                    size="compact"
                                    variant="outline"
                                    title="在視窗中檢視這份檢討報告"
                                    onClick={() => setShowReportModal(true)}
                                >
                                    <Maximize2 size={12} />
                                    視窗檢視
                                </Button>
                                <Button size="compact" variant="outline" disabled={privMoney} onClick={() => void handleCopy()}>
                                    {copied ? <Check size={12} /> : <Copy size={12} />}
                                    {copied ? '已複製' : '複製檢討報告'}
                                </Button>
                            </div>
                        </div>

                        {renderReport(false)}
                    </>
                )}

                {/* 報告視窗開著時追問區移到視窗裡，避免同一份問答出現兩次 */}
                {!reportModalOpen && followUps}

                {review && (
                    <TerminalDialog
                        open={reportModalOpen}
                        onClose={() => setShowReportModal(false)}
                        title="交易檢討報告"
                        className={dialogStyles.dialog}
                    >
                        <div className={dialogStyles.header}>
                            <div className={dialogStyles.titleGroup}>
                                <ClipboardList size={16} className={dialogStyles.titleIcon} aria-hidden />
                                <span className={dialogStyles.titleText}>
                                    交易檢討報告 · {tradeReviewPeriodLabel(review)}
                                </span>
                                <span className={dialogStyles.contextBadge}>
                                    {review.source === 'broker' ? '富邦真實交易（唯讀）' : 'Paper 模擬'}
                                </span>
                            </div>
                            <div className={dialogStyles.headerActions}>
                                <Button size="compact" variant="outline" disabled={privMoney} onClick={() => void handleCopy()}>
                                    {copied ? <Check size={12} /> : <Copy size={12} />}
                                    {copied ? '已複製' : '複製'}
                                </Button>
                                <Button
                                    size="compact-icon"
                                    variant="ghost"
                                    className={dialogStyles.closeBtn}
                                    onClick={() => setShowReportModal(false)}
                                    aria-label="關閉交易檢討報告"
                                >
                                    <X size={15} />
                                </Button>
                            </div>
                        </div>
                        <div className={dialogStyles.body}>
                            <div className={dialogStyles.metaRow}>
                                <div className={dialogStyles.metaItems}>
                                    <span>{review.provider_label}</span>
                                    {review.model && <span>模型 {review.model}</span>}
                                    <span>{review.account_scope}</span>
                                    <span>{review.duration_seconds}s</span>
                                </div>
                            </div>
                            {reportModalOpen && renderReport(true)}
                            {reportModalOpen && followUps}
                        </div>
                        <div className={dialogStyles.footer}>
                            <span>僅供本機交易檢討參考，不構成投資建議。</span>
                            <span>按 Esc 關閉</span>
                        </div>
                    </TerminalDialog>
                )}

                {!analyzing && !review && !reviewError && hasSnapshotActivity(snapshot) && (
                    <div className={dialogStyles.emptyState}>
                        已載入 {snapshot ? tradeReviewPeriodLabel(snapshot) : ''} 交易資料，可輸入今日筆記並按「開始 AI 檢討」產出檢討報告。
                    </div>
                )}

                <section className={styles.sectionCard} aria-label="歷史檢討紀錄">
                    <div className={styles.sectionHeader}>
                        <Button size="compact" variant="ghost" onClick={() => setShowHistory((prev) => !prev)}>
                            <History size={12} />
                            歷史檢討紀錄 ({history.length})
                            {showHistory ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        </Button>
                        {loadingHistory && <span className={styles.kpiSub}>載入中…</span>}
                    </div>
                    {showHistory && (
                        history.length === 0 ? (
                            <span className={styles.kpiSub}>尚無已保存的交易檢討紀錄</span>
                        ) : (
                            <div className={styles.historyList}>
                                {history.map((item) => (
                                    <div key={item.id} className={styles.historyRow}>
                                        <Button
                                            size="compact"
                                            variant="ghost"
                                            className={styles.historyLoadBtn}
                                            onClick={() => selectReview(item)}
                                        >
                                            <span>{tradeReviewPeriodLabel(item)}</span>
                                            <span>{item.review?.grade ? `[${item.review.grade}]` : ''}</span>
                                            <span className={styles.historyVerdict}>
                                                {privMoney ? '檢討報告' : sanitizeText(item.review?.verdict || item.analysis.slice(0, 60) || '檢討報告')}
                                            </span>
                                        </Button>
                                        <Button
                                            size="compact-icon"
                                            variant="ghost"
                                            aria-label="刪除檢討紀錄"
                                            title="刪除此筆檢討紀錄"
                                            onClick={() => removeHistoryItem(item.id)}
                                        >
                                            <Trash2 size={12} />
                                        </Button>
                                    </div>
                                ))}
                            </div>
                        )
                    )}
                </section>
            </div>
        </>
    );
}

/** Standalone convenience wrapper for direct rendering without a lifted controller. */
export function TradeReviewWorkspace({
    active = true,
    compact = false,
    expanded = false,
}: {
    active?: boolean;
    compact?: boolean;
    expanded?: boolean;
}) {
    const controller = useTradeReviewController({ active });
    return <TradeReviewView controller={controller} compact={compact} expanded={expanded} />;
}

/** Expanded modal dialog sharing the caller's TradeReviewController state. */
export function TradeReviewDialog({
    open,
    onClose,
    controller,
}: {
    open: boolean;
    onClose: () => void;
    controller: TradeReviewController;
}) {
    return (
        <TerminalDialog
            open={open}
            onClose={onClose}
            title="AI 當日交易檢討"
            className={cn(dialogStyles.dialog, dialogStyles.dialogExpanded)}
        >
            <div className={dialogStyles.header}>
                <div className={dialogStyles.titleGroup}>
                    <ClipboardList size={16} className={dialogStyles.titleIcon} aria-hidden />
                    <span className={dialogStyles.titleText}>
                        AI 交易檢討 · {controller.startDate < controller.date ? `${controller.startDate} ~ ` : ''}{controller.date}
                    </span>
                    <span className={dialogStyles.contextBadge}>
                        {controller.source === 'broker' ? '富邦真實交易（唯讀）' : 'Paper 模擬'}
                    </span>
                </div>
                <div className={dialogStyles.headerActions}>
                    <Button
                        size="compact-icon"
                        variant="ghost"
                        className={dialogStyles.closeBtn}
                        onClick={onClose}
                        aria-label="關閉 AI 交易檢討"
                    >
                        <X size={15} />
                    </Button>
                </div>
            </div>

            <TradeReviewView controller={controller} expanded={true} />

            <div className={dialogStyles.footer}>
                <span>僅供本機交易檢討參考，不構成投資建議，Paper 模式不送出券商委託。</span>
                <span>按 Esc 關閉</span>
            </div>
        </TerminalDialog>
    );
}
