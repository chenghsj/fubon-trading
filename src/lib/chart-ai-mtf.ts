// src/lib/chart-ai-mtf.ts — 多週期總覽：把同商品各週期的 AI 分析結果排成一張表，並用固定規則給一行結論（不呼叫 AI）

import type { ChartLevel } from './chart-ai-levels';
import type { ChartAiSummary } from './chart-ai';

export type MtfBias = ChartAiSummary['bias'];

export interface MtfRowInput {
    sourceId: string;
    interval: string;
    sessionMode: 'all' | 'day';
    summary: ChartAiSummary | null;
    generatedAt: string | null;
}

export interface MtfRow extends MtfRowInput {
    minutes: number;
    support: ChartLevel | null;
    resistance: ChartLevel | null;
    stale: boolean;
}

const UNIT_MINUTES: Record<string, number> = { m: 1, h: 60, D: 1440, W: 10080, M: 43200 };

/** 週期字串換算分鐘（3m、4h、1D、1W、1M；小寫 m 為分鐘、大寫 M 為月）。無法辨識回傳 NaN。 */
export function intervalMinutes(interval: string): number {
    const match = /^(\d+)([mhDWM])$/.exec(interval.trim());
    if (!match) return Number.NaN;
    return Number(match[1]) * UNIT_MINUTES[match[2]!]!;
}

/** 離現價最近的支撐（價位由高到低排序時的第一筆）與壓力（最後一筆）。 */
function nearestLevels(levels: readonly ChartLevel[] | undefined): Pick<MtfRow, 'support' | 'resistance'> {
    const sorted = [...(levels ?? [])].sort((a, b) => b.price - a.price);
    const support = sorted.find((l) => l.kind === 'support') ?? null;
    const resistance = [...sorted].reverse().find((l) => l.kind === 'resistance') ?? null;
    return { support, resistance };
}

/** 結果超過兩根 K 棒（至少 10 分鐘）沒更新，就可能已過時。 */
function isStale(generatedAt: string | null, minutes: number, now: number): boolean {
    if (!generatedAt) return false;
    const at = Date.parse(generatedAt);
    if (!Number.isFinite(at) || !Number.isFinite(minutes)) return false;
    return now - at > Math.max(10, minutes * 2) * 60_000;
}

/** 由大週期排到小週期；相同週期與盤別只留第一個來源。 */
export function buildMtfRows(inputs: readonly MtfRowInput[], now: number = Date.now()): MtfRow[] {
    const seen = new Set<string>();
    const rows: MtfRow[] = [];
    for (const input of inputs) {
        const id = `${input.interval}|${input.sessionMode}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const minutes = intervalMinutes(input.interval);
        rows.push({
            ...input,
            minutes,
            ...nearestLevels(input.summary?.levels),
            stale: isStale(input.generatedAt, minutes, now),
        });
    }
    return rows.sort((a, b) => (Number.isNaN(b.minutes) ? -1 : Number.isNaN(a.minutes) ? 1 : b.minutes - a.minutes));
}

export const biasText: Record<MtfBias, string> = { bullish: '偏多', bearish: '偏空', neutral: '中性' };

/**
 * 依「大週期定方向、小週期只找位置與進場」的規則給一行結論。
 * 可能過時的週期不列入（不論圖還開著或已切走）；未過時的分析不到兩個時回傳 null。
 */
export function mtfVerdict(rows: readonly MtfRow[]): string | null {
    const analyzed = rows.filter((r) => r.summary && !r.stale);
    if (analyzed.length < 2) return null;
    const [top, ...rest] = analyzed;
    const bigBias = top!.summary!.bias;
    if (bigBias === 'neutral') {
        return `${top!.interval} 無明確方向：小週期訊號只做短線，目標保守`;
    }
    const opposite: MtfBias = bigBias === 'bullish' ? 'bearish' : 'bullish';
    const against = rest.filter((r) => r.summary!.bias === opposite);
    if (against.length) {
        const move = bigBias === 'bullish' ? '回檔' : '反彈';
        return `${top!.interval} ${biasText[bigBias]}、${against.map((r) => r.interval).join('／')} ${biasText[opposite]}：小週期視為${move}，不逆勢操作`;
    }
    if (rest.every((r) => r.summary!.bias === bigBias)) {
        return `各週期同向${biasText[bigBias]}：可順勢操作，進場看最小週期收盤確認`;
    }
    const waiting = rest.filter((r) => r.summary!.bias === 'neutral').map((r) => r.interval).join('／');
    return `${top!.interval} ${biasText[bigBias]}、${waiting} 尚未同向：等小週期轉${biasText[bigBias].slice(1)}再進場`;
}

/** 把方向文字壓成一行純文字（去掉 markdown 粗體與換行）。 */
export function plainLine(text: string): string {
    return text.replace(/\*\*/g, '').split('\n').map((s) => s.trim()).find(Boolean) ?? '';
}
