// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
    ChartAiOutcomeSide,
    ChartAiScorecardBase,
    ChartAiScorecardItem,
    ChartAiScorecardResponse,
    ChartAiScorecardStats,
} from '../lib/chart-ai';
import { formatR, formatShare } from '../lib/chart-ai';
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

function stats(
    n: number,
    target: number,
    stop: number,
    open: number,
    avg: number | null,
    base: ChartAiScorecardBase | null = null,
): ChartAiScorecardStats {
    return { n, target, stop, open, avg_r: avg, sum_r: avg === null ? 0 : avg * n, base };
}

/** 40 favoured sides over 12 entry days, 38 at the target; random entries of the same distances reach 77%. */
function versusRandom(overrides: Partial<ChartAiScorecardBase> = {}): ChartAiScorecardBase {
    return { n: 40, target: 38, expected: 30.8, avg_r: -0.02, excess: 0.18, excess_se: 0.12, days: 12, span: 1, ...overrides };
}

function withFavoredBase(base: ChartAiScorecardBase | null | undefined): ChartAiScorecardResponse {
    const plain = response();
    return { ...plain, summary: { ...plain.summary, favored: { ...stats(40, 38, 2, 0, 0.17), base } } };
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
        walk_days: 1,
        long: side('target', 1.25),
        short: side('stop', -1.1),
        ...overrides,
    };
}

function response(overrides: Partial<ChartAiScorecardResponse> = {}): ChartAiScorecardResponse {
    return {
        method_version: 1,
        horizon_bars: 20,
        baseline_days: [30, 45],
        baseline_near: 15,
        min_risk_atr: 0.25,
        baseline_pending: 0,
        baseline_waiting: 0,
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

describe('formatShare', () => {
    it('rounds a share to a whole percentage and leaves an empty group blank', () => {
        expect(formatShare(26, 27)).toBe('96%');
        expect(formatShare(20.79, 27)).toBe('77%');
        expect(formatShare(0, 3)).toBe('0%');
        expect(formatShare(0, 0)).toBe('—');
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
        expect(method.textContent).toContain('停損離進場價不到當時平均波動（該週期的 ATR）的 0.25 倍時，那一邊不評');
        expect(method.textContent).toContain('這要讀到分析之前的行情才量得出來，和隨機對照同時算。');
        expect(method.textContent).toContain('改在分析之前 30 天內（長週期最多 45 天）、同一時段前後 15 分鐘內的隨機時間，多空各進場一次');
        expect(method.textContent).toContain('目標近、停損遠時這個比例本來就高，開盤前後也比盤中高');
        expect(mocks.fetchScorecard).toHaveBeenCalledWith({ symbol: 'TMFA7', limit: SCORECARD_LIMIT }, expect.any(AbortSignal));

        const direction = screen.getByRole('table', { name: '方向' });
        expect(within(direction).getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
            '方向', '筆數', '平均 R', '目標率', '隨機對照', '目標', '停損', '未到',
        ]);
        const favored = within(direction).getByRole('row', { name: /照判讀方向/ });
        // 平均 R sits next to the count so a narrow panel still shows it; no baseline yet shows a dash.
        expect(within(favored).getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
            '1', '+1.25R', '100%', '—', '1', '0', '0',
        ]);
        expect(screen.queryByTestId('chart-ai-scorecard-baseline')).toBeNull();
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

    it('sets the favoured side against random entries of the same distances', async () => {
        mocks.fetchScorecard.mockResolvedValue(withFavoredBase(versusRandom()));
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} />);

        const note = await screen.findByTestId('chart-ai-scorecard-baseline');
        const favored = within(screen.getByRole('table', { name: '方向' })).getByRole('row', { name: /照判讀方向/ });
        const cells = within(favored).getAllByRole('cell');
        expect(cells.map((cell) => cell.textContent)).toEqual(['40', '+0.17R', '95%', '77%', '38', '2', '0']);
        expect(cells[3]?.getAttribute('title')).toBe('有對照的 40 筆：目標率 95%，隨機進場 77%');
        expect(note.textContent).toContain('照判讀方向有對照的 40 筆（12 個進場日），目標率 95%');
        expect(note.textContent).toContain('在前幾週同一時段隨機進場、多空各一次是 77%（平均 −0.02R）');
        expect(note.textContent).toContain('相差 +18 個百分點（誤差 ±12）');
        expect(note.textContent).toContain('相差不到誤差的兩倍，還分不出是判讀有用還是運氣。');
        expect(screen.queryByTestId('chart-ai-scorecard-baseline-pending')).toBeNull();
        expect(screen.queryByTestId('chart-ai-scorecard-baseline-waiting')).toBeNull();
    });

    it.each<[Partial<ChartAiScorecardBase>, string]>([
        [{ excess_se: null, days: 1 }, '這些分析都在同一天進場，沒辦法估計誤差，先別下結論。'],
        // A gap far past its error still gets no verdict from a handful of days.
        [{ excess_se: 0.05, days: 9 }, '進場日只有 9 天，誤差估不準，先別下結論。'],
        [{ excess_se: 0.05, days: 10 }, '比隨機進場好，不太像運氣；但行情單邊時順勢那一邊也會這樣，請對照上面「全部做多」「全部做空」兩列。'],
        // Walks that last a day and a quarter on average overlap, so ten entry days are not enough: thirteen are.
        [{ excess_se: 0.05, days: 12, span: 1.25 }, '進場日只有 12 天；這一組有些判讀一筆會走到之後的交易日、彼此重疊，至少要 13 天才估得準誤差，先別下結論。'],
        [{ excess_se: 0.05, days: 13, span: 1.25 }, '相差超過誤差的兩倍，比隨機進場好，不太像運氣；'],
        [{ excess_se: 0.05, days: 11, span: 1.1 }, '相差超過誤差的兩倍，比隨機進場好，不太像運氣；'],
        [{ excess_se: 0.05, days: 159, span: 16 }, '進場日只有 159 天；這一組有些判讀一筆會走到之後的交易日、彼此重疊，至少要 160 天才估得準誤差，先別下結論。'],
        // A server that does not say how long the walks last is taken at a day each.
        [{ excess_se: 0.05, days: 10, span: undefined }, '相差超過誤差的兩倍，比隨機進場好，不太像運氣；'],
        [{ excess_se: 0.05, days: 9, span: undefined }, '進場日只有 9 天，誤差估不準，先別下結論。'],
        // Ten entry days are the least, whatever the server says.
        [{ excess_se: 0.05, days: 9, span: 0.5 }, '進場日只有 9 天，誤差估不準，先別下結論。'],
        [{ target: 18, excess: -0.32, excess_se: 0.1 }, '相差超過誤差的兩倍，比隨機進場差。'],
        // Days enough and a gap far past its error, but over a handful of trades: no verdict either.
        [{ n: 22, target: 21, expected: 16.94, excess_se: 0.05 }, '有對照的只有 22 筆，少於 30 筆，先別下結論。'],
        [{ n: 29, target: 28, expected: 22.33, excess: 0.2, excess_se: 0.05 }, '有對照的只有 29 筆，少於 30 筆，先別下結論。'],
        [{ n: 30, target: 29, expected: 23.1, excess: 0.2, excess_se: 0.05 }, '相差超過誤差的兩倍，比隨機進場好，不太像運氣；'],
        // A gap of exactly twice its error is not past it.
        [{ target: 36, expected: 28, excess: 0.2, excess_se: 0.1 }, '相差不到誤差的兩倍，還分不出是判讀有用還是運氣。'],
        // No gap at all is not a gap past its error, even when the days agree exactly.
        [{ excess: 0, excess_se: 0 }, '相差不到誤差的兩倍，還分不出是判讀有用還是運氣。'],
    ])('says how far the gap is from luck: %o', async (overrides, verdict) => {
        mocks.fetchScorecard.mockResolvedValue(withFavoredBase(versusRandom(overrides)));
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} />);

        const note = await screen.findByTestId('chart-ai-scorecard-baseline');
        expect(note.textContent).toContain(verdict);
        if (overrides.excess_se === null) expect(note.textContent).toContain('相差 +18 個百分點。');
        if (overrides.excess === -0.32) expect(note.textContent).toContain('相差 −32 個百分點（誤差 ±10）');
        if (overrides.excess === 0) expect(note.textContent).toContain('相差 0 個百分點（誤差 ±0）');
    });

    it('marks a baseline that covers fewer sides than its row, and says when more are to come', async () => {
        const data = withFavoredBase(versusRandom({ n: 20, target: 19, expected: 15.4 }));
        mocks.fetchScorecard.mockResolvedValue({ ...data, baseline_pending: 7 });
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} />);

        const pending = await screen.findByTestId('chart-ai-scorecard-baseline-pending');
        expect(pending.textContent).toBe('還有 7 筆的隨機對照或停損距離沒算完，按上方的「重新評分」鈕會接著補上。');
        const favored = within(screen.getByRole('table', { name: '方向' })).getByRole('row', { name: /照判讀方向/ });
        const cells = within(favored).getAllByRole('cell');
        // 目標率 is for all 40 sides; the baseline only for the 20 that have one.
        expect(cells.map((cell) => cell.textContent).slice(0, 4)).toEqual(['40', '+0.17R', '95%', '77% 20 筆']);
        expect(cells[3]?.getAttribute('title')).toBe('有對照的 20 筆：目標率 95%，隨機進場 77%');
        expect(screen.queryByTestId('chart-ai-scorecard-baseline-waiting')).toBeNull();
    });

    it('says when some baselines could not be read and will be tried again', async () => {
        mocks.fetchScorecard.mockResolvedValue({ ...withFavoredBase(versusRandom()), baseline_waiting: 3 });
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} />);

        const waiting = await screen.findByTestId('chart-ai-scorecard-baseline-waiting');
        expect(waiting.textContent).toBe('有 3 筆的隨機對照或停損距離這次沒算出來，過一陣子再開成績單會自動再試。');
        // Pressing refresh would not help these, so the other hint stays away.
        expect(screen.queryByTestId('chart-ai-scorecard-baseline-pending')).toBeNull();
    });

    it('speaks only of baselines for a server that does not measure stops', async () => {
        const old = { ...withFavoredBase(versusRandom()), min_risk_atr: undefined, baseline_pending: 7, baseline_waiting: 3 };
        mocks.fetchScorecard.mockResolvedValue(old);
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} />);

        const pending = await screen.findByTestId('chart-ai-scorecard-baseline-pending');
        expect(pending.textContent).toBe('還有 7 筆的隨機對照沒算完，按上方的「重新評分」鈕會接著補上。');
        expect(screen.getByTestId('chart-ai-scorecard-baseline-waiting').textContent)
            .toBe('有 3 筆的隨機對照這次沒算出來，過一陣子再開成績單會自動再試。');
        expect(screen.getByTestId('chart-ai-scorecard-method').textContent).not.toContain('那一邊不評');
    });

    it('shows each side of a record against its own random entries', async () => {
        const based = {
            ...side('target', 1.25),
            base: { n: 600, target: 432, stop: 150, open: 18, avg_r: -0.02 },
        };
        mocks.fetchScorecard.mockResolvedValue(response({ items: [item('a1', { long: based })] }));
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} />);

        const card = await screen.findByTestId('chart-ai-scorecard-item');
        expect(card.textContent).toContain('做多目標先到 +1.25R 隨機對照 72%');
        expect(within(card).getByText(/隨機對照 72%/).getAttribute('title')).toBe(
            '同樣的停損與目標距離，在前幾週同一時段隨機進場、多空各一次，共 600 次：目標先到 72%、停損先到 25%、都沒到 3%，平均 −0.02R',
        );
        // The short side has none yet.
        expect(card.textContent).toContain('做空停損先到 −1.10R');
        expect(card.textContent?.match(/隨機/g)).toHaveLength(1);
    });

    it('shows no comparison from a server that has no baselines', async () => {
        const old = {
            ...withFavoredBase(undefined),
            baseline_days: undefined,
            baseline_near: undefined,
            min_risk_atr: undefined,
            baseline_pending: undefined,
            baseline_waiting: undefined,
        };
        mocks.fetchScorecard.mockResolvedValue(old);
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} />);

        const method = await screen.findByTestId('chart-ai-scorecard-method');
        expect(method.textContent).toContain('分析之前 30 天內（長週期最多 45 天）、同一時段前後 15 分鐘內');
        // It grades every stop, however close, so the rule is not claimed for it.
        expect(method.textContent).not.toContain('那一邊不評');
        expect(screen.queryByTestId('chart-ai-scorecard-baseline-pending')).toBeNull();
        expect(screen.queryByTestId('chart-ai-scorecard-baseline-waiting')).toBeNull();
        const favored = within(screen.getByRole('table', { name: '方向' })).getByRole('row', { name: /照判讀方向/ });
        expect(within(favored).getAllByRole('cell')[3]?.textContent).toBe('—');
        expect(screen.queryByTestId('chart-ai-scorecard-baseline')).toBeNull();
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

    it('shows a planned side at its own entry price and one whose price never traded as not entered', async () => {
        const planned = (result: ChartAiOutcomeSide['result'], r: number | null, entry: number, entered: boolean, reason: string | null = null) => ({
            ...side(result, r, reason), how: 'plan' as const, entry, entry_time: entered ? '2026-12-21T09:05:00+08:00' : null,
        });
        const plain = response();
        mocks.fetchScorecard.mockResolvedValue(response({
            items: [
                item('p1', { long: planned('target', 1.5, 39800, true), short: planned('no_fill', null, 39900, false, '20 根內沒到進場價') }),
                item('p2', { status: 'pending', long: planned('pending', null, 39790, false), short: side('skip', null, '這一邊沒有計畫') }),
                item('a1'),
            ],
            summary: { ...plain.summary, plans: { sides: 2, filled: 1 } },
        }));
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} />);

        const method = await screen.findByTestId('chart-ai-scorecard-method');
        expect(method.textContent).toContain('價格到進場價才算進場，停損與目標用計畫自己的');
        expect(method.textContent).toContain('等了 20 根沒到，或還沒進場就先失效，就算「未進場」，不列入統計');
        expect(screen.getByTestId('chart-ai-scorecard-plans').textContent)
            .toBe('照計畫評分的有 2 個計畫，其中 1 個到了進場價；沒進場的不在下表內。');

        const [first, second, third] = screen.getAllByTestId('chart-ai-scorecard-item').map((row) => row.textContent ?? '');
        // The price the analysis was made at is no longer the entry of a planned side.
        expect(first).toContain('分析時39,855');
        expect(first).toContain('做多39,800 目標先到 +1.50R');
        expect(first).toContain('做空39,900 未進場（20 根內沒到進場價）');
        expect(second).toContain('做多39,790 等進場價');
        expect(second).toContain('做空不評（這一邊沒有計畫）');
        expect(third).toContain('進場39,855');
        expect(third).not.toContain('分析時');
    });

    it('says nothing about plans from a server or a scope that has none', async () => {
        mocks.fetchScorecard.mockResolvedValue(response());
        render(<ChartAiScorecard active symbol="TMFA7" reloadTick={0} onOpenRecord={vi.fn()} />);
        await screen.findByTestId('chart-ai-scorecard-method');
        expect(screen.queryByTestId('chart-ai-scorecard-plans')).toBeNull();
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
