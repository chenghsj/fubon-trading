// 把這張 K 線圖登記成 AI 圖表分析的來源：擷取分析用的快照（K 棒、指標、
// 畫圖、截圖），以及把 AI 提出的價位與費波那契畫回圖上。
import { useCallback, useEffect, useId, useRef, type RefObject } from 'react';
import type { IChartApi } from 'lightweight-charts';
import type { ChartAiCaptureOptions } from '../components/chart-ai-dialog';
import type { ChartAiFibProposal } from '../lib/chart-ai';
import { aiTfTag, type SetChartLevels } from '../lib/chart-ai-levels';
import { registerChartAiSource, type ChartAiCaptureResult } from '../lib/chart-ai-registry';
import { loadDaySessions } from '../lib/chart-ai-day-sessions';
import { buildChartAnalysisPayload, captureChartScreenshot } from '../lib/chart-ai-snapshot';
import { AI_FIB_NAME_PREFIX } from '../lib/chart-drawing-fib';
import type { MinuteHistory } from '../lib/chart-minute-history';
import type { IndicatorInstance } from '../lib/indicator-defs';
import type { QuoteState } from '../lib/stream';
import { THEME_PALETTES } from '../lib/theme-palette';
import { activeCustom, baseMode, type useThemeSettings } from '../lib/theme-store';
import type { ContractBase } from '../lib/types/contract';
import type { Candle } from '../lib/types/market';
import type { ChartInterval } from '../lib/workspace';
import type { ChartDrawingsApi } from './use-chart-drawings';

export function useChartAiSource({
    panelId, contract, interval, tfMinutes, dayOnly, sessionType, themeSettings,
    chartRef, barsRef, historyRef, instances, drawings, quote,
}: {
    panelId: string | undefined;
    contract: ContractBase;
    interval: ChartInterval;
    tfMinutes: number;
    dayOnly: boolean;
    sessionType: ContractBase['security_type'] | undefined;
    themeSettings: ReturnType<typeof useThemeSettings>;
    chartRef: RefObject<IChartApi | null>;
    barsRef: RefObject<Candle[]>;
    historyRef: RefObject<{ key: string; cache: Map<number, MinuteHistory> }>;
    instances: IndicatorInstance[];
    drawings: ChartDrawingsApi;
    quote: QuoteState | undefined;
}) {
    const fallbackChartId = useId();
    const chartSourceId = panelId ?? fallbackChartId;
    const chartContextKey = `${contract.code}|${interval}|${dayOnly ? 'day' : 'all'}`;
    const hasChartBars = barsRef.current.length > 0;
    const captureAiSnapshotRef = useRef<(options: ChartAiCaptureOptions) => ChartAiCaptureResult | null>(() => null);
    captureAiSnapshotRef.current = (options: ChartAiCaptureOptions) => {
        const bars = barsRef.current;
        if (bars.length === 0) return null;
        const bgColor = activeCustom(themeSettings)?.panel
            ?? THEME_PALETTES[baseMode(themeSettings)].panel;
        const screenshotUrl = options.includeScreenshot
            ? captureChartScreenshot(chartRef.current, bgColor)
            : null;
        const payload = buildChartAnalysisPayload({
            contract: contract as ContractBase & { name?: string },
            interval,
            sessionMode: dayOnly ? 'day' : 'all',
            bars,
            chart: chartRef.current,
            instances,
            tfMinutes,
            drawings: drawings.drawings,
            historyCache: historyRef.current.cache,
            sessionType,
            quote,
            provider: options.provider,
            model: options.model,
            effort: options.effort,
            focus: options.focus,
            customPrompt: options.customPrompt,
            screenshotDataUrl: screenshotUrl,
        });
        // 日盤位置只給標準日盤的期貨與股票分 K（回測涵蓋的範圍）；捲回過去時不送。
        const kind = sessionType === 'FUT' || sessionType === 'STK' ? sessionType : null;
        const daySessions = kind && tfMinutes < 1440 && !payload.historical_view
            ? loadDaySessions({ contract, kind, sessionAligned: kind === 'FUT', bars, barMinutes: tfMinutes })
            : undefined;
        return { payload, screenshotUrl, ...(daySessions ? { daySessions } : {}) };
    };

    const applyAiFibRef = useRef<(fib: ChartAiFibProposal) => boolean>(() => false);
    applyAiFibRef.current = (fib: ChartAiFibProposal) => {
        const name = `${AI_FIB_NAME_PREFIX}（${interval} ${fib.trend === 'up' ? '上升' : '下跌'}）`;
        return drawings.applyAiFib(
            [
                { time: fib.start.time, price: fib.start.price },
                { time: fib.end.time, price: fib.end.price },
            ],
            { name },
        ) !== null;
    };
    const clearAiFibRef = useRef<() => number>(() => 0);
    clearAiFibRef.current = () => drawings.clearAiFib();
    const unregisterChartAiRef = useRef<(() => void) | null>(null);
    const drawingsSetAiLevels = drawings.setAiLevels;
    // AI 價位以週期（含盤別）標記：同商品不同週期的價位可疊在一起，重新套用只換掉自己週期的。
    const aiTf = aiTfTag(interval, dayOnly);
    const setAiLevelsForInterval = useCallback<SetChartLevels>(
        (levels) => drawingsSetAiLevels(levels, aiTf),
        [drawingsSetAiLevels, aiTf],
    );
    const setAiLevelsForOtherInterval = useCallback(
        (levels: Parameters<typeof drawingsSetAiLevels>[0], iv: string, mode: 'all' | 'day') =>
            drawingsSetAiLevels(levels, aiTfTag(iv, mode === 'day')),
        [drawingsSetAiLevels],
    );
    const clearAllAiLevels = useCallback(() => drawingsSetAiLevels(null), [drawingsSetAiLevels]);
    const hasAiLevelsForInterval = drawings.drawings.some((d) => d.aiLevel && (!d.aiTf || d.aiTf === aiTf));
    const contractCode = contract.code;
    const contractName = (contract as { name?: string }).name;

    useEffect(() => {
        unregisterChartAiRef.current = registerChartAiSource({
            id: chartSourceId,
            contextKey: chartContextKey,
            symbol: contractCode,
            name: contractName,
            interval,
            sessionMode: dayOnly ? 'day' : 'all',
            hasBars: hasChartBars,
            hasAiLevels: hasAiLevelsForInterval,
            setAiLevels: setAiLevelsForInterval,
            setAiLevelsForInterval: setAiLevelsForOtherInterval,
            levelGroup: drawings.symbolKey,
            hasAnyAiLevels: drawings.hasAiLevels,
            clearAllAiLevels,
            hasAiFib: drawings.hasAiFib,
            captureSnapshot: (options) => captureAiSnapshotRef.current(options),
            applyFib: (fib) => applyAiFibRef.current(fib),
            clearAiFib: () => clearAiFibRef.current(),
        });
    }, [
        chartSourceId,
        chartContextKey,
        contractCode,
        contractName,
        interval,
        dayOnly,
        hasChartBars,
        hasAiLevelsForInterval,
        setAiLevelsForInterval,
        setAiLevelsForOtherInterval,
        drawings.symbolKey,
        drawings.hasAiLevels,
        clearAllAiLevels,
        drawings.hasAiFib,
    ]);

    useEffect(() => () => {
        unregisterChartAiRef.current?.();
        unregisterChartAiRef.current = null;
    }, [chartSourceId]);
}
