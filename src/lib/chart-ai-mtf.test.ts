import { describe, expect, it } from 'vitest';
import type { ChartAiSummary } from './chart-ai';
import { aiTfLabel, aiTfTag } from './chart-ai-levels';
import { buildMtfRows, intervalMinutes, mtfVerdict, plainLine, type MtfRowInput } from './chart-ai-mtf';

const NOW = Date.parse('2026-12-17T03:00:00Z');

function summary(bias: ChartAiSummary['bias'], extra: Partial<ChartAiSummary> = {}): ChartAiSummary {
    return { bias, direction: '方向', short_plan: '', long_plan: '', ...extra };
}

function input(interval: string, bias: ChartAiSummary['bias'] | null, extra: Partial<MtfRowInput> = {}): MtfRowInput {
    return {
        sourceId: `chart-${interval}`,
        interval,
        sessionMode: 'all',
        summary: bias ? summary(bias) : null,
        generatedAt: new Date(NOW - 60_000).toISOString(),
        ...extra,
    };
}

describe('intervalMinutes', () => {
    it('分辨分鐘與月', () => {
        expect(intervalMinutes('3m')).toBe(3);
        expect(intervalMinutes('4h')).toBe(240);
        expect(intervalMinutes('1D')).toBe(1440);
        expect(intervalMinutes('1M')).toBe(43200);
        expect(intervalMinutes('tick')).toBeNaN();
    });
});

describe('buildMtfRows', () => {
    it('由大週期排到小週期，相同週期與盤別只留一列', () => {
        const rows = buildMtfRows([input('3m', null), input('4h', 'bullish'), input('15m', 'bearish'), input('3m', 'bullish', { sourceId: 'dup' })], NOW);
        expect(rows.map((r) => r.interval)).toEqual(['4h', '15m', '3m']);
        expect(rows.at(-1)!.sourceId).toBe('chart-3m');
    });

    it('挑離現價最近的支撐（最高）與壓力（最低）', () => {
        const [row] = buildMtfRows([input('15m', 'bullish', {
            summary: summary('bullish', {
                levels: [
                    { kind: 'resistance', price: 23400, upper: 23450, label: '前高' },
                    { kind: 'resistance', price: 23100, upper: 23150, label: '近壓' },
                    { kind: 'support', price: 22950, upper: 23010, label: 'OB' },
                    { kind: 'support', price: 22800, upper: 22850, label: '遠撐' },
                ],
            }),
        })], NOW);
        expect(row!.support!.label).toBe('OB');
        expect(row!.resistance!.label).toBe('近壓');
    });

    it('超過兩根 K 棒（至少 10 分鐘）沒更新就標為可能過時', () => {
        const old = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
        const [fresh, stale] = buildMtfRows([
            input('4h', 'bullish', { generatedAt: old(300) }),
            input('3m', 'bullish', { generatedAt: old(11) }),
        ], NOW);
        expect(fresh!.stale).toBe(false);
        expect(stale!.stale).toBe(true);
    });
});

describe('mtfVerdict', () => {
    const verdict = (...items: MtfRowInput[]) => mtfVerdict(buildMtfRows(items, NOW));

    it('分析過的週期不到兩個不下結論', () => {
        expect(verdict(input('4h', 'bullish'), input('3m', null))).toBeNull();
    });
    it('各週期同向', () => {
        expect(verdict(input('4h', 'bearish'), input('15m', 'bearish'))).toContain('同向偏空');
    });
    it('小週期逆著大週期只視為回檔／反彈', () => {
        expect(verdict(input('4h', 'bullish'), input('15m', 'bearish'), input('3m', 'neutral'))).toBe('4h 偏多、15m 偏空：小週期視為回檔，不逆勢操作');
        expect(verdict(input('4h', 'bearish'), input('3m', 'bullish'))).toContain('視為反彈');
    });
    it('小週期中性就等待轉向', () => {
        expect(verdict(input('4h', 'bullish'), input('3m', 'neutral'))).toBe('4h 偏多、3m 尚未同向：等小週期轉多再進場');
    });
    it('大週期中性', () => {
        expect(verdict(input('4h', 'neutral'), input('3m', 'bullish'))).toContain('無明確方向');
    });
    it('可能過時的週期不列入：大方向改由未過時的最大週期決定', () => {
        const old = new Date(NOW - 9 * 3600_000).toISOString();
        expect(verdict(input('4h', 'bearish', { generatedAt: old }), input('15m', 'bullish'), input('3m', 'bullish')))
            .toBe('各週期同向偏多：可順勢操作，進場看最小週期收盤確認');
        expect(verdict(input('4h', 'bearish', { generatedAt: old }), input('3m', 'bullish'))).toBeNull();
    });
});

describe('plainLine', () => {
    it('去掉粗體，只取第一行', () => {
        expect(plainLine('\n**偏多**，回測 **22,950**\n第二行')).toBe('偏多，回測 22,950');
    });
});

describe('aiTfTag', () => {
    it('日盤與全盤的同週期分開標記，名稱可讀', () => {
        expect(aiTfTag('5m', false)).toBe('5m');
        expect(aiTfTag('5m', true)).toBe('5md');
        expect(aiTfLabel('5md')).toBe('5m 日盤');
        expect(aiTfLabel('1D')).toBe('1D');
        expect(aiTfLabel(aiTfTag('1D', true))).toBe('1D 日盤');
    });
});
