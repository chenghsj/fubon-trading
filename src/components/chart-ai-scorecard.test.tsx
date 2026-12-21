// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
    ChartAiOutcomeSide,
    ChartAiScorecardItem,
    ChartAiScorecardResponse,
    ChartAiScorecardStats,
} from '../lib/chart-ai';
import { formatR } from '../lib/chart-ai';
import { ChartAiHistory } from './chart-ai-history';
import { ChartAiScorecard, SCORECARD_FRESH_MS, SCORECARD_LIMIT } from './chart-ai-scorecard';

const mocks = vi.hoisted(() => ({
    fetchScorecard: vi.fn(),
    fetchRecords: vi.fn(),
    fetchRecord: vi.fn(),
}));

vi.mock('../lib/chart-ai', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../lib/chart-ai')>();
    return {
        ...actual,
        fetchChartAnalysisScorecard: (...args: unknown[]) => mocks.fetchScorecard(...args),
        fetchChartAnalysisRecords: (...args: unknown[]) => mocks.fetchRecords(...args),
        fetchChartAnalysisRecord: (...args: unknown[]) => mocks.fetchRecord(...args),
    };
});

function stats(n: number, target: number, stop: number, open: number, avg: number | null): ChartAiScorecardStats {
    return { n, target, stop, open, avg_r: avg, sum_r: avg === null ? 0 : avg * n };
}

function side(result: ChartAiOutcomeSide['result'], r: number | null, reason: string | null = null): ChartAiOutcomeSide {
    return { result, r, reason, target: null, stop: null, exit: null, exit_time: null };
}

function item(id: string, overrides: Partial<ChartAiScorecardItem> = {}): ChartAiScorecardItem {
    return {
        id,
        created_at: '2026-12-21T09:01:00+08:00',
        generated_at: '2026-12-21T09:00:30+08:00',
        symbol: 'TMFA7',
        name: '',
        interval: '3m',
        session_mode: 'all',
        focus: 'entry_exit',
        provider: 'claude',
        provider_label: 'Claude CLI',
        model: '',
        bias: 'bullish',
        status: 'final',
        reason: null,
        entry: 39855,
        entry_time: '2026-12-21T09:01:00+08:00',
        long: side('target', 1.25),
        short: side('stop', -1.1),
        ...overrides,
    };
}

function response(overrides: Partial<ChartAiScorecardResponse> = {}): ChartAiScorecardResponse {
    return {
        method_version: 1,
        horizon_bars: 20,
        errors: [],
        items: [
            item('a1'),
            item('b2', {
                bias: 'neutral',
                status: 'pending',
                long: side('pending', 0.4),
                short: side('skip', null, '缺目標價'),
            }),
            item('c3', { status: 'ungraded', reason: '日 K 以上不評分', entry: null, long: side('skip', null), short: side('skip', null) }),
        ],
        summary: {
            records: 3,
            final: 1,
            pending: 1,
            ungraded: 1,
            favored: stats(1, 1, 0, 0, 1.25),
            opposite: stats(1, 0, 1, 0, -1.1),
            long: stats(1, 1, 0, 0, 1.25),
            short: stats(1, 0, 1, 0, -1.1),
            by_focus: [{ key: 'entry_exit', ...stats(1, 1, 0, 0, 1.25) }],
            by_provider: [{ key: 'Claude CLI', ...stats(1, 1, 0, 0, 1.25) }],
            by_interval: [{ key: '3m', ...stats(1, 1, 0, 0, 1.25) }],
        },
        ...overrides,
    };
}

beforeEach(() => {
    mocks.fetchScorecard.mockReset();
    mocks.fetchRecords.mockReset();
    mocks.fetchRecord.mockReset();
    mocks.fetchRecords.mockResolvedValue({ total: 0, items: [] });
});

afterEach(() => cleanup());

describe('formatR', () => {
    it('signs R multiples and leaves missing values blank', () => {
        expect(formatR(1.256)).toBe('+1.26R');
        expect(formatR(-1)).toBe('−1.00R');
        expect(formatR(0)).toBe('0.00R');
        expect(formatR(null)).toBe('—');
        expect(formatR(Number.NaN)).toBe('—');
    });
});

describe('ChartAiScorecard', () => {
    it('shows the method, the totals and each record, and opens a record on click', async () => {
        mocks.fetchScorecard.mockResolvedValue(response());
        const onOpen = vi.fn();
        const user = userEvent.setup();
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={onOpen} />);

        const method = await screen.findByTestId('chart-ai-scorecard-method');
        expect(method.textContent).toContain('收盤越過才出場');
        expect(method.textContent).toContain('第 20 根的收盤');
        expect(mocks.fetchScorecard).toHaveBeenCalledWith({ symbol: 'TMFA7', limit: SCORECARD_LIMIT }, expect.any(AbortSignal));

        const direction = screen.getByRole('table', { name: '方向' });
        const favored = within(direction).getByRole('row', { name: /照判讀方向/ });
        // 平均 R sits next to the count so a narrow panel still shows it.
        expect(within(favored).getAllByRole('cell').map((cell) => cell.textContent)).toEqual(['1', '+1.25R', '1', '0', '0']);
        expect(within(direction).getByRole('row', { name: /反方向/ }).textContent).toContain('−1.10R');
        expect(screen.getByRole('heading', { name: '照判讀方向，分組看' })).toBeTruthy();
        expect(screen.getByRole('table', { name: '視角' }).textContent).toContain('進出場');
        expect(screen.getByRole('table', { name: '引擎' }).textContent).toContain('Claude CLI');
        expect(screen.getByRole('table', { name: '週期' }).textContent).toContain('3m');
        expect(screen.getByTestId('chart-ai-scorecard-sample-hint').textContent).toContain('只有 1 筆');

        const rows = screen.getAllByTestId('chart-ai-scorecard-item');
        expect(rows).toHaveLength(3);
        const [first, second, third] = rows as [HTMLElement, HTMLElement, HTMLElement];
        expect(first.textContent).toContain('進場39,855');
        expect(first.textContent).toContain('做多目標先到 +1.25R');
        expect(first.textContent).toContain('做空停損先到 −1.10R');
        expect(second.textContent).toContain('做多進行中 +0.40R');
        expect(second.textContent).toContain('做空不評（缺目標價）');
        expect(third.textContent).toContain('不評分：日 K 以上不評分');

        await user.click(within(first).getByRole('button'));
        expect(onOpen).toHaveBeenCalledWith('a1');
    });

    it('does not read while inactive and grades again when asked', async () => {
        mocks.fetchScorecard.mockResolvedValue(response());
        const { rerender } = render(<ChartAiScorecard active={false} reloadTick={0} onOpenRecord={vi.fn()} />);
        expect(mocks.fetchScorecard).not.toHaveBeenCalled();
        rerender(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} />);
        await screen.findByTestId('chart-ai-scorecard-method');
        rerender(<ChartAiScorecard active reloadTick={1} onOpenRecord={vi.fn()} />);
        await waitFor(() => expect(mocks.fetchScorecard).toHaveBeenCalledTimes(2));
        expect(mocks.fetchScorecard.mock.calls[0]![0]).toEqual({ symbol: undefined, limit: SCORECARD_LIMIT });
    });

    it('shows read errors with a retry and lists market-data problems', async () => {
        mocks.fetchScorecard.mockRejectedValueOnce(new Error('富邦尚未連線'));
        mocks.fetchScorecard.mockResolvedValueOnce(response({ errors: ['TMFA7：行情讀取失敗'] }));
        const user = userEvent.setup();
        render(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} />);
        expect((await screen.findByRole('alert')).textContent).toContain('富邦尚未連線');
        await user.click(screen.getByRole('button', { name: '重試' }));
        expect(await screen.findByText('TMFA7：行情讀取失敗')).toBeTruthy();
    });

    it('hides totals of another scope while the new scope loads', async () => {
        mocks.fetchScorecard.mockResolvedValueOnce(response());
        mocks.fetchScorecard.mockReturnValueOnce(new Promise(() => {}));
        const { rerender } = render(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} />);
        await screen.findByTestId('chart-ai-scorecard-method');
        rerender(<ChartAiScorecard active symbol="2330" reloadTick={0} onOpenRecord={vi.fn()} />);
        await waitFor(() => expect(screen.queryByTestId('chart-ai-scorecard-method')).toBeNull());
        expect(screen.getByRole('status').textContent).toContain('正在比對分析之後的行情');
    });

    it('shows a scorecard kept within the last minute without grading again', () => {
        const cache = { reloadTick: 0, loadedAt: Date.now(), response: response() };
        render(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} cache={cache} />);
        expect(screen.getAllByTestId('chart-ai-scorecard-item')).toHaveLength(3);
        expect(mocks.fetchScorecard).not.toHaveBeenCalled();
    });

    it('keeps an older scorecard on screen while grading again, and ignores one for another scope', async () => {
        mocks.fetchScorecard.mockReturnValue(new Promise(() => {}));
        const old = { reloadTick: 0, loadedAt: Date.now() - SCORECARD_FRESH_MS - 1, response: response() };
        const { unmount } = render(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} cache={old} />);
        expect(screen.getByTestId('chart-ai-scorecard-method')).toBeTruthy();
        await waitFor(() => expect(mocks.fetchScorecard).toHaveBeenCalledTimes(1));
        expect(screen.getByRole('status').textContent).toContain('正在比對分析之後的行情');
        unmount();

        const other = { symbol: '2330', reloadTick: 0, loadedAt: Date.now(), response: response() };
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} cache={other} />);
        expect(screen.queryByTestId('chart-ai-scorecard-method')).toBeNull();
        await waitFor(() => expect(mocks.fetchScorecard).toHaveBeenCalledTimes(2));
    });

    it('stops showing a read for another scope when the fresh scorecard comes back', async () => {
        mocks.fetchScorecard.mockReturnValue(new Promise(() => {}));
        const cache = { reloadTick: 0, loadedAt: Date.now(), response: response() };
        const { rerender } = render(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} cache={cache} />);
        rerender(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} cache={cache} />);
        expect(await screen.findByRole('status')).toBeTruthy();
        rerender(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} cache={cache} />);
        expect(screen.queryByRole('status')).toBeNull();
        expect(screen.getAllByTestId('chart-ai-scorecard-item')).toHaveLength(3);
        expect(mocks.fetchScorecard).toHaveBeenCalledTimes(1);
    });

    it('drops an error from another scope when the fresh scorecard comes back', async () => {
        mocks.fetchScorecard.mockRejectedValue(new Error('TMFA7 讀取失敗'));
        const cache = { reloadTick: 0, loadedAt: Date.now(), response: response() };
        const { rerender } = render(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} cache={cache} />);
        rerender(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} cache={cache} />);
        expect((await screen.findByRole('alert')).textContent).toContain('TMFA7 讀取失敗');
        rerender(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} cache={cache} />);
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.getByTestId('chart-ai-scorecard-method')).toBeTruthy();
    });

    it('says so when there is nothing to grade', async () => {
        const empty = response({ items: [] });
        mocks.fetchScorecard.mockResolvedValue(empty);
        render(<ChartAiScorecard active reloadTick={0} onOpenRecord={vi.fn()} />);
        expect(await screen.findByText('還沒有分析紀錄可以評分。')).toBeTruthy();
    });
});

describe('ChartAiHistory scorecard view', () => {
    it('switches between the record list and the scorecard for the same scope', async () => {
        mocks.fetchScorecard.mockResolvedValue(response());
        const onSelect = vi.fn();
        const user = userEvent.setup();
        render(
            <ChartAiHistory
                active
                currentSymbol="TMFA7"
                selectedRecordId={null}
                onSelectRecordId={onSelect}
            />,
        );
        await waitFor(() => expect(mocks.fetchRecords).toHaveBeenCalledTimes(1));
        await user.click(screen.getByRole('button', { name: /僅看 TMFA7/ }));
        await waitFor(() => expect(mocks.fetchRecords).toHaveBeenCalledTimes(2));

        await user.click(screen.getByRole('button', { name: '成績單' }));
        expect(screen.getByRole('button', { name: '成績單' }).getAttribute('aria-pressed')).toBe('true');
        await screen.findByTestId('chart-ai-scorecard-method');
        expect(mocks.fetchScorecard).toHaveBeenCalledWith({ symbol: 'TMFA7', limit: SCORECARD_LIMIT }, expect.any(AbortSignal));
        // Search and the star filter do not apply to the scorecard.
        expect(screen.queryByRole('textbox', { name: '搜尋分析記錄' })).toBeNull();

        await user.click(screen.getByRole('button', { name: '重新評分' }));
        await waitFor(() => expect(mocks.fetchScorecard).toHaveBeenCalledTimes(2));
        expect(mocks.fetchRecords).toHaveBeenCalledTimes(2);

        await user.click(within(screen.getAllByTestId('chart-ai-scorecard-item')[0]!).getByRole('button'));
        expect(onSelect).toHaveBeenCalledWith('a1');

        await user.click(screen.getByRole('button', { name: '成績單' }));
        expect(screen.getByRole('textbox', { name: '搜尋分析記錄' })).toBeTruthy();
        await waitFor(() => expect(mocks.fetchRecords).toHaveBeenCalledTimes(3));
    });

    it('comes back from a record to the same scorecard without grading again', async () => {
        mocks.fetchScorecard.mockResolvedValue(response());
        mocks.fetchRecord.mockReturnValue(new Promise(() => {}));
        function Harness() {
            const [selected, setSelected] = useState<string | null>(null);
            return (
                <ChartAiHistory active currentSymbol="TMFA7" selectedRecordId={selected} onSelectRecordId={setSelected} />
            );
        }
        const user = userEvent.setup();
        render(<Harness />);
        await user.click(screen.getByRole('button', { name: '成績單' }));
        await screen.findByTestId('chart-ai-scorecard-method');
        await user.click(within(screen.getAllByTestId('chart-ai-scorecard-item')[0]!).getByRole('button'));
        await waitFor(() => expect(mocks.fetchRecord).toHaveBeenCalledWith('a1', expect.any(AbortSignal)));

        await user.click(screen.getByRole('button', { name: '返回成績單' }));
        expect(screen.getAllByTestId('chart-ai-scorecard-item')).toHaveLength(3);
        expect(mocks.fetchScorecard).toHaveBeenCalledTimes(1);
    });
});
