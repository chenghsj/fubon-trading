// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChartAnalysisResponse, ChartAiSummary } from '../lib/chart-ai';
import {
    resetChartAiRegistryForTest,
    useChartAiRegistry,
    registerChartAiSource,
    type ChartAiCachedEntry,
    type ChartAiSource,
} from '../lib/chart-ai-registry';
import { ChartAiMtfOverview } from './chart-ai-mtf-overview';

const NOW = Date.parse('2026-12-17T03:00:00Z');

function source(interval: string, extra: Partial<ChartAiSource> = {}): ChartAiSource {
    return {
        id: `chart-${interval}`,
        contextKey: `ctx-${interval}`,
        symbol: 'TXF',
        interval,
        sessionMode: 'all',
        hasBars: true,
        captureSnapshot: () => null,
        setAiLevels: vi.fn(() => true),
        ...extra,
    };
}

function entry(interval: string, summary: ChartAiSummary): ChartAiCachedEntry {
    return {
        key: `ctx-${interval}`,
        screenshot: null,
        result: {
            summary,
            analysis: '',
            generated_at: new Date(NOW - 5 * 60_000).toISOString(),
        } as ChartAnalysisResponse,
    };
}

const support = { kind: 'support', price: 22950, upper: 23010, label: 'OB' } as const;

function ActiveProbe() {
    const { activeSourceId, trigger } = useChartAiRegistry();
    return <output data-testid="probe">{`${activeSourceId}|${trigger?.sourceId ?? ''}`}</output>;
}

describe('ChartAiMtfOverview', () => {
    beforeEach(() => resetChartAiRegistryForTest());
    afterEach(() => cleanup());

    it('只有一個週期時不顯示', () => {
        const only = source('3m');
        render(<ChartAiMtfOverview sources={[only, source('3m', { id: 'x', symbol: 'MXF' })]} activeSource={only} cachedByKey={new Map()} now={NOW} />);
        expect(screen.queryByTestId('chart-ai-mtf-overview')).toBeNull();
    });

    it('只把共用同一組畫線的圖放在一起；清除一次清掉整組（含已關閉圖表的）', async () => {
        const user = userEvent.setup();
        const clearAllAiLevels = vi.fn(() => true);
        const h4 = source('4h', { levelGroup: 'TXF' });
        const m3 = source('3m', { levelGroup: 'TXF', hasAnyAiLevels: true, clearAllAiLevels });
        const other = source('15m', { levelGroup: 'MXF' });
        render(<ChartAiMtfOverview sources={[h4, m3, other]} activeSource={m3} cachedByKey={new Map()} now={NOW} />);
        const overview = screen.getByTestId('chart-ai-mtf-overview');
        expect(within(overview).queryByText('15m')).toBeNull();
        // 這張圖自己的週期沒有價位，但整組還有（例如已關閉的 4h 圖留下的）
        await user.click(within(overview).getByRole('button', { name: '清除' }));
        expect(clearAllAiLevels).toHaveBeenCalledOnce();
        expect(h4.setAiLevels).not.toHaveBeenCalled();
    });

    it('由大到小列出各週期、給結論，並一鍵疊加各週期價位', async () => {
        const user = userEvent.setup();
        const h4 = source('4h');
        const m15 = source('15m');
        const m3 = source('3m');
        const cached = new Map([
            ['ctx-4h', entry('4h', { bias: 'bullish', direction: '**多頭**結構', short_plan: '', long_plan: '', levels: [support] })],
            ['ctx-15m', entry('15m', { bias: 'bearish', direction: '回檔中', short_plan: '', long_plan: '', levels: [] })],
        ]);
        render(<><ChartAiMtfOverview sources={[m3, h4, m15]} activeSource={m3} cachedByKey={cached} now={NOW} /><ActiveProbe /></>);
        [h4, m3].forEach((s) => registerChartAiSource(s));

        const rows = within(screen.getByTestId('chart-ai-mtf-overview')).getAllByRole('button', { name: /^›?\d/ });
        expect(rows.map((r) => r.textContent)).toEqual([
            expect.stringMatching(/^4h偏多撐 23,0105 分前多頭結構$/),
            expect.stringMatching(/^15m偏空5 分前回檔中$/),
            expect.stringMatching(/^›3m—尚未分析點擊分析$/),
        ]);
        // 區間只顯示靠近現價的上緣，完整區間放在提示裡
        expect(within(rows[0]!).getByText('撐 23,010').getAttribute('title')).toBe('撐 22,950–23,010');
        expect(screen.getByTestId('chart-ai-mtf-verdict').textContent).toBe('→ 4h 偏多、15m 偏空：小週期視為回檔，不逆勢操作');

        await user.click(screen.getByRole('button', { name: /疊加價位/ }));
        expect(h4.setAiLevels).toHaveBeenCalledWith([support]);
        expect(m15.setAiLevels).not.toHaveBeenCalled();
        expect(within(screen.getByTestId('chart-ai-mtf-overview')).getByRole('status').textContent).toBe('已疊加 1 個週期的價位');

        await user.click(rows[0]!);
        expect(screen.getByTestId('probe').textContent).toBe('chart-4h|');
        await user.click(rows[2]!);
        expect(screen.getByTestId('probe').textContent).toBe('chart-3m|chart-3m');
    });
});
