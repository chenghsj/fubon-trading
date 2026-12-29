import { getTradingState, subscribeTradingState } from '../lib/trading-state';
import { ZoneLayer, type ZoneLayerItem } from '../lib/chart-zone-layer';
import { headerInsetPx, withHeaderInset, type AutoscaleProvider } from '../lib/pane-header-inset';
import { msUntilClosed } from '../lib/chart-structures';
import { Button } from '@/components/ui/button';
import { BrokerExitDialog, type BrokerExitDraft } from './broker-exit-dialog';
import { useExitNoConfirm } from '../lib/broker-exit-prefs';
import { RefreshButton } from './refresh-button';
import {
    appendTrade, availableDays, barsForWindow, compatibleHistory,
    historyTimeframe, prependPage, type MinuteHistory,
} from '../lib/chart-minute-history';
import { appendLiveTrade, createLiveBarAggregator, liveBucket, type LiveBarAggregator } from '../lib/live-bars';
import { logicalToTime, timeToLogical } from '../lib/chart-drawing-geometry';
import { getApiBase } from '../lib/runtime';
import { fetchChartHistory, nextChartHistoryRevision } from '../lib/chart-history';
import { createPendingNightRetry } from '../lib/pending-night-retry';
import { useMarketSessionVersion } from '../lib/market-session';
// src/components/candle-chart.tsx — K-bar candlestick + volume chart
// (lightweight-charts v5), live-updated from the SSE tick stream.

import {
    AreaSeries,
    CandlestickSeries,
    ColorType,
    createChart,
    CrosshairMode,
    HistogramSeries,
    LineSeries,
    LineStyle,
    PriceScaleMode,
    TickMarkType,
    type IChartApi,
    type IPriceLine,
    type ISeriesApi,
    type MouseEventParams,
    type SeriesDataItemTypeMap,
    type Time,
    type UTCTimestamp,
} from 'lightweight-charts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
    DEFAULT_CHART_INTERVAL,
    isChartInterval,
    type ChartInterval,
} from '../lib/workspace';
import {
    chartHasFocus,
    isTypingTarget,
    orderLockKeyOf,
    useChartDrawings,
    type ChartDrawingsApi,
} from '../hooks/use-chart-drawings';
import {
    takeDrawingNotices,
    takeDrawingSaveErrorNotice,
    useDrawingNotices,
    useDrawingsSaveFailed,
} from '../lib/chart-drawings';
import { useQuote } from '../hooks/use-stream';
import { useStreamReconnect } from '../hooks/use-stream-reconnect';
import { useChartPointer, type ChartPointer } from '../hooks/use-chart-pointer';
import { useOrderLineDrag } from '../hooks/use-order-line-drag';
import {
    colorWithOpacity,
    DEF_BY_TYPE,
    outputStyle,
    saveInstances,
} from '../lib/indicator-defs';
import { requiredMABars, type HistoryPaging } from '../lib/ma-history';
import { useMAHistoryBackfill } from '../hooks/use-ma-history-backfill';
import { MAHistoryNotice } from './ma-history-notice';
import {
    daySessionLabel,
    hasNightSession,
    isDaySessionLabel,
    parseChartSessionMode,
    type ChartSessionMode,
    supportsSessionSplit,
    type SessionContractLike,
} from '../lib/intraday-session';
import {
    IndicatorDialog,
    IndicatorSettingsModal,
} from './indicator-dialog';
import type { IndicatorPoint } from '../lib/indicators';
import { setHoverPickedPrice } from '../lib/price-sync';
import { baseMode, getChartColors, useThemeSettings, themeKey as themeKeyOf } from '../lib/theme-store';
import { chartGridOptions, useChartGridStyle } from '../lib/chart-grid-prefs';
import {
    bandColors,
    bandRangeIn,
    PriceBandPrimitive,
    type PriceBandPoint,
} from '../lib/price-band';
import { addIndicatorLineSeries } from '../lib/gapped-line';
import { notify } from '../lib/trade';
import type { BrokerExitLine } from '../lib/broker-exit-lines';
import { knownServerInfo } from '../lib/server-info-store';
import { brokerCapabilities } from '../lib/broker-capabilities';
import {
    chartModeHint,
    type ChartOrderPanelState,
} from '../lib/chart-order-settings';
import { getRiskSettings, setRiskSettings, subscribeRiskSettings } from '../lib/risk';
import { useTriggers } from '../lib/trigger-engine';
import type { ContractBase } from '../lib/types/contract';
import type { Candle } from '../lib/types/market';
import type { Trade } from '../lib/types/order';
import { remainingWorkingOrderQuantity } from '../lib/working-order-quantity';
import {
    aggregate,
    calendarHistoryDays,
    dateStrOffset,
    kbarsToCandles,
    wallClockToUtc
} from '../lib/utils/kbars';
import { roundToTick, tickDecimals, tickSizeFor } from '../lib/utils/ticksize';
import { createPriceFormatSync } from '../lib/chart-price-format';
import { useTickBandsVersion } from '../lib/tick-bands';
import { useChartCrosshairFree } from '../lib/chart-price-prefs';
import {
    attachPanAutoScale, dragScrollEnabled, isMainPlotPoint, isPriceZoomWheel, wheelDeltaPx, wheelScaleEnabled, logZoomBase, setLogPriceRange, wheelZoomFactor, zoomLogPriceRange, zoomPriceRange,
    type LogRangeMemo,
} from '../lib/price-axis-zoom';
import { attachAxisDragBlock, PriceBarLock } from '../lib/price-bar-lock';
import { createOhlcStore } from '../lib/ohlc-legend';
import { HighLowLayer } from '../lib/chart-highlow';
import {
    volumeAtTime,
    VOL_PROFILE_ROWS,
    VolProfileLayer,
} from '../lib/chart-vol-profile';
import { useVolProfileDensity } from '../lib/chart-vol-profile-prefs';
import { PivotLayer, type PivotSessionOptions } from '../lib/chart-pivot-levels';
import { OhlcLegend } from './ohlc-legend';
import { MaLegend } from './ma-legend';
import { indicatorPeers } from '../lib/indicator-order';
import { ChartIntervalToolbar } from './chart-interval-toolbar';
import { maReadout, type MaDirection } from '../lib/ma-readout';
import * as styles from './candle-chart.css';
import { ChartDrawingOverlays, ChartDrawingTools, ChartObjectList } from './chart-drawing-tools';
import { toolDef } from '../lib/chart-drawings';
import { AsyncStatus } from './async-status';
import * as panel from './panel.css';
import {
    DRAW_HINT, drawingPnlPerPoint, highLowColors, INDICATOR_TIMEFRAMES, MAX_HISTORY_DAYS, PIVOT_COLOR, TIMEFRAMES,
    volProfileColors, type TradeMode,
} from '../lib/candle-chart-shared';
import { createChartClickHandler } from '../lib/chart-click-order';
import { useChartAiSource } from '../hooks/use-chart-ai-source';
import { useChartOrderSettings } from '../hooks/use-chart-order-settings';
import { useBrokerExitLines } from '../hooks/use-broker-exit-lines';
import { useBrokerExitPriceLines, useTriggerLines, useWorkingOrderLines, type ExitLineHandle } from '../hooks/use-chart-price-lines';
import { adjustExitDraft, exitAdjustProblem, exitReplaceCheck } from '../lib/broker-exit-adjust';
import { useControlledToggle } from '../hooks/use-controlled-toggle';
import { useIndicatorInstances } from '../hooks/use-indicator-instances';
import { ChartOrderList } from './candle-chart-order-list';
import { ChartTradeControls, ChartViewToggles } from './candle-chart-toolbar';
import { IndicatorLegendRow } from './indicator-legend-row';


export type { ChartSessionMode };

const NO_EXIT_LINES: BrokerExitLine[] = [];

export function CandleChart({
    panelId,
    contract,
    trades = [],
    onOrdersChanged,
    sessionMode: sessionModeProp,
    onSessionModeChange,
    interval: intervalProp,
    onIntervalChange,
    orderSettings: orderSettingsProp,
    onOrderSettingsChange,
    showOhlc: showOhlcProp,
    onShowOhlcChange,
    showHighLow: showHighLowProp,
    onShowHighLowChange,
    showVolProfile: showVolProfileProp,
    onShowVolProfileChange,
    showPivot: showPivotProp,
    onShowPivotChange,
    logScale: logScaleProp,
    onLogScaleChange,
}: {
    panelId?: string;
    contract: ContractBase;
    trades?: Trade[];
    onOrdersChanged?: () => void;
    // 全盤 / 僅日盤。有 onSessionModeChange（主視窗 block）時是受控值
    // — 缺省 = 全盤，換版面沒帶欄位就回全盤；沒有時（彈出視窗）只當
    // 初始值，之後用元件內 state
    sessionMode?: ChartSessionMode;
    onSessionModeChange?: (mode: ChartSessionMode) => void;
    // K 線週期（#331）：有 onIntervalChange（主視窗 block）時是受控值、跟版面
    // 一起存 — 缺省 = 5m；沒有時（彈出視窗）只當初始值
    interval?: ChartInterval;
    onIntervalChange?: (interval: ChartInterval) => void;
    // 圖表下單設定（#204）：有 onOrderSettingsChange（主視窗 block）時跟版面
    // 一起存；沒有時（彈出視窗）只在元件內
    orderSettings?: ChartOrderPanelState;
    onOrderSettingsChange?: (next: ChartOrderPanelState) => void;
    // K 棒讀值列（開高低收，#240）：有 onShowOhlcChange（主視窗 block）時
    // 跟版面一起存；沒有時（彈出視窗）只在元件內。缺省 = 顯示
    showOhlc?: boolean;
    onShowOhlcChange?: (show: boolean) => void;
    // 可見範圍最高／最低標記（#240）：存法同 K 棒讀值。缺省 = 顯示
    showHighLow?: boolean;
    onShowHighLowChange?: (show: boolean) => void;
    // 可見範圍分價量疊圖：存法同 K 棒讀值。缺省 = 隱藏
    showVolProfile?: boolean;
    onShowVolProfileChange?: (show: boolean) => void;
    // 三關價（前一交易日高低點推算的上關／中關／下關）：存法同 K 棒讀值。缺省 = 隱藏
    showPivot?: boolean;
    onShowPivotChange?: (show: boolean) => void;
    // 價格座標用對數：存法同 K 棒讀值。缺省 = 線性
    logScale?: boolean;
    onLogScaleChange?: (log: boolean) => void;
}) {
    const hostRef = useRef<HTMLDivElement>(null);
    const chartRef = useRef<IChartApi | null>(null);
    const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
    const storedInterval = isChartInterval(intervalProp) ? intervalProp : DEFAULT_CHART_INTERVAL;
    const [localInterval, setLocalInterval] = useState(storedInterval);
    const interval = onIntervalChange ? storedInterval : localInterval;
    const tf = TIMEFRAMES[interval];
    const pickTimeframe = (label: ChartInterval) => {
        setLocalInterval(label);
        onIntervalChange?.(label);
    };
    // 僅日盤：aggregate 前濾掉夜盤 1 分 K、live 夜盤 tick 不入圖，指標
    // 也就只吃日盤 K 棒。只開給日盤 08:45–13:45 的期/選，其他商品一律全盤
    // 存檔值只認 all|day，其餘退回全盤
    const propMode = parseChartSessionMode(sessionModeProp);
    const [localSessionMode, setLocalSessionMode] =
        useState<ChartSessionMode>(propMode ?? 'all');
    const canDayOnly = supportsSessionSplit(contract as SessionContractLike);
    // 長日盤期選不適用一般期貨的 13:45 收盤，沿用整點分桶。
    const sessionType = canDayOnly || !hasNightSession(contract.security_type) ? contract.security_type : undefined;
    // 期貨歷史改取富邦原生、從 08:45／15:00 起算的分 K；快取與 live 更新也照盤別分桶。
    const alignedType = contract.security_type === 'FUT' ? sessionType : undefined;
    const sessionAligned = alignedType !== undefined;
    const dayOnly =
        canDayOnly &&
        (onSessionModeChange ? (propMode ?? 'all') : localSessionMode) ===
            'day';
    const pickSessionMode = (m: ChartSessionMode) => {
        setLocalSessionMode(m);
        onSessionModeChange?.(m);
    };
    const [showOhlc, toggleOhlc] = useControlledToggle(showOhlcProp, onShowOhlcChange, true);
    const [showHighLow, toggleHighLow] = useControlledToggle(showHighLowProp, onShowHighLowChange, true);
    const [showVolProfile, toggleVolProfile] = useControlledToggle(showVolProfileProp, onShowVolProfileChange, false);
    const volProfileDensity = useVolProfileDensity();
    const [showPivot, togglePivot] = useControlledToggle(showPivotProp, onShowPivotChange, false);
    const [logScale, toggleLogScale] = useControlledToggle(logScaleProp, onLogScaleChange, false);
    // 主圖價格軸目前是否為對數（組合商品一律線性）；給事件處理與視窗還原讀
    const priceScaleLogRef = useRef(false);
    // A view choice, like a manual price-axis zoom: keep it local to this chart.
    // Far-away overlays stay outside the candle-focused view until requested.
    const [includeIndicatorsInScale, setIncludeIndicatorsInScale] = useState(false);
    // 主圖價格軸是否為自動縮放；手動縮放（拖曳／滾輪）時右下角「自動」鈕亮起
    const [priceAutoScale, setPriceAutoScale] = useState(true);
    const syncPriceAutoRef = useRef(() => {});
    // 鎖定 K 棒比例：和手動縮放一樣只留在這張圖，不跟版面存
    const [priceBarLocked, setPriceBarLocked] = useState(false);
    const priceBarLockRef = useRef<PriceBarLock | null>(null);
    // 價格軸重新自動對齊：鎖定比例時保留鎖定，對齊後以新畫面的比例為準
    const refitPriceScaleRef = useRef(() => {});
    const restorePriceAutoScale = () => {
        priceBarLockRef.current?.disable();
        candleSeriesRef.current?.priceScale().applyOptions({ autoScale: true });
        syncPriceAutoRef.current();
    };
    const toggleIndicatorScale = () => {
        setIncludeIndicatorsInScale(value => !value);
        refitPriceScaleRef.current();
    };
    const togglePriceBarLock = () => {
        const lock = priceBarLockRef.current;
        if (!lock) return;
        // 解除後價格軸停在目前的範圍（等同手動縮放），要恢復自動再按「自動」
        if (lock.enabled) lock.disable();
        else lock.enable();
        syncPriceAutoRef.current();
    };
    const highLowRef = useRef<HighLowLayer | null>(null);
    const volProfileRef = useRef<VolProfileLayer | null>(null);
    const pivotRef = useRef<PivotLayer | null>(null);
    // 三關價的交易日判斷：日 K 以上不適用（null）
    const pivotOptsRef = useRef<PivotSessionOptions | null>(null);
    // 讀值列自己訂閱這個 store：讀值變動只重繪讀值列
    const ohlcStore = useMemo(createOhlcStore, []);
    const [hostWidth, setHostWidth] = useState(0);
    const [empty, setEmpty] = useState(false);
    const [loading, setLoading] = useState(false);
    const [historyError, setHistoryError] = useState(false);
    // 歷史斷層自癒（issue #18）：開盤前抓的歷史可能缺少上游尚未發布的
    // 跨午夜夜盤段，live 進來出現大斷層時補抓一次
    const [historySeq, setHistorySeq] = useState(0);
    const [maHistoryGeneration, setMAHistoryGeneration] = useState(0);
    const refreshHistory = () => {
        setMAHistoryGeneration(value => value + 1);
        setHistorySeq(nextChartHistoryRevision());
    };
    const gapReloadAtRef = useRef(0);
    const gapRevisionRef = useRef<number | null>(null);
    // 補抓還沒回來的那一組（historyRef 的 key）。期間 effect 重跑（重連後合約物件換新）
    // 不得把補抓前的舊資料當成這一版的歷史。
    const repairKeyRef = useRef('');
    // 前一晚夜盤富邦傍晚才發布：後端標記待補時定時重抓，走和斷線補抓同一條路（原圖保留）
    const pendingNightRef = useRef<ReturnType<typeof createPendingNightRetry> | null>(null);
    pendingNightRef.current ??= createPendingNightRetry(() => {
        gapRevisionRef.current = nextChartHistoryRevision();
        setHistorySeq(gapRevisionRef.current);
    });
    useEffect(() => () => pendingNightRef.current?.stop(), []);
    // 串流斷線期間的成交不會補送：重連後補抓一次歷史，把少了成交的 K 棒換成完整的
    useStreamReconnect(() => {
        if (!barsRef.current.length) return;
        gapRevisionRef.current = nextChartHistoryRevision();
        setHistorySeq(gapRevisionRef.current);
    });
    // 覆蓋率自癒（issue #18 二報）：live 斷層觸發的那次補抓常常太早
    // （上游還沒發布），live bar 一堆積洞就變「內部洞」再也偵測不到 —
    // 載入後直接驗覆蓋率，有缺口就退避排程重抓直到上游補齊（封頂）
    // ticks must NOT touch the series until history for the current
    // (symbol, timeframe) is in place — updating a freshly-switched series
    // with a bucket older than its last point makes lightweight-charts
    // throw inside the effect, which unmounts the whole app (issue #1)
    const loadedKeyRef = useRef('');
    // 圖上目前畫的是哪一組（商品|週期|僅日盤）— 換組時同步清圖
    const drawnRef = useRef({ source: '', minutes: 0 });
    // 換商品／換圖後還沒把兩軸對到新資料。載入途中可能重跑（合約物件更新、補抓），
    // 所以要跨次記住，直到第一次載入有結果（含空的、失敗）為止
    const fitPendingRef = useRef(false);
    // A second switch can happen while a cold fetch has cleared the series.
    const pendingViewRef = useRef<{
        span: number;
        padding: number;
        rightTime: number | null;
        prices: { from: number; to: number } | null;
    } | null>(null);
    const quote = useQuote(contract.code);
    const marketSession = useMarketSessionVersion(contract.code);
    const themeSettings = useThemeSettings();
    // 只取這個布林：別的風控欄位變動時不必重繪整張圖
    const orderLineLock = useSyncExternalStore(subscribeRiskSettings, () => getRiskSettings().orderLineLock);
    // 平台只判斷一次（每筆報價都會重繪）
    const [orderLockShortcut] = useState(() => (typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent) ? '⌘L' : 'Ctrl+L'));
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.repeat) return;
            if (!orderLockKeyOf(e)) return;
            if (isTypingTarget(e.target)) return;
            // 範圍含頂端工具列（鎖定鈕本身有焦點時也要能用快捷鍵）
            if (!chartHasFocus(hostRef.current?.closest?.(`.${styles.wrap}`) ?? hostRef.current?.parentElement ?? hostRef.current)) return;
            e.preventDefault();
            setRiskSettings({ orderLineLock: !getRiskSettings().orderLineLock });
        };
        // 與畫圖快捷鍵相同：capture 先於工具列的 stopPropagation 處理按鍵。
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, []);
    const colors = getChartColors(themeSettings);
    const themeKey = themeKeyOf(themeSettings);
    const gridStyle = useChartGridStyle();
    const gridStyleRef = useRef(gridStyle);
    gridStyleRef.current = gridStyle;
    const [mode, setMode] = useState<TradeMode>('observe');
    // 富邦：停損／停利點價後先開券商條件單確認視窗
    const [exitDraft, setExitDraft] = useState<BrokerExitDraft | null>(null);
    useEffect(() => { setExitDraft(null); }, [contract.code]);
    const exitNoConfirm = useExitNoConfirm();
    // 圖表下單設定（#204）、信用檢查、下單帳號與點價送單
    const order = useChartOrderSettings({ contract, orderSettings: orderSettingsProp, onOrderSettingsChange });
    const { orderMarket, orderSettings, conditionKey, orderSettingsRef, orderAccountRef, sendPointOrderRef } = order;
    // 組合商品（合成合約）只能用組合單下單 — 圖上禁用交易模式
    const isCombo = Boolean((contract as { combo?: unknown }).combo);
    // 在點價/停損/停利模式中切到組合商品 → 強制回觀察，殘留的交易
    // 模式不能對組合圖繼續吃點擊
    useEffect(() => {
        if (isCombo && mode !== 'observe' && mode !== 'alert') {
            setMode('observe');
        }
    }, [isCombo, mode]);
    // 指標實例與其操作（新增／設定草稿／排序…）；畫成序列在下方的 effect
    const indicators = useIndicatorInstances(panelId);
    const {
        panelService, savedInstances, instances, customVer, pickerOpen, setPickerOpen, settingsInst,
        addIndicator, addMAGroup, removeIndicator, patchInstance, openSettings,
        duplicateIndicator, moveIndicator, reorderIndicators, toggleFavorite, cancelSettings, commitSettings,
    } = indicators;
    const maRequired = requiredMABars(savedInstances, tf.minutes);
    const maRequiredRef = useRef(maRequired);
    maRequiredRef.current = maRequired;
    // legend live values: instId -> per-output {label,text,color}
    const [legendValues, setLegendValues] = useState<
        Record<string, { label: string; text: string; color: string; direction?: MaDirection }[]>
    >({});
    const legendMetaRef = useRef(
        new Map<
            string,
            {
                label: string;
                color: string;
                series: ISeriesApi<'Line' | 'Histogram'>;
                last?: number;
                precision?: number;
                points?: readonly IndicatorPoint[];
                showDirection?: boolean;
                volume?: boolean;
            }[]
        >(),
    );
    // 目前的圖例數值是哪一組（商品|週期）的指標算出來的：跟數值同一批更新，
    // 圖例列才知道數值真的換了一組（換商品當下 legendValues 還是上一檔的）
    const legendScopeRef = useRef('');
    const [legendScope, setLegendScope] = useState('');
    const legendRafRef = useRef(false);
    // 同一個 frame 內多次 crosshair 事件只處理最後一次（游標停下時讀值
    // 對準游標最後所在的 K 棒）
    const crosshairParamRef = useRef<MouseEventParams | null>(null);
    // Sub-pane assignment and user-resized proportions survive series rebuilds.
    const paneAssignRef = useRef(new Map<string, number>());
    // stretch factor 是比例值 — 用它保存/還原上下圖比例才不會像 px
    // 高度那樣每次重建累積捨入漂移；'__main' 鍵保存主圖那份
    const paneStretchRef = useRef(new Map<string, number>());
    // 副圖 legend 定位：instId -> pane 在 chartHost 內的 top offset px
    const [paneLayouts, setPaneLayouts] = useState<Record<string, { top: number; height: number; axisWidth: number }>>({});
    const paneInfoHeight = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches ? 44 : 28;
    const paneRoRef = useRef<ResizeObserver | null>(null);
    const [dataVersion, setDataVersion] = useState(0);
    const barsRef = useRef<Candle[]>([]);
    const historyRef = useRef({ key: '', cache: new Map<number, MinuteHistory>() });
    const liveQuote = quote?.tick ?? quote?.index;
    // 即時成交 → K 棒：量差分、去重、試撮／僅日盤過濾（src/lib/live-bars.ts）
    const liveBarsRef = useRef<LiveBarAggregator>(null!);
    liveBarsRef.current ??= createLiveBarAggregator();
    const loadMoreRef = useRef<(() => boolean) | null>(null);
    const [historyPaging, setHistoryPaging] = useState<HistoryPaging>({ busy: false, error: false, exhausted: false });
    const indSeriesRef = useRef<ISeriesApi<'Line' | 'Histogram'>[]>([]);
    // 成交量柱：同一根 K 棒內的 tick 不會 bump dataVersion，由 live effect 就地更新
    const liveVolumeRef = useRef<((bar: Candle) => void)[]>([]);
    // 其他指標：同一根內節流重算，只更新最後一點
    const liveIndicatorRef = useRef<((bars: Candle[]) => boolean)[]>([]);
    const liveIndicatorTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const triggers = useTriggers().filter((t) => t.code === contract.code);
    const workingOrders = useMemo(
        () =>
            trades.filter(
                (t) =>
                    (t.contract.code === contract.code ||
                        (contract.target_code &&
                            t.contract.code === contract.target_code)) &&
                    remainingWorkingOrderQuantity(t) > 0,
            ),
        [trades, contract],
    );
    const brokerExits = useBrokerExitLines(contract, order.orderAccountView.active, isCombo);
    const workingOrdersRef = useRef(workingOrders);
    workingOrdersRef.current = workingOrders;
    const orderLinesRef = useRef(new Map<string, IPriceLine>());
    // 委託查詢失敗時畫面上是舊資料：線照畫，但標明未確認
    const ordersUnverified = useSyncExternalStore(subscribeTradingState,
        () => getTradingState().queries.orders.reasons.includes('query-failed'));
    const onOrdersChangedRef = useRef(onOrdersChanged);
    onOrdersChangedRef.current = onOrdersChanged;

    // refs so the chart click handler always sees current values
    const modeRef = useRef(mode);
    modeRef.current = mode;
    const armedDrawingSequenceRef = useRef<number | null>(null);
    // 圖表點擊時查這一下按下的指標擁有者（見 useChartPointer）
    const chartPointerRef = useRef<ChartPointer | null>(null);
    // 武裝時的商品與委託條件：任何一項改變（含外部改變，例如切換版面）就在
    // 同一次 render 解除點價／停損停利，不等 effect（同閃電）
    const tradeKey = `${contract.security_type}:${contract.code}:${conditionKey}`;
    const armedTradeKeyRef = useRef(tradeKey);
    const setTradeMode = (next: TradeMode) => {
        modeRef.current = next;
        armedTradeKeyRef.current = tradeKey;
        armedDrawingSequenceRef.current = next === 'observe' ? null : drawingsRef.current?.interactionSequence() ?? null;
        // 武裝是新的授權：之前那一下按下的擁有者與之後的點擊無關
        chartPointerRef.current?.forgetPress();
        setMode(next);
    };
    if (mode !== 'observe' && mode !== 'alert' && armedTradeKeyRef.current !== tradeKey) {
        modeRef.current = 'observe';
        armedDrawingSequenceRef.current = null;
        setMode('observe');
    }
    // 這次 render 的模式（解除的那次 render 不再顯示提示）
    const shownMode: TradeMode = mode !== 'observe' && mode !== 'alert' && armedTradeKeyRef.current !== tradeKey ? 'observe' : mode;
    const contractRef = useRef(contract);
    contractRef.current = contract;
    const lastPriceRef = useRef<number | null>(null);
    // K 棒序列的價格格式：有跳動點的商品依跳動點顯示（十字線、現價、委託線的價格軸標籤都是可下單的價位）
    const priceFmtRef = useRef(createPriceFormatSync((priceFormat) => candleSeriesRef.current?.applyOptions({ priceFormat })));
    // 級距表（tick_rule）晚到：重新決定 minMove（formatter 本身每次都查最新級距）
    const tickBandsVersion = useTickBandsVersion();
    useEffect(() => {
        if (tickBandsVersion === 0) return;
        priceFmtRef.current.reset();
        priceFmtRef.current.sync(contractRef.current, barsRef.current.at(-1)?.close ?? null);
    }, [tickBandsVersion]);
    // lastPriceRef 來自哪一檔：換商品後、第一筆成交前不能拿前一檔的價格建券商條件單
    const lastPriceCodeRef = useRef<string | null>(null);
    // 零股停損停利：觸價引擎看零股成交價，建立時判斷在現價上方／下方也必須
    // 用零股成交價（#204），否則兩市場價格分處觸發價兩側時方向會判反
    const oddChartQuote = useQuote(
        orderMarket === 'S' && orderSettings.lot === 'IntradayOdd' ? contract.code : null,
        { oddLot: true },
    );
    const oddLastRef = useRef<number | null>(null);
    oddLastRef.current = oddChartQuote?.tick && Number(oddChartQuote.tick.close) > 0 ? Number(oddChartQuote.tick.close) : null;

    // legend readout — crosshair position when hovering, latest bar otherwise
    const fmtLegendVal = (v: number, precision?: number) =>
        precision !== undefined
            ? v.toFixed(precision)
            : Math.abs(v) >= 10000
              ? v.toLocaleString('en-US', { maximumFractionDigits: 0 })
              : Math.abs(v) >= 100
                ? v.toFixed(1)
                : v.toFixed(2);
    const updateLegend = (param?: MouseEventParams) => {
        const out: Record<
            string,
            { label: string; text: string; color: string; direction?: MaDirection }[]
        > = {};
        legendMetaRef.current.forEach((metas, instId) => {
            out[instId] = metas.map((m) => {
                const readout = m.points ? maReadout(m.points, typeof param?.time === 'number' ? param.time : undefined) : null;
                let v = readout ? readout.value : m.last;
                const d = param?.seriesData?.get(m.series) as
                    | { value?: number }
                    | undefined;
                if (!readout && d && typeof d.value === 'number') v = d.value;
                return {
                    label: m.label,
                    text:
                        v === undefined
                            ? '—'
                            : m.volume ? v.toLocaleString('en-US', { minimumFractionDigits: m.precision ?? 0, maximumFractionDigits: m.precision ?? 0 }) : fmtLegendVal(v, m.precision),
                    color: m.color,
                    direction: m.showDirection ? readout?.direction : undefined,
                };
            });
        });
        setLegendScope(legendScopeRef.current);
        // 沒有指標時游標移動不必重繪整張圖表元件
        setLegendValues((prev) =>
            legendMetaRef.current.size === 0 && Object.keys(prev).length === 0
                ? prev
                : out,
        );
    };
    const updateLegendRef = useRef(updateLegend);
    updateLegendRef.current = updateLegend;

    // chart lifecycle
    useEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        const c = getChartColors(themeSettingsRef.current);
        const chart = createChart(host, {
            layout: {
                background: { type: ColorType.Solid, color: 'transparent' },
                textColor: c.text,
                fontFamily: "'JetBrains Mono', monospace",
                fontSize: 10,
                attributionLogo: false,
                panes: { enableResize: true, separatorColor: c.border, separatorHoverColor: c.refLine },
            },
            grid: chartGridOptions(gridStyleRef.current, c.grid),
            crosshair: {
                vertLine: {
                    color: c.crosshair,
                    labelBackgroundColor: c.labelBg,
                },
                horzLine: {
                    color: c.crosshair,
                    labelBackgroundColor: c.labelBg,
                },
            },
            rightPriceScale: { borderColor: c.border },
            timeScale: {
                borderColor: c.border,
                timeVisible: true,
                secondsVisible: false,
            },
            autoSize: true,
        });
        const candles = chart.addSeries(CandlestickSeries, {
            upColor: c.up,
            downColor: c.down,
            borderUpColor: c.up,
            borderDownColor: c.down,
            wickUpColor: c.up,
            wickDownColor: c.down,
        });
        chartRef.current = chart;
        candleSeriesRef.current = candles;
        priceFmtRef.current.reset(); // 新 series：下一次 sync 一定套用
        // 可見範圍最高／最低標記（#240）：樣式與顯示由下方 effect 套用
        const highLow = new HighLowLayer({ ...highLowColors(c), visible: false, format: (p) => String(p) });
        candles.attachPrimitive(highLow);
        highLowRef.current = highLow;
        // 可見範圍分價量：量從 barsRef 依時間取（K 棒序列本身不帶量）
        const volProfile = new VolProfileLayer(
            { ...volProfileColors(c), visible: false, rows: VOL_PROFILE_ROWS.normal, widthRatio: 0.3 },
            (time) => volumeAtTime(barsRef.current, Number(time)),
        );
        candles.attachPrimitive(volProfile);
        volProfileRef.current = volProfile;
        const pivot = new PivotLayer(
            { visible: false, color: PIVOT_COLOR, labelBg: c.labelBg, format: (p) => String(p) },
            () => barsRef.current,
            () => pivotOptsRef.current,
        );
        candles.attachPrimitive(pivot);
        pivotRef.current = pivot;

        chart.subscribeClick(createChartClickHandler({
            series: candles, chartPointerRef, drawingsRef, modeRef, armedDrawingSequenceRef, contractRef,
            orderSettingsRef, orderAccountRef, sendPointOrderRef, lastPriceRef, lastPriceCodeRef, oddLastRef,
            setMode, setExitDraft,
        }));

        chart.subscribeCrosshairMove((param) => {
            // legend value readout follows the crosshair（rAF-throttled）
            crosshairParamRef.current = param;
            if (!legendRafRef.current) {
                legendRafRef.current = true;
                requestAnimationFrame(() => {
                    legendRafRef.current = false;
                    const p = crosshairParamRef.current;
                    const hovering = p?.point ? p : undefined;
                    updateLegendRef.current(hovering);
                    // K 棒讀值：游標所在 K 棒；離開圖表／不在 K 棒上 → 最新一根
                    ohlcStore.hover(
                        hovering && typeof hovering.time === 'number'
                            ? hovering.time
                            : null,
                    );
                });
            }
            if (!param.point || (param.paneIndex !== undefined && param.paneIndex !== 0)) return;
            const raw = candles.coordinateToPrice(param.point.y);
            if (raw === null) return;
            const c = contractRef.current;
            // 游標移動帶價受設定控制（#58，預設關閉）；點擊帶價不受影響
            setHoverPickedPrice(c.code, roundToTick(c, Number(raw)));
        });

        // TradingView-style infinite history: panning near the left edge
        // pulls an older page of kbars (handler injected by the load effect)
        chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
            // While warming up a visible MA, its bounded runner owns paging.
            // setData can emit range changes without a user scrolling.
            if (range && range.from < 30 && maRequiredRef.current <= barsRef.current.length) loadMoreRef.current?.();
            scheduleLock();
        });

        // 價格軸垂直縮放：滑鼠在主圖價格軸上滾輪，或在主圖上 Alt（⌥）＋滾輪，
        // 以游標價位為中心伸縮。其餘滾輪（含觸控板 ctrl＋滾輪的捏合）照舊縮放時間軸。
        const syncAuto = () => {
            const auto = candles.priceScale().options().autoScale !== false;
            // 雙擊價格軸由圖表自己恢復自動縮放，比例鎖定跟著解除；等待重新對齊時的自動縮放不算
            if (auto && lock.enabled && !lock.pending) lock.disable();
            setPriceAutoScale(auto);
            setPriceBarLocked(lock.enabled);
            if (lock.enabled) watchPane();
        };
        syncPriceAutoRef.current = syncAuto;
        // 對數座標下上次設進去的精確區間（讀回值會被四捨五入，見 logZoomBase）
        let logRangeMemo: LogRangeMemo | null = null;
        // 價格區間乘上 factor；anchorPrice 不在可見區間內時以中點為中心。沒有可縮放的區間回 false
        const scalePriceRange = (factor: number, anchorPrice: () => number | null, keepMinSpan: boolean) => {
            const scale = candles.priceScale();
            const range = scale.getVisibleRange();
            if (!range) return false;
            const anchor = anchorPrice();
            const minSpan = tickSizeFor(contractRef.current, (range.from + range.to) / 2) * 4;
            const limit = keepMinSpan ? minSpan : 0;
            // 對數座標：在對數空間伸縮，且 setVisibleRange 吃的是內部對數座標（見 setLogPriceRange）
            const log = priceScaleLogRef.current;
            const next = log
                ? zoomLogPriceRange(logZoomBase(range, logRangeMemo, minSpan / 8), anchor, factor, limit)
                : zoomPriceRange(range, anchor, factor, limit);
            if (!next) return false;
            scale.setAutoScale(false);
            logRangeMemo = null;
            if (!log) {
                scale.setVisibleRange(next);
            } else if (setLogPriceRange(scale, next)) {
                const read = scale.getVisibleRange();
                if (read) logRangeMemo = { exact: next, read };
            } else {
                scale.setAutoScale(true);
            }
            return true;
        };
        const priceAtY = (y: number) => {
            const raw = candles.coordinateToPrice(y);
            return raw === null ? null : Number(raw);
        };

        // 鎖定 K 棒比例。縮放中心：滾輪＝游標價位（與時間軸縮放同一點），
        // 其他（拖曳時間軸、改變主圖高度）＝畫面最右邊那根 K 棒的收盤價
        const lock = new PriceBarLock({
            barSpacing: () => chart.timeScale().options().barSpacing,
            unitsPerPixel: () => {
                const height = chart.panes()[0]?.getHeight() ?? 0;
                if (!barsRef.current.length || height < 2) return null;
                const top = priceAtY(0);
                const bottom = priceAtY(height);
                if (top === null || bottom === null) return null;
                if (!priceScaleLogRef.current) return (top - bottom) / height;
                return bottom > 0 ? Math.log(top / bottom) / height : null;
            },
            scalePrice: (factor, anchorY) => {
                scalePriceRange(factor, () => {
                    if (anchorY !== null) return priceAtY(anchorY);
                    const bars = barsRef.current;
                    const right = Math.floor(chart.timeScale().getVisibleLogicalRange()?.to ?? bars.length - 1);
                    return bars[Math.max(0, Math.min(bars.length - 1, right))]?.close ?? null;
                }, false);
            },
            freeze: () => candles.priceScale().setAutoScale(false),
        });
        priceBarLockRef.current = lock;
        let disposed = false;
        let wheelAnchorY: number | null = null;
        let lockQueued = false;
        let captureQueued = false;
        // 主圖高度變動（面板縮放、增減副圖）也會改變比例
        const paneObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => scheduleLock());
        let observedPane: HTMLElement | null = null;
        const watchPane = () => {
            const pane = chart.panes()[0]?.getHTMLElement() ?? null;
            if (!paneObserver || !pane || pane === observedPane) return;
            paneObserver.disconnect();
            paneObserver.observe(pane);
            observedPane = pane;
        };
        // 圖表在處理縮放的途中就會通知範圍變動；等它處理完（microtask）再補價格軸，
        // 仍趕在同一幀重繪之前，K 棒不會先變形再彈回
        function scheduleLock() {
            if (!lock.enabled) return;
            if (lock.pending) {
                captureSoon();
                return;
            }
            if (lockQueued) return;
            lockQueued = true;
            queueMicrotask(() => {
                lockQueued = false;
                if (disposed) return;
                watchPane();
                lock.enforce(wheelAnchorY);
            });
        }
        // 自動對齊要等圖表重繪過才算完成，隔兩幀再量
        function captureSoon() {
            if (captureQueued) return;
            captureQueued = true;
            requestAnimationFrame(() => requestAnimationFrame(() => {
                captureQueued = false;
                // 歷史還沒載入並對齊（或載入失敗、只有零星 live K 棒）時先維持自動縮放
                if (disposed || !lock.pending || fitPendingRef.current) return;
                lock.capture();
                syncAuto();
            }));
        }
        refitPriceScaleRef.current = () => {
            lock.refit();
            candles.priceScale().applyOptions({ autoScale: true });
            scheduleLock();
            syncAuto();
        };
        // 記住這一下滾輪的位置，給比例鎖定當縮放中心；只在這一幀內有效
        const noteWheelAnchor = (e: WheelEvent) => {
            const pane = lock.enabled ? chart.panes()[0]?.getHTMLElement() : null;
            if (!pane) return;
            const rect = pane.getBoundingClientRect();
            if (!isMainPlotPoint(e, rect, chart.priceScale('right').width())) return;
            wheelAnchorY = e.clientY - rect.top;
            requestAnimationFrame(() => { wheelAnchorY = null; });
        };
        const onWheel = (e: WheelEvent) => {
            noteWheelAnchor(e);
            // 鎖定比例時不單獨縮放價格軸：交給圖表縮放時間軸，價格軸再等比例跟上
            if (lock.enabled) return;
            if (e.ctrlKey || e.metaKey || !e.deltaY) return;
            // 拖曳委託線／畫圖物件中（handleScale 已關）：不得改動價格軸
            if (!wheelScaleEnabled(chart.options().handleScale)) return;
            const pane = chart.panes()[0]?.getHTMLElement();
            if (!pane) return;
            const rect = pane.getBoundingClientRect();
            if (!isPriceZoomWheel(e, rect, chart.priceScale('right').width())) return;
            if (!candles.priceScale().getVisibleRange()) return;
            // capture 階段攔下，圖表自己的時間軸縮放不會再收到這一下
            e.preventDefault();
            e.stopPropagation();
            const factor = wheelZoomFactor(wheelDeltaPx(e.deltaY, e.deltaMode));
            if (scalePriceRange(factor, () => priceAtY(e.clientY - rect.top), true)) syncAuto();
        };
        // 拖曳價格軸／雙擊價格軸復原由圖表本身處理，事後讀回狀態。
        // 放開可能在圖表外（拖出視窗上緣等），所以 pointerup 掛在 window。
        const syncSoon = () => requestAnimationFrame(() => {
            if (!disposed) syncAuto();
        });
        const detachAxisBlock = attachAxisDragBlock(host, window, (p) => {
            const pane = lock.enabled ? chart.panes()[0]?.getHTMLElement() : null;
            if (!pane) return false;
            const rect = pane.getBoundingClientRect();
            return p.clientY >= rect.top && p.clientY <= rect.bottom
                && p.clientX <= rect.right && p.clientX >= rect.right - chart.priceScale('right').width();
        });
        host.addEventListener('wheel', onWheel, { capture: true, passive: false });
        window.addEventListener('pointerup', syncSoon, true);
        host.addEventListener('dblclick', syncSoon, true);

        // 拖曳平移主圖可上下移動（TradingView 手感）：圖表在價格軸「自動」時
        // 不理會垂直拖曳，拖曳一開始先關掉自動，點擊與純左右拖結束後還原
        const detachPan = attachPanAutoScale(host, window, {
            isAutoScale: () => candles.priceScale().options().autoScale !== false,
            setAutoScale: (on) => {
                // 拖曳途中比例鎖定已量好比例（換商品的歷史剛載入）：放開時不還原自動，否則會解除鎖定
                if (on && lock.enabled && !lock.pending) return;
                candles.priceScale().setAutoScale(on);
            },
            scrollEnabled: () => dragScrollEnabled(chart.options().handleScroll),
            isMainPlot: (e) => {
                const pane = chart.panes()[0]?.getHTMLElement();
                return !!pane && isMainPlotPoint(e, pane.getBoundingClientRect(), chart.priceScale('right').width());
            },
            changed: syncAuto,
        });

        return () => {
            host.removeEventListener('wheel', onWheel, true);
            window.removeEventListener('pointerup', syncSoon, true);
            host.removeEventListener('dblclick', syncSoon, true);
            detachPan();
            detachAxisBlock();
            disposed = true;
            paneObserver?.disconnect();
            priceBarLockRef.current = null;
            refitPriceScaleRef.current = () => {};
            syncPriceAutoRef.current = () => {};
            chart.remove();
            chartRef.current = null;
            candleSeriesRef.current = null;
            highLowRef.current = null;
            volProfileRef.current = null;
            pivotRef.current = null;
        };
    }, []);

    // Keep close times as the shared key for trades, drawings and indicators.
    // On a 3m chart the first 08:45–08:48 candle is identified by its open.
    useEffect(() => {
        const chart = chartRef.current;
        if (!chart) return;
        const opening = (time: number) => new Date((time - 3 * 60) * 1000).toISOString();
        chart.applyOptions({
            localization: {
                timeFormatter(time: Time) {
                    if (tf.minutes === 3 && typeof time === 'number') {
                        const start = opening(time);
                        return start.slice(0, 10) + ' ' + start.slice(11, 16);
                    }
                    const scale = chart.horzBehaviour();
                    return scale.formatHorzItem(scale.convertHorzItemToInternal(time));
                },
            },
            timeScale: {
                tickMarkFormatter(time: Time, type: TickMarkType) {
                    if (tf.minutes !== 3 || typeof time !== 'number') return null;
                    // The close at midnight still belongs to the previous day.
                    if (time % 86400 === 0 || type === TickMarkType.Time || type === TickMarkType.TimeWithSeconds) {
                        return opening(time).slice(11, 16);
                    }
                    return null;
                },
            },
        });
    }, [tf.minutes]);

    // keep latest theme readable inside the chart-creation effect
    const themeSettingsRef = useRef(themeSettings);
    themeSettingsRef.current = themeSettings;

    // restyle chart on theme change
    useEffect(() => {
        const chart = chartRef.current;
        if (!chart) return;
        chart.applyOptions({
            layout: { textColor: colors.text, panes: { separatorColor: colors.border, separatorHoverColor: colors.refLine } },
            grid: chartGridOptions(gridStyle, colors.grid),
            crosshair: {
                vertLine: {
                    color: colors.crosshair,
                    labelBackgroundColor: colors.labelBg,
                },
                horzLine: {
                    color: colors.crosshair,
                    labelBackgroundColor: colors.labelBg,
                },
            },
            rightPriceScale: { borderColor: colors.border },
            timeScale: { borderColor: colors.border },
        });
        candleSeriesRef.current?.applyOptions({
            upColor: colors.up,
            downColor: colors.down,
            borderUpColor: colors.up,
            borderDownColor: colors.down,
            wickUpColor: colors.up,
            wickDownColor: colors.down,
        });
    }, [themeKey, gridStyle]);

    // K 棒讀值：歷史載入／換商品／換週期後重算
    useEffect(() => {
        ohlcStore.bump();
    }, [dataVersion, ohlcStore]);

    // 圖表寬度 → 讀值列完整／縮短（窄面板不讓讀值擋住 K 棒）
    useEffect(() => {
        const host = hostRef.current;
        if (!host || typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver((entries) => {
            const w = Math.round(entries[0]?.contentRect.width ?? 0);
            setHostWidth((prev) => (prev === w ? prev : w));
        });
        ro.observe(host);
        return () => ro.disconnect();
    }, []);
    // 讀值小數位依跳動價位；指數沒有跳動價位，固定兩位（與價格軸一致）
    const ohlcDecimals = useMemo(
        () => (price: number) =>
            contract.security_type === 'IND'
                ? 2
                : tickDecimals(tickSizeFor(contract, price)),
        [contract],
    );

    // 價格座標模式：只改主圖右側價格軸；均線等疊在主圖的指標與畫圖都用同一個軸換算，
    // 成交量與副圖指標各有自己的軸不受影響。組合商品的價差可能是負的，對數軸畫不出來，一律線性
    const priceScaleLog = logScale && !isCombo;
    priceScaleLogRef.current = priceScaleLog;
    const appliedLogRef = useRef(false);
    useEffect(() => {
        const scale = chartRef.current?.priceScale('right');
        if (!scale) return;
        const switched = appliedLogRef.current !== priceScaleLog;
        appliedLogRef.current = priceScaleLog;
        scale.applyOptions({
            mode: priceScaleLog ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
            // 切換時一併打開自動縮放：手動縮放過價格軸後切換，會用舊的價格範圍換算，K 棒可能跑出畫面。
            // 沒切換（剛掛上、仍是線性）不動，免得蓋掉還原中的手動縮放
            ...(switched ? { autoScale: true } : {}),
        });
        if (switched) refitPriceScaleRef.current();
    }, [priceScaleLog]);

    // 最高／最低標記：顯示開關、主題配色、價格小數位（與 K 棒讀值一致）
    useEffect(() => {
        highLowRef.current?.setStyle({
            ...highLowColors(colors),
            visible: showHighLow,
            format: (price: number) => {
                const d = Math.max(0, Math.min(8, ohlcDecimals(price)));
                return price.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
            },
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showHighLow, themeKey, ohlcDecimals]);

    // 三關價：日 K 以上不畫；期選日盤收盤 13:45，匯率／商品類 16:15
    const pivotApplies = tf.minutes < 1440;
    pivotOptsRef.current = pivotApplies
        ? {
            hasNight: hasNightSession(contract.security_type),
            dayEnd: (canDayOnly ? 13.75 : 16.25) * 3600,
            minutes: tf.minutes,
        }
        : null;
    useEffect(() => {
        pivotRef.current?.setStyle({
            visible: showPivot && pivotApplies,
            labelBg: colors.labelBg,
            format: (price: number) => {
                const d = Math.max(0, Math.min(8, ohlcDecimals(price)));
                return price.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
            },
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showPivot, pivotApplies, themeKey, ohlcDecimals, tf.minutes, contract.code, dayOnly]);

    // 分價量疊圖：顯示開關、列數疏密、主題配色
    useEffect(() => {
        volProfileRef.current?.setStyle({
            ...volProfileColors(colors),
            visible: showVolProfile,
            rows: VOL_PROFILE_ROWS[volProfileDensity],
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [showVolProfile, volProfileDensity, themeKey]);

    // load kbars on symbol/timeframe change; pages of older history are
    // pulled on demand by the visible-range subscription (loadMoreRef)
    useEffect(() => {
        let cancelled = false;
        const loadKey = `${contract.code}|${tf.minutes}|${dayOnly}|${marketSession}`;
        loadedKeyRef.current = ''; // freeze tick updates while loading
        const timeframe = historyTimeframe(contract.security_type, tf.minutes, sessionAligned);
        const toRaw = (k: Parameters<typeof kbarsToCandles>[0]) => {
            const raw = kbarsToCandles(k);
            const resolution = k.timeframe ?? 1;
            if (resolution !== 1 && resolution !== timeframe) throw new Error('K 線週期不符');
            if (!dayOnly) return raw;
            // A closing print at 13:45 may sit in the bucket ending 14:00.
            return raw.filter(b => isDaySessionLabel(contract.security_type, b.time) ||
                isDaySessionLabel(contract.security_type, b.time - (resolution - 1) * 60));
        };
        const today = dateStrOffset(0);
        const source = JSON.stringify([getApiBase(), contract, dayOnly, marketSession, today]);
        const key = `${source}|${historySeq}`;
        const pendingNight = pendingNightRef.current!;
        pendingNight.follow(source);
        const drawn = drawnRef.current;
        const sameSource = drawn.source === source;
        const sameView = sameSource && drawn.minutes === tf.minutes;
        if (!sameSource || drawn.minutes >= 1440 || tf.minutes >= 1440) {
            pendingViewRef.current = null;
        } else if (!sameView && barsRef.current.length) {
            const range = chartRef.current?.timeScale().getVisibleLogicalRange();
            const price = candleSeriesRef.current?.priceScale();
            if (range && range.to > range.from) {
                const bars = barsRef.current;
                const offset = range.to - (bars.length - 1);
                // Follow the newest bar with the same padding, or preserve
                // the time under the right edge when viewing older candles.
                pendingViewRef.current = {
                    span: range.to - range.from,
                    padding: Math.max(0, offset),
                    rightTime: offset >= 0 ? null : logicalToTime(bars.map(b => b.time), drawn.minutes * 60, range.to),
                    // 對數座標下不記手動價格範圍（setVisibleRange 在對數模式不能照價格還原，見滾輪縮放處）
                    prices: price?.options().autoScale === false && !priceScaleLogRef.current ? price.getVisibleRange() : null,
                };
            }
        }
        const viewport = pendingViewRef.current;
        // A shorter interval normally requests fewer days. Include the
        // user's historical anchor within the API's single-request limit.
        const anchorDays = viewport?.rightTime == null ? 0 :
            Math.min(365, Math.max(0, Math.ceil((wallClockToUtc(today) - viewport.rightTime) / 86400) + 1));
        const initialDays = calendarHistoryDays(Math.max(tf.days, anchorDays), tf.minutes);
        // A gap refresh is triggered by a real trade. Keep its source current
        // while REST catches up, but never carry it to another chart context.
        // A repair still in flight continues across a re-run: the cache it
        // copied holds the bars from before the gap, not this revision's answer.
        const unfinished = repairKeyRef.current === key;
        const repairing = gapRevisionRef.current === historySeq && sameView &&
            (historyRef.current.key !== key || unfinished);
        if (historyRef.current.key !== key) {
            const cache = repairing ? new Map(historyRef.current.cache) : new Map<number, MinuteHistory>();
            historyRef.current = { key, cache };
            if (!repairing) liveBarsRef.current.rearm();
        }
        const { cache } = historyRef.current;
        // Another interval was chosen before the repair answered: load it fresh.
        if (unfinished && !repairing) cache.clear();
        repairKeyRef.current = repairing ? key : '';
        const previous = compatibleHistory(cache, initialDays, timeframe);
        const repairSource = repairing ? previous : undefined;
        if (repairSource) loadedKeyRef.current = loadKey;
        const cached = repairing ? undefined : previous;
        const previewDays = cached ? availableDays(cached, initialDays, tf.minutes) : -1;
        const reusable = cached !== undefined && previewDays >= anchorDays;
        let history: MinuteHistory = reusable ? cached : {
            resolution: timeframe, days: initialDays, raw: [],
            includePreviousNight: contract.security_type === 'FUT' && canDayOnly && !dayOnly,
        };
        loadMoreRef.current = null;
        // 週期可直接重算時一起換圖。換商品或交易時段則立即清掉舊資料，
        // 同組手動更新／斷層補抓保留原圖。
        if (!sameView) {
            drawnRef.current = { source, minutes: tf.minutes };
            fitPendingRef.current = !viewport;
            // 上一檔手動縮放的價格範圍立刻放掉：歷史載入失敗時只有 live K 棒，也要看得到
            if (!viewport) refitPriceScaleRef.current();
            crosshairParamRef.current = null;
            if (!reusable) {
                candleSeriesRef.current?.setData([]);
                barsRef.current = [];
                setDataVersion((v) => v + 1); // 指標跟著清
            }
            gapReloadAtRef.current = 0;
        }
        setEmpty(false);
        setLoading(!reusable);
        setHistoryError(false);
        setHistoryPaging({ busy: false, error: false, exhausted: false });
        const fitAxes = () => {
            if (!fitPendingRef.current) return;
            fitPendingRef.current = false;
            // Avoid an animation that can keep running into a later switch.
            chartRef.current?.timeScale().scrollToPosition(0, false);
            refitPriceScaleRef.current();
        };
        const clearSeries = () => {
            // the series must never keep a stale timeframe's data — a later
            // tick bucketed for the new timeframe would be "older" than the
            // stale tail and crash the chart library
            candleSeriesRef.current?.setData([]);
            barsRef.current = [];
            setDataVersion((v) => v + 1);
            loadedKeyRef.current = loadKey; // live bars may build from here
        };
        const applyBars = (bars: Candle[]) => {
            priceFmtRef.current.sync(contract, bars.at(-1)?.close ?? null);
            candleSeriesRef.current?.setData(
                bars.map((b) => ({
                    time: b.time as UTCTimestamp,
                    open: b.open,
                    high: b.high,
                    low: b.low,
                    close: b.close,
                })),
            );
            barsRef.current = bars;
            setDataVersion((v) => v + 1);
        };

        // ---- older-history paging (TradingView-style infinite scroll) ----
        const maxDays = calendarHistoryDays(MAX_HISTORY_DAYS, tf.minutes);
        let oldestDay = reusable ? previewDays : initialDays;
        let fetching = false;
        let pageError = false;
        let pagingRevision = historySeq;
        let dryPages = 0; // consecutive empty pages → assume exhausted
        const loadMore = () => {
            if (fetching || cancelled) return false;
            if (loadedKeyRef.current !== loadKey) return false;
            if (dryPages >= 3 || oldestDay >= maxDays) return false;
            fetching = true;
            // MA warmup pauses via paging.error; a new user scroll can retry.
            // Failed history is cached, so the retry needs a fresh request key.
            if (pageError) pagingRevision = nextChartHistoryRevision();
            pageError = false;
            setHistoryPaging({ busy: true, error: false, exhausted: false });
            const targetDays = oldestDay < initialDays ? initialDays : oldestDay + tf.days;
            const from = Math.min(calendarHistoryDays(targetDays, tf.minutes), maxDays);
            const page = from <= history.days ? Promise.resolve(null) : fetchChartHistory(
                contract,
                dateStrOffset(from),
                dateStrOffset(history.days + 1),
                { timeoutMs: 30_000, revision: pagingRevision, timeframe, sessionAligned, nearMonthHistory: sessionAligned },
            );
            page
                .then((k) => {
                    if (cancelled || loadedKeyRef.current !== loadKey) return;
                    const hadHiddenMinutes = oldestDay < history.days;
                    let added = false;
                    if (k) {
                        const page = toRaw(k);
                        const boundary = history.raw[0]?.time ?? Infinity;
                        added = (page[0]?.time ?? Infinity) < boundary;
                        history = prependPage(history, page, k.timeframe ?? 1, from, alignedType);
                        cache.set(history.resolution, history);
                    }
                    oldestDay = from;
                    if (!added && !hadHiddenMinutes) {
                        dryPages += 1;
                        return;
                    }
                    dryPages = 0;
                    const bars = barsForWindow(history, oldestDay, tf.minutes, sessionType);
                    applyBars(bars);
                    setEmpty(!bars.length);
                    setHistoryError(false);
                })
                .catch(() => {
                    if (!cancelled) pageError = true;
                })
                .finally(() => {
                    fetching = false;
                    if (!cancelled) setHistoryPaging({ busy: false, error: pageError, exhausted: dryPages >= 3 || oldestDay >= maxDays });
                });
            return true;
        };

        let warmTimer: ReturnType<typeof setTimeout> | undefined;
        const showHistory = () => {
            const bars = barsForWindow(history, oldestDay, tf.minutes, sessionType);
            applyBars(bars);
            loadedKeyRef.current = loadKey;
            loadMoreRef.current = loadMore;
            if (!bars.length) {
                // 之後由較舊分頁或 live K 棒補上，那時不得再動使用者調過的視圖
                fitAxes();
                setEmpty(true);
                return;
            }
            // Only warm the short 1m window once the user settles on a
            // visible intraday chart. A click in flight shares this request.
            if (history.resolution > 1 && tf.minutes < 1440 && !cache.has(1)) {
                warmTimer = setTimeout(() => {
                    if (document.visibilityState !== 'visible' || !hostRef.current?.clientWidth ||
                        cache.has(1) || dateStrOffset(0) !== today) return;
                    const days = TIMEFRAMES['1m'].days;
                    void fetchChartHistory(contract, dateStrOffset(days), today, {
                        revision: historySeq, timeframe: 1, timeoutMs: 30_000, preload: true, nearMonthHistory: sessionAligned,
                    }).then(k => {
                        // 缺前一晚夜盤的 1 分資料不留：切到 1 分時重新抓，由那次回應決定要不要重抓
                        if (k.pending_night) return;
                        if (historyRef.current.cache !== cache || cache.has(1) || (k.timeframe ?? 1) !== 1) return;
                        const raw = toRaw(k);
                        if (raw.length) cache.set(1, { ...history, resolution: 1, days, raw });
                    }).catch(() => { /* optional, never affect the visible series */ });
                }, 650);
            }
            const timeScale = chartRef.current?.timeScale();
            const priceScale = candleSeriesRef.current?.priceScale();
            if (viewport) {
                pendingViewRef.current = null;
                const last = bars.length - 1;
                const to = viewport.rightTime == null ? last + viewport.padding :
                    Math.max(0, Math.min(last, timeToLogical(bars.map(b => b.time), tf.minutes * 60, viewport.rightTime)));
                timeScale?.setVisibleLogicalRange({ from: to - viewport.span, to });
                if (viewport.prices && !priceScaleLogRef.current) priceScale?.setVisibleRange(viewport.prices);
                syncPriceAutoRef.current();
            } else {
                fitAxes();
            }
        };
        if (reusable) {
            showHistory();
            // Extend only the missing prefix. Live trades continue to update
            // the same minute source while the older page is in flight.
            if (oldestDay < initialDays) loadMore();
        } else {
            fetchChartHistory(contract, dateStrOffset(initialDays), today, {
                revision: historySeq, timeframe, sessionAligned, nearMonthHistory: sessionAligned,
                timeoutMs: 30_000,
            })
                .then((k) => {
                    // 只看日盤的圖用不到夜盤，不必等
                    pendingNight.report(source, !dayOnly && k.pending_night);
                    if (cancelled || !candleSeriesRef.current) return;
                    history.raw = toRaw(k);
                    history.resolution = k.timeframe ?? 1;
                    if (repairSource) {
                        // A REST snapshot can still end at 05:00 after the
                        // 08:45 trade. Only append absent buckets, never add
                        // volume twice when the snapshot already includes one.
                        const end = history.raw.at(-1)?.time;
                        if (end === undefined) {
                            history = repairSource;
                            oldestDay = Math.min(initialDays, history.days);
                        } else if (history.resolution % repairSource.resolution === 0) {
                            const { raw } = repairSource;
                            let start = raw.length;
                            while (start && raw[start - 1]!.time > end) start--;
                            if (start < raw.length) {
                                const tail = aggregate(raw.slice(start), history.resolution, alignedType, repairSource.resolution);
                                history.raw = history.raw.concat(tail);
                            }
                        }
                        cache.clear();
                    }
                    if (repairKeyRef.current === key) repairKeyRef.current = '';
                    cache.set(history.resolution, history);
                    showHistory();
                })
                .catch(() => {
                    if (cancelled) return;
                    if (repairKeyRef.current === key) repairKeyRef.current = '';
                    if (repairSource) {
                        history = repairSource;
                        oldestDay = Math.min(initialDays, history.days);
                        showHistory();
                    } else {
                        clearSeries();
                        fitAxes();
                        setEmpty(true);
                    }
                    setHistoryError(true);
                })
                .finally(() => {
                    if (!cancelled) setLoading(false);
                });
        }
        return () => {
            cancelled = true;
            clearTimeout(warmTimer);
        };
    }, [contract, tf, historySeq, dayOnly, marketSession, sessionType, alignedType, sessionAligned]);

    const { status: maHistoryStatus, retryBackfill: retryMAHistory } = useMAHistoryBackfill({
        // Automatic gap healing may reload history, but only a user refresh
        // or a different chart context starts a fresh MA paging budget.
        contextKey: `${contract.security_type}|${contract.code}|${tf.minutes}|${dayOnly}|${maHistoryGeneration}|${marketSession}`,
        required: maRequired, available: barsRef.current.length,
        loading, historyError, paging: historyPaging, loadMore: loadMoreRef,
        restart: refreshHistory,
    });

    // Live trade/index quote -> update the current bar. Index products use
    // quote_idx rather than the regular tick stream in Shioaji 1.7.
    if (liveQuote && liveQuote.code === contract.code) {
        const p = Number(liveQuote.close);
        if (Number.isFinite(p)) {
            lastPriceRef.current = p;
            lastPriceCodeRef.current = contract.code;
        }
    }
    useEffect(() => {
        const live = liveBarsRef.current;
        // 換商品後不沿用舊的累計基準：離開期間的量已在重新載入的歷史裡
        live.follow(contract.code);
        if (!candleSeriesRef.current) return;
        const fed = live.feed(quote, { code: contract.code, dayOnly: dayOnly ? contract.security_type : undefined });
        if (fed.kind !== 'trade') return;
        const { trade, trades } = fed;
        const series = candleSeriesRef.current;
        const bucketSec = tf.minutes * 60;
        const bucket = liveBucket(trade, tf.minutes, sessionType);
        // Keep inactive resolutions current even during a cold switch.
        for (const entry of historyRef.current.cache.values()) {
            for (const each of trades) appendLiveTrade(entry.raw, each, entry.resolution, alignedType);
        }
        if (loadedKeyRef.current !== `${contract.code}|${tf.minutes}|${dayOnly}|${marketSession}`) return;
        const last = barsRef.current.at(-1);
        // live 桶與歷史尾端出現 3 個桶以上的斷層（換時段/上游資料晚發布）
        // → 排程一次歷史補抓把洞補起來；live 桶照常先畫，補抓完成後
        // 整段重建。120s 節流避免上游持續缺料時反覆打
        if (
            last &&
            bucket - last.time > bucketSec * 3 &&
            Date.now() - gapReloadAtRef.current > 120_000
        ) {
            gapReloadAtRef.current = Date.now();
            gapRevisionRef.current = nextChartHistoryRevision();
            setHistorySeq(gapRevisionRef.current);
        }
        // 一次通知可能合併多筆成交：逐筆入棒，開高低與跨分鐘的量才會對
        const touched: Candle[] = [];
        for (const each of trades) {
            const hit = appendTrade(barsRef.current, liveBucket(each, tf.minutes, sessionType), each.price, each.volume);
            if (hit && touched.at(-1) !== hit) touched.push(hit);
        }
        const bar = touched.at(-1);
        if (!bar) return;
        // 價格格式跟著實際入圖的收盤價（股票跨價位級距時跳動點會變）
        priceFmtRef.current.sync(contract, bar.close);
        if (bar !== last) setDataVersion((v) => v + 1);
        else {
        if (liveIndicatorRef.current.length) {
            liveIndicatorTimerRef.current ??= setTimeout(() => {
                liveIndicatorTimerRef.current = undefined;
                let changed = false;
                for (const update of liveIndicatorRef.current) changed = update(barsRef.current) || changed;
                if (!changed) return;
                const hover = crosshairParamRef.current;
                updateLegendRef.current(hover?.point ? hover : undefined);
            }, 250);
        }
        // 重複的行情已由 live-bars 去重，這裡每筆都是新成交
        if (liveVolumeRef.current.length) {
            for (const update of liveVolumeRef.current) update(bar);
            const hover = crosshairParamRef.current;
            updateLegendRef.current(hover?.point ? hover : undefined);
        }
        }
        try {
            for (const each of touched) {
                series.update({
                    time: each.time as UTCTimestamp,
                    open: each.open,
                    high: each.high,
                    low: each.low,
                    close: each.close,
                });
            }
        } catch {
            // a rejected update (e.g. timestamp older than the series tail)
            // must never take the app down — history reload will resync
        }
        ohlcStore.bump(); // K 棒讀值跟著最新成交
        volProfileRef.current?.invalidate(); // 同價成交只加量，K 棒不變也要重畫分價量
        // 歷史載入失敗後 live bar 已開始堆 — 圖上有東西就不該再掛
        // 「無 K 線資料」（同值 setState React 會 bail out）
        setEmpty(false);
        // Live candles do not repair a failed history read. Keep its retry
        // state until history succeeds, including for MA warmup.
    }, [liveQuote, quote?.tick?.volume, contract.code, tf.minutes, dayOnly, marketSession, sessionType, alignedType, contract.security_type]);

    // indicator instances → chart series: overlays on the main pane,
    // every oscillator instance in its own sub-pane (lightweight-charts v5)
    const instancesKey = JSON.stringify(instances);
    // Zones skip the forming bar, which can close without any new data arriving.
    const [zoneTick, setZoneTick] = useState(0);
    useEffect(() => {
        const last = barsRef.current.at(-1);
        const hasZones = instances.some(i => !i.hidden && DEF_BY_TYPE.get(i.type)?.zones
            && (!i.visibleTf || i.visibleTf.includes(tf.minutes)));
        if (!last || !hasZones) return;
        const delay = msUntilClosed(last, tf.minutes, Date.now());
        if (delay <= 0) return;
        // setTimeout overflows past 2^31-1 ms; a capped timer re-arms itself.
        const timer = setTimeout(() => setZoneTick(v => v + 1), Math.min(delay, 2_147_483_647));
        return () => clearTimeout(timer);
    }, [dataVersion, instancesKey, tf.minutes, zoneTick]);
    useEffect(() => {
        const chart = chartRef.current;
        if (!chart) return;
        // remember the user-dragged proportions of every pane BEFORE
        // teardown — rebuilds must not reset the 上下圖比例
        try {
            const panes = chart.panes();
            const mainSf = panes[0]?.getStretchFactor();
            if (paneAssignRef.current.size && mainSf) paneStretchRef.current.set('__main', mainSf);
            paneAssignRef.current.forEach((paneIdx, instId) => {
                const sf = panes[paneIdx]?.getStretchFactor();
                if (sf) paneStretchRef.current.set(instId, sf);
            });
        } catch {
            // pane API differences must never take the chart down
        }
        for (const series of indSeriesRef.current) {
            try {
                chart.removeSeries(series);
            } catch {
                // already gone with chart teardown
            }
        }
        indSeriesRef.current = [];
        liveVolumeRef.current = [];
        liveIndicatorRef.current = [];
        clearTimeout(liveIndicatorTimerRef.current);
        liveIndicatorTimerRef.current = undefined;
        // drop the now-empty sub-panes (pane 0 = main chart)
        try {
            for (let i = chart.panes().length - 1; i >= 1; i--) {
                chart.removePane(i);
            }
        } catch {
            // pane API differences must never take the chart down
        }
        const paneAssign = new Map<string, number>();
        const bars = barsRef.current;
        if (bars.length === 0) {
            paneAssignRef.current = paneAssign; // no panes exist right now
            // 讀值也要清 — 序列移除了但 legend 讀 legendMetaRef，不清
            // 會殘留上一檔商品的指標數值（無 K 線資料卻顯示 MA 值）
            legendMetaRef.current = new Map();
            legendScopeRef.current = `${contract.code}|${tf.minutes}`;
            setLegendScope(legendScopeRef.current);
            setLegendValues({});
            setPaneLayouts({});
            return;
        }

        const toLineData = (pts: IndicatorPoint[]) =>
            pts.map((p) =>
                p.value === undefined
                    ? { time: p.time as UTCTimestamp }
                    : { time: p.time as UTCTimestamp, value: p.value },
            ) as SeriesDataItemTypeMap['Line'][];

        let paneIdx = 1;
        const candleByTime = new Map(bars.map(bar => [bar.time, bar]));
        legendMetaRef.current = new Map();
        legendScopeRef.current = `${contract.code}|${tf.minutes}`;
        for (const inst of instances) {
            const def = DEF_BY_TYPE.get(inst.type);
            if (!def) continue;
            if (inst.hidden) continue; // 眼睛關閉 — 保留設定不畫線
            // 時框顯示設定（TradingView Visibility on intervals）
            if (inst.visibleTf && !inst.visibleTf.includes(tf.minutes)) {
                continue;
            }
            const params: Record<string, number> = {};
            for (const p of def.params) {
                params[p.key] = inst.params[p.key] ?? p.def;
            }
            let out: Record<string, IndicatorPoint[]>;
            try {
                out = def.compute(bars, params);
            } catch {
                continue; // a bad param combination must not kill the chart
            }
            const pane = def.category === 'pane' ? paneIdx++ : 0;
            if (pane > 0) paneAssign.set(inst.id, pane);
            if (def.zones) {
                const zones = def.zones(bars, params, tf.minutes);
                const items: ZoneLayerItem[] = def.outputs.flatMap((o) => {
                    const st = outputStyle(inst, def, o.key);
                    if (!st.visible) return [];
                    return (zones[o.key] ?? []).map((zone) => ({
                        zone, label: o.label, color: st.color, opacity: st.opacity,
                        width: st.width, dashed: o.border === 'dashed',
                    }));
                });
                if (items.length > 0) {
                    // Invisible anchor on the candle price scale; it only
                    // supplies price → pixel conversion for the primitive.
                    const anchor = chart.addSeries(LineSeries, {
                        lineVisible: false,
                        crosshairMarkerVisible: false,
                        priceLineVisible: false,
                        lastValueVisible: false,
                        autoscaleInfoProvider: () => null,
                    });
                    anchor.setData(toLineData(bars.map(b => ({ time: b.time, value: b.close }))));
                    anchor.attachPrimitive(new ZoneLayer(items));
                    indSeriesRef.current.push(anchor as ISeriesApi<'Line' | 'Histogram'>);
                }
            }
            let firstSeries: ISeriesApi<'Line' | 'Histogram'> | null = null;
            const liveOutputs: ((out: Record<string, IndicatorPoint[]>, time: number) => boolean)[] = [];
            const metas: {
                label: string;
                color: string;
                series: ISeriesApi<'Line' | 'Histogram'>;
                last?: number;
                precision?: number;
                points?: readonly IndicatorPoint[];
                showDirection?: boolean;
                volume?: boolean;
            }[] = [];
            const lastVal = (pts: IndicatorPoint[]) => {
                for (let i = pts.length - 1; i >= 0; i--) {
                    if (pts[i]!.value !== undefined) return pts[i]!.value;
                }
                return undefined;
            };
            // per-instance precision → axis/legend number formatting
            const priceFormatOpt =
                inst.precision !== undefined
                    ? {
                          priceFormat: {
                              type: 'price' as const,
                              precision: inst.precision,
                              minMove: Math.pow(10, -inst.precision),
                          },
                      }
                    : inst.type === 'volume' ? { priceFormat: { type: 'volume' as const } } : {};
            const labelOpts = {
                priceLineVisible: false,
                lastValueVisible: inst.showLabels ?? false,
            };
            // By default, distant overlays do not flatten the visible candles.
            // The explicit scale toggle includes them without changing the
            // time window. Sub-panes always keep their native autoscaling.
            const scaleOpts = pane === 0 && !includeIndicatorsInScale
                ? { autoscaleInfoProvider: () => null } : {};
            for (const o of def.outputs) {
                const pts = out[o.key];
                if (!pts) continue;
                const st = outputStyle(inst, def, o.key);
                if (!st.visible) continue;
                const color = colorWithOpacity(st.color, st.opacity);
                // 價格帶（上下緣序列之間的填色區域）：逐根交給
                // PriceBandPrimitive 繪製，anchor series 用中線供座標、
                // legend 與 hover（三者一致）。下緣序列在 `<key>_lo`。
                // 只有下緣序列真的存在才走 band 分支；編輯器把一般輸出誤選成
                // 「區域帶」時不會憑空消失，而是退回以一般線繪製（看得見）
                const loSer = o.kind === 'band' ? out[`${o.key}_lo`] : undefined;
                if (o.kind === 'band' && loSer) {
                    const loByTime = new Map(
                        loSer.map((p) => [p.time, p.value]),
                    );
                    const bandPoints: PriceBandPoint[] = [];
                    const midPts: IndicatorPoint[] = [];
                    for (const p of pts) {
                        const lo = loByTime.get(p.time);
                        if (p.value === undefined || lo === undefined) {
                            midPts.push({ time: p.time }); // 缺值 → 斷開
                            continue;
                        }
                        bandPoints.push({
                            time: p.time as UTCTimestamp,
                            top: p.value,
                            bottom: lo,
                        });
                        midPts.push({ time: p.time, value: (p.value + lo) / 2 });
                    }
                    if (bandPoints.length === 0) continue;
                    // 主圖：使用者開啟「含指標」才把上下緣納入縮放。
                    // 副圖：band 就是這個 pane 唯一的內容，必須提供價格範圍，
                    // 否則整個 pane 沒有尺度（預設 -0.5~0.5），畫了也看不見。
                    // 範圍取可見區間內的上下緣，縮放/捲動時 y 軸跟著調整；
                    // 可見區間沒有點時才退回全歷史範圍。
                    let bandMin = Infinity;
                    let bandMax = -Infinity;
                    for (const bp of bandPoints) {
                        const lo = Math.min(bp.top, bp.bottom);
                        const hi = Math.max(bp.top, bp.bottom);
                        if (lo < bandMin) bandMin = lo;
                        if (hi > bandMax) bandMax = hi;
                    }
                    const anchor = chart.addSeries(
                        LineSeries,
                        {
                            color: 'rgba(0,0,0,0)',
                            lineVisible: false,
                            crosshairMarkerVisible: false,
                            autoscaleInfoProvider:
                                pane === 0 && !includeIndicatorsInScale
                                    ? () => null
                                    : () => {
                                          const vr = chart
                                              .timeScale()
                                              .getVisibleRange();
                                          const r = vr
                                              ? bandRangeIn(
                                                    bandPoints,
                                                    vr.from as number,
                                                    vr.to as number,
                                                )
                                              : null;
                                          return {
                                              priceRange: r ?? {
                                                  minValue: bandMin,
                                                  maxValue: bandMax,
                                              },
                                          };
                                      },
                            ...labelOpts,
                            ...priceFormatOpt,
                        },
                        pane,
                    );
                    anchor.setData(toLineData(midPts));
                    anchor.attachPrimitive(
                        new PriceBandPrimitive({
                            points: bandPoints,
                            // 淡填色＋略透明的細邊（見 price-band.ts 的
                            // BAND_*_OPACITY）；透明度設定等比例套用
                            ...bandColors(st.color, st.opacity),
                            borderStyle: o.border ?? 'solid',
                            borderWidth: st.width,
                        }),
                    );
                    indSeriesRef.current.push(
                        anchor as ISeriesApi<'Line' | 'Histogram'>,
                    );
                    firstSeries ??= anchor as ISeriesApi<'Line' | 'Histogram'>;
                    const lastMid = midPts.reduce<number | undefined>(
                        (acc, p) => (p.value !== undefined ? p.value : acc),
                        undefined,
                    );
                    metas.push({
                        label: o.label,
                        color: st.color,
                        series: anchor as ISeriesApi<'Line' | 'Histogram'>,
                        last: lastMid,
                        precision: inst.precision,
                        points: midPts,
                    });
                    continue;
                }
                const barColor = (value: number, bar: Candle | undefined) =>
                    o.colorByCandle && !(inst.styles?.[o.key]?.color ?? inst.colors[o.key])
                        ? bar!.close >= bar!.open
                            ? colorWithOpacity(colors.up, st.opacity * 0.42)
                            : colorWithOpacity(colors.down, st.opacity * 0.4)
                        : o.signed
                          ? value >= 0
                              ? colors.upVol
                              : colors.downVol
                          : color;
                let s: ISeriesApi<'Line' | 'Histogram' | 'Area'>;
                if (st.plot === 'histogram') {
                    s = chart.addSeries(
                        HistogramSeries,
                        { color, ...labelOpts, ...priceFormatOpt, ...scaleOpts },
                        pane,
                    );
                    s.setData(
                        pts
                            .filter((p) => p.value !== undefined)
                            .map((p) => ({
                                time: p.time as UTCTimestamp,
                                value: p.value!,
                                color: barColor(p.value!, candleByTime.get(p.time)),
                            })),
                    );
                } else if (st.plot === 'area') {
                    s = chart.addSeries(
                        AreaSeries,
                        {
                            lineColor: color,
                            lineWidth: st.width,
                            topColor: colorWithOpacity(
                                st.color,
                                Math.min(st.opacity, 28),
                            ),
                            bottomColor: 'rgba(0, 0, 0, 0)',
                            crosshairMarkerVisible: false,
                            ...labelOpts,
                            ...priceFormatOpt,
                            ...scaleOpts,
                        },
                        pane,
                    );
                    s.setData(toLineData(pts));
                } else {
                    s = addIndicatorLineSeries(
                        chart,
                        pane,
                        pts,
                        toLineData(pts),
                        {
                            color,
                            width: st.width,
                            dashed: o.kind === 'dashed',
                            plot: st.plot,
                            extraOptions: { ...labelOpts, ...priceFormatOpt, ...scaleOpts },
                        },
                    );
                }
                indSeriesRef.current.push(
                    s as ISeriesApi<'Line' | 'Histogram'>,
                );
                firstSeries ??= s as ISeriesApi<'Line' | 'Histogram'>;
                if (inst.type === 'volume') {
                    liveVolumeRef.current.push((bar) => {
                        const point = pts.at(-1);
                        if (point?.time !== bar.time) return;
                        point.value = bar.volume;
                        meta.last = bar.volume;
                        try {
                            s.update({
                                time: bar.time as UTCTimestamp,
                                value: bar.volume,
                                ...(st.plot === 'histogram' ? { color: barColor(bar.volume, bar) } : {}),
                            });
                        } catch {
                            // 同 K 棒 update：被拒絕時等下一次重建
                        }
                    });
                }
                else {
                    liveOutputs.push((next, time) => {
                        const point = pts.at(-1);
                        const value = next[o.key]?.at(-1);
                        if (point?.time !== time || value?.time !== time || value.value === undefined || value.value === point.value) return false;
                        point.value = value.value;
                        meta.last = value.value;
                        try {
                            s.update({
                                time: time as UTCTimestamp,
                                value: value.value,
                                ...(st.plot === 'histogram' ? { color: barColor(value.value, barsRef.current.at(-1)) } : {}),
                            });
                        } catch {
                            // 被拒絕時等下一次重建
                        }
                        return true;
                    });
                }
                const meta = {
                    label: o.label,
                    color: inst.type === 'volume' && !(inst.styles?.[o.key]?.color ?? inst.colors[o.key]) ? colors.text : st.color,
                    series: s as ISeriesApi<'Line' | 'Histogram'>,
                    last: lastVal(pts),
                    precision: inst.precision,
                    points: pts,
                    showDirection: inst.type === 'sma',
                    volume: inst.type === 'volume',
                };
                metas.push(meta);
            }
            if (liveOutputs.length) {
                liveIndicatorRef.current.push((current) => {
                    const time = current.at(-1)?.time;
                    if (time === undefined) return false;
                    let next: Record<string, IndicatorPoint[]>;
                    try {
                        next = def.compute(current, params);
                    } catch {
                        return false;
                    }
                    let changed = false;
                    for (const update of liveOutputs) changed = update(next, time) || changed;
                    return changed;
                });
            }
            // 圖上不顯示數值時 legend 只留名稱
            legendMetaRef.current.set(
                inst.id,
                (inst.showValues ?? true) ? metas : [],
            );
            // reference levels（RSI 30/70、KD 20/80…）in the sub-pane
            if (pane > 0 && firstSeries && def.levels) {
                for (const lv of def.levels) {
                    firstSeries.createPriceLine({
                        price: lv,
                        color: colors.refLine,
                        lineWidth: 1,
                        lineStyle: LineStyle.Dotted,
                        axisLabelVisible: false,
                        title: '',
                    });
                }
            }
        }
        // Restore existing proportions; new panes share the space below a
        // main chart with a larger default weight.
        try {
            const panes = chart.panes();
            if (panes[0]) panes[0].setStretchFactor(paneStretchRef.current.get('__main') ?? 3);
            paneAssign.forEach((paneIdx, instId) => {
                const sf = paneStretchRef.current.get(instId);
                if (sf) {
                    panes[paneIdx]?.setStretchFactor(sf);
                } else {
                    panes[paneIdx]?.setStretchFactor(1);
                }
            });
        } catch {
            // pane API differences must never take the chart down
        }
        // 對數座標只給主圖：lightweight-charts 會把主圖 right 軸的設定當成之後新建
        // pane 的預設，副圖重建後明確設回線性。自動縮放也一樣：主圖價格軸切到手動後，
        // 新建的副圖會跟著不自動縮放，只在建立當下算一次範圍，之後更大的量柱
        // 超出範圍、被頂端資訊列蓋住（看起來好幾根一樣高），所以一併設回自動
        try {
            for (let i = chart.panes().length - 1; i >= 1; i--) {
                chart.priceScale('right', i).applyOptions({ mode: PriceScaleMode.Normal, autoScale: true });
            }
        } catch {
            // pane API differences must never take the chart down
        }
        paneAssignRef.current = paneAssign;
        // Reserve an opaque information strip above each pane's data. The
        // inset is a pixel margin read on every autoscale pass, so it follows
        // the pane's current height without a measure → ratio round trip
        // (which read stale heights during rebuilds and hid the tallest bars).
        const insetPanes = new Set<number>();
        for (const series of indSeriesRef.current) {
            // per series: one failure must not leave other panes uninset
            try {
                const seriesPane = series.getPane();
                const idx = seriesPane.paneIndex();
                if (idx === 0) continue;
                const prev = series.options().autoscaleInfoProvider as AutoscaleProvider | undefined;
                series.applyOptions({
                    autoscaleInfoProvider: withHeaderInset(prev,
                        () => headerInsetPx(paneInfoHeight + 6, seriesPane.getHeight())),
                });
                if (!insetPanes.has(idx)) {
                    insetPanes.add(idx);
                    seriesPane.priceScale('right').applyOptions({ scaleMargins: { top: 0, bottom: 0.06 } });
                }
            } catch {
                // pane API differences must never take the chart down
            }
        }
        // Keep the strip's DOM position in sync when panes are resized.
        let disposed = false;
        let measureFrame: number | undefined;
        let stopSizeTracking = () => {};
        try {
            const host = hostRef.current;
            const observed = new Set<HTMLElement>();
            let pendingFrames = 0;
            const schedule = () => {
                if (!disposed && measureFrame === undefined) measureFrame = requestAnimationFrame(measure);
            };
            const ro = new ResizeObserver(schedule);
            const observe = (element: HTMLElement | null) => {
                if (!element || observed.has(element)) return;
                observed.add(element);
                ro.observe(element);
            };
            const measure = () => {
                measureFrame = undefined;
                if (disposed) return;
                // LWC creates pane widgets on its next animation frame. Bind
                // observers when those live elements actually become available.
                const panes = chart.panes();
                panes.forEach(pane => observe(pane.getHTMLElement()));
                const hostTop = host?.getBoundingClientRect().top ?? 0;
                const layouts: Record<string, { top: number; height: number; axisWidth: number }> = {};
                paneAssign.forEach((paneIdx, instId) => {
                    const pane = panes[paneIdx];
                    const el = pane?.getHTMLElement();
                    if (pane && el && Number.isFinite(el.getBoundingClientRect().top)) {
                        const height = pane.getHeight();
                        layouts[instId] = { top: el.getBoundingClientRect().top - hostTop,
                            height, axisWidth: pane.priceScale('right').width() };
                    }
                });
                setPaneLayouts(previous => Object.keys(previous).length === Object.keys(layouts).length
                    && Object.entries(layouts).every(([id, layout]) => previous[id]?.top === layout.top
                        && previous[id]?.height === layout.height && previous[id]?.axisWidth === layout.axisWidth) ? previous : layouts);
                if (Object.keys(layouts).length < paneAssign.size && pendingFrames++ < 4) schedule();
            };
            observe(host);
            paneRoRef.current = ro;
            chart.timeScale().subscribeSizeChange(schedule);
            stopSizeTracking = () => chart.timeScale().unsubscribeSizeChange(schedule);
            schedule();
        } catch {
            setPaneLayouts({}); // pane API 不可用 → 副圖 legend 退回主圖堆疊
        }
        // Rebuilds replace series identities; MA readouts use bar time so a
        // stationary crosshair keeps its selected bar when new data arrives.
        const hover = crosshairParamRef.current;
        updateLegendRef.current(hover?.point ? hover : undefined);
        return () => {
            disposed = true;
            clearTimeout(liveIndicatorTimerRef.current);
            liveIndicatorTimerRef.current = undefined;
            stopSizeTracking();
            if (measureFrame !== undefined) cancelAnimationFrame(measureFrame);
            paneRoRef.current?.disconnect();
            paneRoRef.current = null;
        };
    }, [dataVersion, zoneTick, instancesKey, themeKey, tf.minutes, customVer, paneInfoHeight, includeIndicatorsInScale]);

    // recalibrate the view — re-fit both axes after the user has panned or
    // dragged the price scale into a corner (issue #6: no reset control)
    const resetView = () => {
        const chart = chartRef.current;
        if (!chart) return;
        restorePriceAutoScale();
        chart.timeScale().fitContent();
    };

    // draw working-order price lines (buy=up color / sell=down color)
    const orderKey = JSON.stringify(
        workingOrders.map((t) => [
            t.order.id,
            t.status.modified_price || t.order.price,
            remainingWorkingOrderQuantity(t),
        ]),
    );
    useWorkingOrderLines({
        seriesRef: candleSeriesRef, workingOrdersRef, orderLinesRef,
        orderKey, themeKey, code: contract.code, orderLineLock, ordersUnverified, colors,
    });

    const drawingsRef = useRef<ChartDrawingsApi | null>(null);
    const orderDragContext = `${contract.security_type}:${contract.code}:${tf.minutes}:${dayOnly}:${historySeq}:${marketSession}`;
    const orderDragContextRef = useRef(orderDragContext);
    orderDragContextRef.current = orderDragContext;
    // 可拖曳調整的富邦條件單線（CONTEXT.md「條件單線」）：放開後只開確認視窗，不直接送出
    const exitLines = brokerExits?.view.result?.conditions ?? NO_EXIT_LINES;
    const exitLinesKey = JSON.stringify(exitLines);
    const exitHandlesRef = useRef<readonly ExitLineHandle[]>([]);
    const onExitLineDropRef = useRef<((exit: BrokerExitLine, price: number) => void) | undefined>(undefined);
    onExitLineDropRef.current = (exit, price) => {
        const account = order.orderAccountView.active;
        const problem = exitAdjustProblem(exit, price, lastPriceCodeRef.current === contract.code ? lastPriceRef.current : null);
        const draft = problem ? null : adjustExitDraft(exit, price, {
            futures: contract.security_type === 'FUT', symbol: contract.target_code || contract.code,
            name: (contract as { name?: string }).name,
            ...(account ? { account: { broker_id: account.broker_id, account_id: account.account_id } } : {}),
            deliveryDate: (contract as { delivery_date?: string }).delivery_date,
        });
        if (!draft) {
            notify({ kind: 'err', title: '沒有調整條件單', body: `${problem ?? '這張條件單不能從圖上調整'}。原條件單沒有變動。` });
            return;
        }
        // 開視窗的同時重查：原條件單若已觸發或取消，視窗會擋下送出
        brokerExits?.refresh?.();
        setExitDraft(draft);
    };
    // 拖曳委託線改價（CONTEXT.md「委託線」）；這一下歸不歸它由指標擁有者決定
    const orderLine = useOrderLineDrag({
        hostRef,
        chartRef,
        seriesRef: candleSeriesRef,
        workingOrdersRef,
        orderLinesRef,
        contractRef,
        contextRef: orderDragContextRef,
        drawingsRef,
        onOrdersChangedRef,
        // 點價武裝中條件單線不擋點價，也不能拖
        exitLines: () => modeRef.current === 'observe' ? exitHandlesRef.current : [],
        onExitLineDropRef,
    });
    // 舊委託線／條件單線被重建前也要還原／解除拖曳；render 後、effect 前的事件由 context 核對阻擋。
    useLayoutEffect(() => { orderLine.cancel(); }, [orderLine, orderDragContext, orderKey, exitLinesKey, themeKey, orderLineLock]);

    // 畫圖工具（issue #122 二／三）。宣告在建立圖表的 effect 之後（同一個
    // 元件的 effect 依宣告順序執行）— 掛 primitive 時 candleSeriesRef 才有值
    const barTimesRef = useRef<number[]>([]);
    useEffect(() => {
        barTimesRef.current = barsRef.current.map((b) => b.time);
    }, [dataVersion]);
    const crosshairFree = useChartCrosshairFree();
    const drawings = useChartDrawings({
        contract,
        contextKey: `${tf.minutes}:${dayOnly}:${historySeq}:${marketSession}`,
        hostRef,
        chartRef,
        seriesRef: candleSeriesRef,
        getTimes: () => barTimesRef.current,
        tradeArmed: mode !== 'observe',
        onInvalidateInteraction: () => {
            // 畫圖互動使點價武裝作廢時，畫面同時解除武裝（不留下「看起來武裝、
            // 點了沒反應」）；不使序號前進的取消（例如武裝時收起畫圖）不影響武裝
            if (modeRef.current !== 'observe' && armedDrawingSequenceRef.current !== drawingsRef.current?.interactionSequence()) {
                modeRef.current = 'observe';
                armedDrawingSequenceRef.current = null;
                setMode('observe');
            }
            return orderLine.cancel();
        },
        onEnterDrawingMode: () => {
            modeRef.current = 'observe';
            setMode('observe');
        },
        themeMode: baseMode(themeSettings),
        getBars: () => barsRef.current,
        // 量測換算損益：期貨／選擇權＝口數 × 乘數；股票＝張數 × 1000 股
        // （零股＝股數）。不知道乘數時不顯示損益
        pnlPerPoint: drawingPnlPerPoint(contract, orderMarket, orderSettings),
        chartBackground: colors.labelBg,
        // 工具列「十字線自由移動」：開＝游標在哪就在哪（Normal）；預設 Magnet 吸到收盤價
        crosshairMode: crosshairFree ? CrosshairMode.Normal : CrosshairMode.Magnet,
    });
    drawingsRef.current = drawings;
    // K 線圖滑鼠的唯一入口：依指標擁有者分派給委託線、畫圖、點價下單或圖表
    const chartPointer = useChartPointer({
        hostRef,
        drawings: () => drawingsRef.current?.pointer ?? null,
        orderLine: () => orderLine,
        tradeArmed: () => modeRef.current !== 'observe',
    });
    chartPointerRef.current = chartPointer;

    // 畫圖存不進 localStorage（配額滿）— 畫面上的物件還在，但關掉就沒了。
    // 多張圖同時訂閱，notice 只由第一張拿到的圖發出
    const drawingsSaveFailed = useDrawingsSaveFailed();
    useEffect(() => {
        if (!drawingsSaveFailed || !takeDrawingSaveErrorNotice()) return;
        notify({
            kind: 'err',
            title: '畫圖未能儲存',
            body: '瀏覽器儲存空間已滿，新的畫圖只保留到關閉視窗為止。請刪除部分畫圖後再試。',
        });
    }, [drawingsSaveFailed]);

    // 物件上限、載入截斷、復原／重做衝突共用畫圖通知
    const drawingNotices = useDrawingNotices();
    useEffect(() => {
        if (!drawingNotices.length) return;
        for (const body of takeDrawingNotices()) notify({ kind: 'err', title: '畫圖工具', body });
    }, [drawingNotices]);

    useTriggerLines({ seriesRef: candleSeriesRef, triggers, themeKey, contract, colors });
    useBrokerExitPriceLines({ seriesRef: candleSeriesRef, lines: exitLines, themeKey, contract, colors, handlesRef: exitHandlesRef, orderLineLock });

    // 主圖堆疊只放：主圖疊加類、被隱藏/此時框停用、或 pane 尚未量到位置的
    const mainLegendInsts = instances.filter((inst) => {
        const def = DEF_BY_TYPE.get(inst.type);
        if (!def) return false;
        const offTf =
            !!inst.visibleTf && !inst.visibleTf.includes(tf.minutes);
        return (
            def.category === 'overlay' ||
            !!inst.hidden ||
            offTf ||
            paneLayouts[inst.id] === undefined
        );
    });
    // 交易／畫圖模式提示（在左上角圖例欄的流裡，見 styles.hintSlot）
    const hintMaxWidth = hostWidth > 0 ? { maxWidth: Math.max(120, hostWidth - 80) } : undefined;
    const modeHintEl = shownMode !== 'observe' ? (
        <div className={styles.hintSlot}>
            <div className={styles.modeHint} style={hintMaxWidth}>
                交易模式 · {brokerCapabilities(knownServerInfo()).brokerExits && (shownMode === 'stop' || shownMode === 'take')
                    ? `點擊價位 → 設定${shownMode === 'stop' ? '停損' : '停利'}（建立富邦券商條件單，${exitNoConfirm
                        && brokerCapabilities(knownServerInfo()).brokerWrites
                        ? '免確認：點下去立即送出' : '送出前會再確認'}）`
                    : chartModeHint(shownMode, orderSettings, orderMarket ?? 'S')}
                {/* 鎖定時點在委託線上會被吃掉不下單，先講清楚免得挪一下就在旁邊價位下單 */}
                {orderLineLock && <span className={styles.modeHintNote}>委託線鎖定中：點在線上不下單</span>}
            </div>
        </div>
    ) : mode === 'observe' && drawings.tool ? (
        <div className={styles.hintSlot}>
            <div className={styles.drawHint} style={hintMaxWidth}>
                畫圖模式 · {toolDef(drawings.tool).label}：{DRAW_HINT[drawings.tool]}（Esc 取消）
            </div>
        </div>
    ) : null;

    useChartAiSource({
        panelId, contract, interval, tfMinutes: tf.minutes, dayOnly, sessionType, themeSettings,
        chartRef, barsRef, historyRef, instances, drawings, quote,
    });

    return (
        <div className={styles.wrap}
            onPointerDownCapture={() => { if (panelService && panelId) panelService.focus(panelId); }}
            onFocusCapture={() => { if (panelService && panelId) panelService.focus(panelId); }}>
            <div className={styles.toolbar}>
                <ChartIntervalToolbar interval={interval} onPick={pickTimeframe} />
                {canDayOnly && (
                    // 單一切換鈕（亮＝僅日盤）— 工具列寬度吃緊，不另開
                    // 「全盤」鈕與分隔線，窄面板才不會提早折行
                    <Button size="compact" variant="outline"
                        className={styles.tfBtn[dayOnly ? 'active' : 'normal']}
                        title={
                            dayOnly
                                ? `僅日盤（${daySessionLabel(contract.security_type)}），指標也只用日盤計算 — 點擊切回全盤`
                                : `全盤（日盤＋夜盤）— 點擊改為僅日盤 ${daySessionLabel(contract.security_type)}`
                        }
                        aria-pressed={dayOnly}
                        onClick={() => pickSessionMode(dayOnly ? 'all' : 'day')}
                    >
                        日盤
                    </Button>
                )}
                <ChartViewToggles onResetView={resetView}
                    showOhlc={showOhlc} onToggleOhlc={toggleOhlc}
                    showHighLow={showHighLow} onToggleHighLow={toggleHighLow}
                    showVolProfile={showVolProfile} onToggleVolProfile={toggleVolProfile} volProfileDensity={volProfileDensity}
                    showPivot={showPivot} pivotApplies={pivotApplies} onTogglePivot={togglePivot}
                    logScale={logScale} onToggleLogScale={isCombo ? null : toggleLogScale}
                    crosshairFree={crosshairFree} gridStyle={gridStyle} />
                <span className={styles.toolbarDivider} />
                <ChartTradeControls contract={contract} order={order} isCombo={isCombo} workingOrders={workingOrders}
                    orderLineLock={orderLineLock} orderLockShortcut={orderLockShortcut}
                    shownMode={shownMode} onTradeMode={setTradeMode} />
                <div className={styles.chartTools} role="group" aria-label="圖表工具">
                    <Button size="compact" variant="outline"
                        className={
                            styles.indicatorBtn[
                                instances.length > 0 ? 'active' : 'normal'
                            ]
                        }
                        onClick={() => setPickerOpen(true)}
                    >
                        指標
                    </Button>
                    <RefreshButton label="更新歷史" loading={loading} onClick={refreshHistory} />
                </div>
                {exitDraft && (
                    <BrokerExitDialog draft={exitDraft} getLast={() => lastPriceCodeRef.current === contract.code ? lastPriceRef.current : null} onClose={() => setExitDraft(null)}
                        replaced={exitReplaceCheck(exitDraft.replaces, brokerExits?.view)} />
                )}
                {pickerOpen && (
                    <IndicatorDialog
                        instances={instances}
                        management={{ timeframe: tf.minutes, onSettings: openSettings,
                            onToggle: id => patchInstance(id, { hidden: !instances.find(instance => instance.id === id)?.hidden }),
                            onReorder: reorderIndicators, onRemove: removeIndicator, onDuplicate: duplicateIndicator }}
                        onAdd={addIndicator}
                        onAddMAGroup={addMAGroup}
                        maHistoryStatus={maHistoryStatus}
                        onRetryMAHistory={retryMAHistory}
                        onClose={() => setPickerOpen(false)}
                        onSaveDefaults={panelService ? () => {
                            saveInstances(savedInstances);
                            notify({ kind: 'info', title: '已儲存指標預設', body: '新圖與回測圖表使用此設定；其他現有面板維持原設定。' });
                        } : undefined}
                    />
                )}
                {settingsInst && (
                    <IndicatorSettingsModal
                        inst={settingsInst}
                        isNew={indicators.settingsIsNew}
                        currentTimeframe={tf.minutes}
                        timeframes={INDICATOR_TIMEFRAMES}
                        onPatch={(patch) =>
                            patchInstance(settingsInst.id, patch)
                        }
                        onRemove={() => removeIndicator(settingsInst.id)}
                        onCommit={commitSettings}
                        onCancel={cancelSettings}
                    />
                )}

            </div>
            <MAHistoryNotice status={maHistoryStatus} onRetry={retryMAHistory} />
            <div className={styles.chartRow}>
            <ChartDrawingTools api={drawings} />
            <div className={styles.chartColumn}>
                {(showOhlc || mainLegendInsts.length > 0) && <div className={styles.chartReadouts} data-chart-readouts="main" data-drawing-overlay>
                    {showOhlc && <OhlcLegend store={ohlcStore} getBars={() => barsRef.current}
                        decimalsFor={ohlcDecimals} width={hostWidth} colors={colors} />}
                    <MaLegend
                        items={mainLegendInsts.filter(inst => inst.type === 'sma').map(inst => {
                            const value = legendValues[inst.id]?.[0];
                            return {
                                id: inst.id, period: inst.params.period ?? 20,
                                color: value?.color ?? outputStyle(inst, DEF_BY_TYPE.get('sma')!, 'line').color,
                                text: value?.text ?? '—', direction: value?.direction ?? null,
                                hidden: inst.hidden, offTf: !!inst.visibleTf && !inst.visibleTf.includes(tf.minutes),
                                showValues: inst.showValues ?? true,
                                first: indicatorPeers(instances, inst.id)[0]?.id === inst.id,
                                last: indicatorPeers(instances, inst.id).at(-1)?.id === inst.id,
                            };
                        })}
                        maxWidth={Math.max(80, (hostWidth || 800) - 16)}
                        onSettings={openSettings}
                        onToggle={id => patchInstance(id, { hidden: !instances.find(inst => inst.id === id)?.hidden })}
                        onRemove={removeIndicator} onDuplicate={duplicateIndicator} onMove={moveIndicator}
                        onFavorite={() => toggleFavorite('sma')}
                    />
                    {mainLegendInsts.some(inst => inst.type !== 'sma') && <div className={styles.legendWrap}>
                        {mainLegendInsts.filter(inst => inst.type !== 'sma').map(inst => <IndicatorLegendRow key={inst.id}
                            inst={inst} tfMinutes={tf.minutes} values={legendValues[inst.id] ?? []} indicators={indicators}
                            scopeKey={legendScope} />)}
                    </div>}
                </div>}
            <div ref={hostRef} className={styles.chartHost} data-chart-canvas="true">
                {/* data-drawing-overlay：host 上的畫圖與委託線 capture handler 都會略過這一下 */}
                {/* 價格軸右下角：「含指標」決定自動縮放框住哪些東西，「自動」表示／恢復自動縮放 */}
                <div className={styles.priceAxisCorner}>
                    <button type="button" data-drawing-overlay
                        className={styles.priceScaleOptBtn[includeIndicatorsInScale ? 'on' : 'off']}
                        aria-label="自動縮放持續包含主圖指標"
                        aria-pressed={includeIndicatorsInScale}
                        title={includeIndicatorsInScale
                            ? '自動縮放：含主圖指標（開啟中）。捲動、縮放或有新行情時，Y 軸持續把 MA200 等指標留在畫面內。點擊改回只依 K 棒縮放'
                            : '自動縮放：只依 K 棒（目前）。開啟後，捲動、縮放或有新行情時，Y 軸會持續把 MA200 等主圖指標留在畫面內；較遠的指標會使 K 棒變小'}
                        onClick={toggleIndicatorScale}>
                        含指標
                    </button>
                    <button type="button" data-drawing-overlay
                        className={styles.priceScaleOptBtn[priceBarLocked ? 'on' : 'off']}
                        aria-label="K 棒比例鎖定"
                        aria-pressed={priceBarLocked}
                        title={priceBarLocked
                            ? '鎖定 K 棒比例（開啟中）：左右縮放時價格軸等比例跟著縮放，K 棒形狀不變，價格軸無法單獨縮放。要調整比例請先點擊解除'
                            : '鎖定 K 棒比例：左右縮放時價格軸等比例跟著縮放，K 棒形狀與趨勢線角度不變；開啟後價格軸不再自動縮放'}
                        onClick={togglePriceBarLock}>
                        鎖比例
                    </button>
                    <button type="button" data-drawing-overlay
                        className={priceAutoScale ? styles.priceAutoBtn.auto : styles.priceAutoBtn.manual}
                        aria-pressed={priceAutoScale}
                        title={priceAutoScale
                            ? '價格軸自動縮放中｜價格軸上滾輪或 Alt（⌥）＋滾輪：垂直縮放'
                            : priceBarLocked
                                ? '已鎖定 K 棒比例，點此解除並恢復自動縮放（或雙擊價格軸）'
                                : '價格軸已手動縮放，點此恢復自動（或雙擊價格軸）'}
                        onClick={restorePriceAutoScale}>
                        自動
                    </button>
                </div>
                {loading && (
                    <div className={styles.emptyMsg}>
                        <AsyncStatus phase='loading' text={`載入 ${interval} K 線…`} className={panel.mono} />
                    </div>
                )}
                {empty && !loading && (
                    <div className={styles.emptyMsg}>
                        <AsyncStatus phase={historyError ? 'error' : 'empty'}
                            text={historyError ? 'K 線歷史無法取得，請更新歷史' : '無 K 線資料'}
                            className={panel.mono} />
                    </div>
                )}
                <ChartOrderList hint={modeHintEl} workingOrders={workingOrders} triggers={triggers} brokerExits={brokerExits}
                    onOrdersChangedRef={onOrdersChangedRef} />
                {/* Opaque headers reserve their own strip above each pane's data. */}
                {instances.map((inst) => {
                    const def = DEF_BY_TYPE.get(inst.type);
                    if (!def || def.category !== 'pane' || inst.hidden) {
                        return null;
                    }
                    if (
                        inst.visibleTf &&
                        !inst.visibleTf.includes(tf.minutes)
                    ) {
                        return null;
                    }
                    const layout = paneLayouts[inst.id];
                    if (!layout) return null;
                    return (
                        <div
                            key={`pane-legend-${inst.id}`}
                            className={styles.paneLegend}
                            data-chart-readouts="pane"
                            data-pane-indicator={inst.type}
                            data-drawing-overlay
                            data-collapsed={layout.height < paneInfoHeight}
                            style={{ top: layout.top, height: Math.min(paneInfoHeight, layout.height), right: layout.axisWidth }}
                        >
                            <IndicatorLegendRow inst={inst} tfMinutes={tf.minutes} values={legendValues[inst.id] ?? []} indicators={indicators}
                            scopeKey={legendScope} />
                        </div>
                    );
                })}
                <ChartDrawingOverlays api={drawings} />
            </div>
            </div>
            <ChartObjectList api={drawings} />
            </div>
        </div>
    );
}
