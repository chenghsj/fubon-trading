// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChartAnalysisResponse, ChartAiSummary } from '../lib/chart-ai';
import {
    getCachedChartAiResult,
    resetChartAiRegistryForTest,
    setCachedChartAiResult,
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

function entry(interval: string, summary: ChartAiSummary, minutesAgo = 5): ChartAiCachedEntry {
    return {
        key: `ctx-${interval}`,
        screenshot: null,
        result: {
            summary,
            analysis: '',
            generated_at: new Date(NOW - minutesAgo * 60_000).toISOString(),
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

    it('同一張圖切過的週期也列進總覽：可展開結果、疊加到目前的圖', async () => {
        const user = userEvent.setup();
        const setAiLevelsForInterval = vi.fn(() => true);
        // 同一張圖先在 15m 分析，結果寫入快取時記下來源週期
        const chart15 = source('15m', { id: 'chart-1', levelGroup: 'TMF' });
        const unregister = registerChartAiSource(chart15);
        setCachedChartAiResult(entry('15m', { bias: 'bullish', direction: '**多頭**延續', short_plan: '不做空', long_plan: '回測 23,000 接多', levels: [support] }));
        unregister();
        expect(getCachedChartAiResult('ctx-15m')?.origin).toEqual({ symbol: 'TXF', interval: '15m', sessionMode: 'all', levelGroup: 'TMF' });

        // 再切到 3m 分析；另一組商品的快取不能混進來
        const chart3 = source('3m', { id: 'chart-1', levelGroup: 'TMF', setAiLevelsForInterval });
        registerChartAiSource(chart3);
        setCachedChartAiResult(entry('3m', { bias: 'bullish', direction: '突破前高', short_plan: '', long_plan: '', levels: [] }));
        setCachedChartAiResult({ ...entry('1h', { bias: 'bearish', direction: '空', short_plan: '', long_plan: '', levels: [] }), origin: { symbol: 'MXF', interval: '1h', sessionMode: 'all', levelGroup: 'MXF' } });
        // 連續月共用同一組畫線，但不同月份合約的結果不混進來
        setCachedChartAiResult({ ...entry('1D', { bias: 'bearish', direction: '空', short_plan: '', long_plan: '', levels: [] }), key: 'ctx-1D', origin: { symbol: 'TXG', interval: '1D', sessionMode: 'all', levelGroup: 'TMF' } });
        // 圖已切走且過時的週期留在表上，但不參與結論
        setCachedChartAiResult({ ...entry('5m', { bias: 'bearish', direction: '舊的', short_plan: '', long_plan: '', levels: [] }), key: 'ctx-5m', result: { generated_at: new Date(NOW - 3 * 3600_000).toISOString(), summary: { bias: 'bearish', direction: '舊的', short_plan: '', long_plan: '' } } as ChartAnalysisResponse, origin: { symbol: 'TXF', interval: '5m', sessionMode: 'all', levelGroup: 'TMF' } });

        const cached = new Map([...['ctx-15m', 'ctx-3m', 'ctx-1h', 'ctx-1D', 'ctx-5m']].map((k) => [k, getCachedChartAiResult(k)!]));
        render(<><ChartAiMtfOverview sources={[chart3]} activeSource={chart3} cachedByKey={cached} now={NOW} /><ActiveProbe /></>);
        const overview = screen.getByTestId('chart-ai-mtf-overview');
        const rows = within(overview).getAllByRole('button', { name: /^›?\d/ });
        expect(rows.map((r) => r.textContent?.slice(0, 4))).toEqual(['15m偏', '5m偏空', '›3m偏']);
        expect(rows[1]!.textContent).toContain('可能過時');
        expect(screen.getByTestId('chart-ai-mtf-verdict').textContent).toBe('→ 各週期同向偏多：可順勢操作，進場看最小週期收盤確認');
        expect(screen.getByTestId('chart-ai-mtf-stale-note').textContent).toBe('未列入可能過時的 5m');

        await user.click(rows[0]!);
        expect(screen.getByTestId('chart-ai-mtf-detail').textContent).toContain('回測 23,000 接多');
        expect(screen.getByTestId('probe').textContent).toBe('null|');

        await user.click(within(overview).getByRole('button', { name: /疊加價位/ }));
        expect(setAiLevelsForInterval).toHaveBeenCalledWith([support], '15m', 'all');
    });

    it('圖還開著、結果已過時的週期也不參與結論，並說明沒列入誰', () => {
        const h4 = source('4h');
        const m15 = source('15m');
        const m3 = source('3m');
        const bearish4h = entry('4h', { bias: 'bearish', direction: '空頭', short_plan: '', long_plan: '', levels: [] }, 9 * 60);
        const bullish = (interval: string) => entry(interval, { bias: 'bullish', direction: '多頭', short_plan: '', long_plan: '', levels: [] });
        const { rerender } = render(<ChartAiMtfOverview
            sources={[h4, m15, m3]} activeSource={m3} now={NOW}
            cachedByKey={new Map([['ctx-4h', bearish4h], ['ctx-15m', bullish('15m')], ['ctx-3m', bullish('3m')]])}
        />);
        const rows = within(screen.getByTestId('chart-ai-mtf-overview')).getAllByRole('button', { name: /^›?\d/ });
        expect(rows[0]!.textContent).toContain('9 小時前・可能過時');
        // 9 小時前的 4h 偏空不能再把 15m／3m 說成反彈
        expect(screen.getByTestId('chart-ai-mtf-verdict').textContent).toBe('→ 各週期同向偏多：可順勢操作，進場看最小週期收盤確認');
        expect(screen.getByTestId('chart-ai-mtf-stale-note').textContent).toBe('未列入可能過時的 4h');

        // 剩下一個未過時的週期就不下結論，改說明原因
        rerender(<ChartAiMtfOverview
            sources={[h4, m15, m3]} activeSource={m3} now={NOW}
            cachedByKey={new Map([['ctx-4h', bearish4h], ['ctx-15m', bullish('15m')]])}
        />);
        expect(screen.queryByTestId('chart-ai-mtf-verdict')).toBeNull();
        expect(screen.getByTestId('chart-ai-mtf-stale-note').textContent).toBe('4h 的結果可能過時，重新分析後才有結論');

        // 只分析過一個週期時，本來就沒有結論，不必說明
        rerender(<ChartAiMtfOverview
            sources={[h4, m15, m3]} activeSource={m3} now={NOW}
            cachedByKey={new Map([['ctx-4h', bearish4h]])}
        />);
        expect(screen.queryByTestId('chart-ai-mtf-stale-note')).toBeNull();
    });

    it('全盤與日盤並列時，說明也標出是哪個盤別', () => {
        const allDay = source('15m');
        const dayOnly = source('15m', { id: 'chart-15m-day', contextKey: 'ctx-15m-day', sessionMode: 'day' });
        const m3 = source('3m');
        const bullish = (key: string, minutesAgo = 5) => ({
            ...entry('15m', { bias: 'bullish', direction: '多頭', short_plan: '', long_plan: '', levels: [] }, minutesAgo), key,
        });
        render(<ChartAiMtfOverview
            sources={[allDay, dayOnly, m3]} activeSource={m3} now={NOW}
            cachedByKey={new Map([['ctx-15m', bullish('ctx-15m')], ['ctx-15m-day', bullish('ctx-15m-day', 120)], ['ctx-3m', bullish('ctx-3m')]])}
        />);
        expect(screen.getByTestId('chart-ai-mtf-stale-note').textContent).toBe('未列入可能過時的 15m 日');
    });
});
