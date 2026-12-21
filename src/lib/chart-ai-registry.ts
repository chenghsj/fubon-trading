import type { SetChartLevels } from './chart-ai-levels';
// src/lib/chart-ai-registry.ts — K 線圖 AI 分析來源註冊表與共享結果快取

import { useSyncExternalStore } from 'react';
import type {
    ChartAiCandlePayload,
    ChartAiEffort,
    ChartAiFibProposal,
    ChartAiFocus,
    ChartAiProviderId,
    ChartAnalysisRecordSummary,
    ChartAnalysisRequest,
    ChartAnalysisResponse,
} from './chart-ai';

export const OPEN_ASSISTANT_PANEL_EVENT = 'fubon:open-assistant-panel';

export interface ChartAiCaptureOptions {
    provider: ChartAiProviderId;
    model: string;
    effort: ChartAiEffort;
    focus: ChartAiFocus;
    customPrompt: string;
    includeScreenshot: boolean;
}

export interface ChartAiCaptureResult {
    payload: ChartAnalysisRequest;
    screenshotUrl: string | null;
    /** Recent day sessions, still loading when the snapshot is taken; resolves to [] when unavailable. */
    daySessions?: Promise<ChartAiCandlePayload[]>;
}

export interface ChartAiCachedMeta {
    security_type: string;
    exchange: string;
    effort: ChartAiEffort;
    focus: ChartAiFocus;
    custom_prompt: string;
    quote_close: number | null;
    quote_change_rate: number | null;
    /** 分析的是圖上較早的區段；成績單不評這類分析，手動儲存時要一併記錄。 */
    historical_view?: boolean;
}

/** 快取結果來自哪張圖的哪個週期；圖切換週期或關閉後，多週期總覽仍靠它把結果歸回同一組。 */
export interface ChartAiCachedOrigin {
    symbol: string;
    interval: string;
    sessionMode: 'all' | 'day';
    levelGroup?: string;
}

export interface ChartAiCachedEntry {
    key: string;
    result: ChartAnalysisResponse;
    screenshot: string | null;
    meta?: ChartAiCachedMeta;
    origin?: ChartAiCachedOrigin;
}

export interface ChartAiSourceMeta {
    id: string;
    contextKey: string;
    symbol: string;
    name?: string;
    interval: string;
    sessionMode: 'all' | 'day';
    hasBars: boolean;
    hasAiLevels?: boolean;
    hasAiFib?: boolean;
    /** 共用同一組畫線的圖（同商品各週期）同一個值；缺省時以 symbol 分組。 */
    levelGroup?: string;
    /** 這組畫線裡有任何週期的 AI 價位。 */
    hasAnyAiLevels?: boolean;
}

export interface ChartAiSource extends ChartAiSourceMeta {
    captureSnapshot: (options: ChartAiCaptureOptions) => ChartAiCaptureResult | null;
    /** 清除這組畫線裡所有週期的 AI 價位（含已關閉圖表留下的）。 */
    clearAllAiLevels?: () => boolean;
    applyFib?: (fib: ChartAiFibProposal) => boolean;
    setAiLevels?: SetChartLevels;
    /** 把指定週期的 AI 價位畫到這組畫線上（該週期的圖不必開著）。 */
    setAiLevelsForInterval?: SetIntervalLevels;
    clearAiFib?: () => number;
}

export type SetIntervalLevels = (
    levels: Parameters<SetChartLevels>[0],
    interval: string,
    sessionMode: 'all' | 'day',
) => boolean;

export interface ChartAiTrigger {
    seq: number;
    sourceId: string;
}

export interface ChartAiRegistrySnapshot {
    sources: ChartAiSource[];
    activeSourceId: string | null;
    trigger: ChartAiTrigger | null;
    cachedByKey: ReadonlyMap<string, ChartAiCachedEntry>;
    records: ChartAnalysisRecordSummary[];
    recordsTotal: number;
    recordsLoaded: boolean;
}

interface SourceRecord {
    token: symbol;
    meta: ChartAiSourceMeta;
    captureSnapshot: (options: ChartAiCaptureOptions) => ChartAiCaptureResult | null;
    applyFib?: (fib: ChartAiFibProposal) => boolean;
    setAiLevels?: SetChartLevels;
    setAiLevelsForInterval?: SetIntervalLevels;
    clearAiFib?: () => number;
    clearAllAiLevels?: () => boolean;
    sourceObj: ChartAiSource;
}

const MAX_CACHED_RESULTS = 20;

const sourceMap = new Map<string, SourceRecord>();
const cachedMap = new Map<string, ChartAiCachedEntry>();
const listeners = new Set<() => void>();

let activeSourceId: string | null = null;
let trigger: ChartAiTrigger | null = null;
let triggerSeq = 0;
let agentMountCount = 0;
let records: ChartAnalysisRecordSummary[] = [];
let recordsTotal = 0;
let recordsLoaded = false;

function makeSnapshot(): ChartAiRegistrySnapshot {
    return {
        sources: Array.from(sourceMap.values(), (rec) => rec.sourceObj),
        activeSourceId,
        trigger,
        cachedByKey: new Map(cachedMap),
        records,
        recordsTotal,
        recordsLoaded,
    };
}

let snapshot: ChartAiRegistrySnapshot = makeSnapshot();

function notify() {
    snapshot = makeSnapshot();
    listeners.forEach((listener) => listener());
}

function sameMeta(a: ChartAiSourceMeta, b: ChartAiSourceMeta): boolean {
    return (
        a.id === b.id &&
        a.contextKey === b.contextKey &&
        a.symbol === b.symbol &&
        a.name === b.name &&
        a.interval === b.interval &&
        a.sessionMode === b.sessionMode &&
        a.hasBars === b.hasBars &&
        Boolean(a.hasAiLevels) === Boolean(b.hasAiLevels) &&
        Boolean(a.hasAiFib) === Boolean(b.hasAiFib) &&
        a.levelGroup === b.levelGroup &&
        Boolean(a.hasAnyAiLevels) === Boolean(b.hasAnyAiLevels)
    );
}

/** 要求 App 開啟或聚焦「AI Agent」面板。 */
export function openAssistantPanel(): void {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(OPEN_ASSISTANT_PANEL_EVENT));
}

/** 註冊／更新已掛載的 K 線圖來源；僅中繼資料變動時通知訂閱者以避免無謂重繪。 */
export function registerChartAiSource(source: ChartAiSource): () => void {
    const token = Symbol(source.id);
    const meta: ChartAiSourceMeta = {
        id: source.id,
        contextKey: source.contextKey,
        symbol: source.symbol,
        ...(source.name ? { name: source.name } : {}),
        interval: source.interval,
        sessionMode: source.sessionMode,
        hasBars: source.hasBars,
        ...(source.hasAiLevels !== undefined ? { hasAiLevels: source.hasAiLevels } : {}),
        ...(source.hasAiFib !== undefined ? { hasAiFib: source.hasAiFib } : {}),
        ...(source.levelGroup !== undefined ? { levelGroup: source.levelGroup } : {}),
        ...(source.hasAnyAiLevels !== undefined ? { hasAnyAiLevels: source.hasAnyAiLevels } : {}),
    };

    const existing = sourceMap.get(source.id);
    if (existing) {
        const capabilitiesChanged =
            Boolean(existing.sourceObj.setAiLevels) !== Boolean(source.setAiLevels) ||
            Boolean(existing.sourceObj.applyFib) !== Boolean(source.applyFib) ||
            Boolean(existing.sourceObj.clearAiFib) !== Boolean(source.clearAiFib) ||
            Boolean(existing.sourceObj.clearAllAiLevels) !== Boolean(source.clearAllAiLevels) ||
            Boolean(existing.sourceObj.setAiLevelsForInterval) !== Boolean(source.setAiLevelsForInterval);
        existing.token = token;
        existing.captureSnapshot = source.captureSnapshot;
        existing.setAiLevels = source.setAiLevels;
        existing.setAiLevelsForInterval = source.setAiLevelsForInterval;
        existing.applyFib = source.applyFib;
        existing.clearAiFib = source.clearAiFib;
        existing.clearAllAiLevels = source.clearAllAiLevels;
        if (sameMeta(existing.meta, meta) && !capabilitiesChanged) {
            return () => {
                const cur = sourceMap.get(source.id);
                if (!cur || cur.token !== token) return;
                sourceMap.delete(source.id);
                if (activeSourceId === source.id) {
                    activeSourceId = sourceMap.keys().next().value ?? null;
                }
                notify();
            };
        }
        existing.meta = meta;
        existing.sourceObj = {
            ...meta,
            captureSnapshot: (options) => existing.captureSnapshot(options),
            ...(source.setAiLevels ? { setAiLevels: (levels) => existing.setAiLevels?.(levels) ?? false } : {}),
            ...(source.setAiLevelsForInterval
                ? { setAiLevelsForInterval: (levels, iv, mode) => existing.setAiLevelsForInterval?.(levels, iv, mode) ?? false }
                : {}),
            ...(source.applyFib ? { applyFib: (fib) => existing.applyFib?.(fib) ?? false } : {}),
            ...(source.clearAiFib ? { clearAiFib: () => existing.clearAiFib?.() ?? 0 } : {}),
            ...(source.clearAllAiLevels ? { clearAllAiLevels: () => existing.clearAllAiLevels?.() ?? false } : {}),
        };
    } else {
        const record: SourceRecord = {
            token,
            meta,
            captureSnapshot: source.captureSnapshot,
            setAiLevels: source.setAiLevels,
            setAiLevelsForInterval: source.setAiLevelsForInterval,
            applyFib: source.applyFib,
            clearAiFib: source.clearAiFib,
            clearAllAiLevels: source.clearAllAiLevels,
            sourceObj: {
                ...meta,
                captureSnapshot: (options) => record.captureSnapshot(options),
                ...(source.setAiLevels ? { setAiLevels: (levels) => record.setAiLevels?.(levels) ?? false } : {}),
                ...(source.setAiLevelsForInterval
                    ? { setAiLevelsForInterval: (levels, iv, mode) => record.setAiLevelsForInterval?.(levels, iv, mode) ?? false }
                    : {}),
                ...(source.applyFib ? { applyFib: (fib) => record.applyFib?.(fib) ?? false } : {}),
                ...(source.clearAiFib ? { clearAiFib: () => record.clearAiFib?.() ?? 0 } : {}),
                ...(source.clearAllAiLevels ? { clearAllAiLevels: () => record.clearAllAiLevels?.() ?? false } : {}),
            },
        };
        sourceMap.set(source.id, record);
    }

    notify();

    return () => {
        const cur = sourceMap.get(source.id);
        if (!cur || cur.token !== token) return;
        sourceMap.delete(source.id);
        if (activeSourceId === source.id) {
            activeSourceId = sourceMap.keys().next().value ?? null;
        }
        notify();
    };
}

/** 指定目前 AI Agent 面板選用的 K 線來源 ID。 */
export function setActiveChartAiSource(sourceId: string | null): void {
    if (activeSourceId === sourceId) return;
    activeSourceId = sourceId;
    notify();
}

/** 由 K 線工具列觸發：切換對象並在 AI Agent 面板內立即執行分析。 */
export function triggerChartAiAnalysis(sourceId: string): void {
    activeSourceId = sourceId;
    triggerSeq += 1;
    trigger = { seq: triggerSeq, sourceId };
    notify();
}

/** 追蹤 AI Agent 面板目前是否開啟（計數器支援多處或 StrictMode 掛載）。 */
export function markChartAiAgentMounted(): () => void {
    agentMountCount += 1;
    let active = true;
    return () => {
        if (!active) return;
        active = false;
        agentMountCount = Math.max(0, agentMountCount - 1);
    };
}

export function isChartAiAgentOpen(): boolean {
    return agentMountCount > 0;
}

export function getCachedChartAiResult(key: string): ChartAiCachedEntry | null {
    return cachedMap.get(key) ?? null;
}

/** 以目前開著的同 key 圖為準（畫線組可能已變），沒有才沿用上一筆的來源。 */
function originOf(key: string): ChartAiCachedOrigin | undefined {
    for (const { meta } of sourceMap.values()) {
        if (meta.contextKey !== key) continue;
        return {
            symbol: meta.symbol,
            interval: meta.interval,
            sessionMode: meta.sessionMode,
            ...(meta.levelGroup !== undefined ? { levelGroup: meta.levelGroup } : {}),
        };
    }
    return cachedMap.get(key)?.origin;
}

export function setCachedChartAiResult(entry: ChartAiCachedEntry): void {
    const origin = entry.origin ?? originOf(entry.key);
    if (origin && !entry.origin) entry = { ...entry, origin };
    if (cachedMap.has(entry.key)) {
        cachedMap.delete(entry.key);
    }
    cachedMap.set(entry.key, entry);
    while (cachedMap.size > MAX_CACHED_RESULTS) {
        const oldestKey = cachedMap.keys().next().value;
        if (oldestKey === undefined) break;
        cachedMap.delete(oldestKey);
    }
    notify();
}

export function setChartAiRecords(items: ChartAnalysisRecordSummary[], total: number): void {
    records = [...items];
    recordsTotal = Math.max(0, total);
    recordsLoaded = true;
    notify();
}

export function upsertChartAiRecord(item: ChartAnalysisRecordSummary): void {
    const idx = records.findIndex((r) => r.id === item.id);
    if (idx >= 0) {
        records = records.map((r, i) => (i === idx ? item : r));
    } else {
        records = [item, ...records];
        recordsTotal = Math.max(records.length, recordsTotal + 1);
    }
    notify();
}

export function patchChartAiRecord(
    id: string,
    patch: Partial<Pick<ChartAnalysisRecordSummary, 'note' | 'pinned' | 'updated_at'>>,
): void {
    let changed = false;
    records = records.map((r) => {
        if (r.id !== id) return r;
        changed = true;
        return { ...r, ...patch };
    });
    if (changed) notify();
}

export function removeChartAiRecord(id: string): void {
    const existed = records.some((r) => r.id === id);
    if (existed) {
        records = records.filter((r) => r.id !== id);
        recordsTotal = Math.max(records.length, recordsTotal - 1);
    } else if (recordsTotal > 0) {
        recordsTotal = Math.max(0, recordsTotal - 1);
    }
    for (const [key, entry] of cachedMap.entries()) {
        if (entry.result.record_id === id) {
            cachedMap.set(key, {
                ...entry,
                result: { ...entry.result, record_id: null, saved_at: null },
            });
        }
    }
    notify();
}

function subscribeRegistry(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function getRegistrySnapshot(): ChartAiRegistrySnapshot {
    return snapshot;
}

export function useChartAiRegistry(): ChartAiRegistrySnapshot {
    return useSyncExternalStore(
        subscribeRegistry,
        getRegistrySnapshot,
        getRegistrySnapshot,
    );
}

/** 僅供單元測試重置模組狀態。 */
export function resetChartAiRegistryForTest(): void {
    sourceMap.clear();
    cachedMap.clear();
    activeSourceId = null;
    trigger = null;
    triggerSeq = 0;
    agentMountCount = 0;
    records = [];
    recordsTotal = 0;
    recordsLoaded = false;
    notify();
}
