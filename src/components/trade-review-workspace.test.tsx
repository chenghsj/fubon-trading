// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TradeReviewWorkspace } from './trade-review-workspace';
import type { ChartAiProvidersResponse } from '../lib/chart-ai';
import type {
    DailyTradeSnapshot,
    TradeReviewAccountsResponse,
    TradeReviewResponse,
} from '../lib/trade-review';
import { setPrivacyMode, setPrivacyMoney } from '../lib/privacy';

const mocks = vi.hoisted(() => ({
    fetchProviders: vi.fn(),
    fetchAccounts: vi.fn(),
    fetchDailySummary: vi.fn(),
    requestReview: vi.fn(),
    fetchReviews: vi.fn(),
    deleteReview: vi.fn(),
    askReview: vi.fn(),
}));

vi.mock('../lib/chart-ai', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../lib/chart-ai')>();
    return {
        ...actual,
        fetchChartAiProviders: (...args: unknown[]) => mocks.fetchProviders(...args),
    };
});

vi.mock('../lib/trade-review', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../lib/trade-review')>();
    return {
        ...actual,
        fetchTradeReviewAccounts: (...args: unknown[]) => mocks.fetchAccounts(...args),
        fetchDailyTradeSummary: (...args: unknown[]) => mocks.fetchDailySummary(...args),
        requestTradeReview: (...args: unknown[]) => mocks.requestReview(...args),
        fetchTradeReviews: (...args: unknown[]) => mocks.fetchReviews(...args),
        deleteTradeReview: (...args: unknown[]) => mocks.deleteReview(...args),
        askTradeReview: (...args: unknown[]) => mocks.askReview(...args),
    };
});

const providersFixture: ChartAiProvidersResponse = {
    default_provider: 'agy',
    providers: [
        {
            id: 'agy',
            label: 'AGY (Antigravity CLI)',
            available: true,
            supports_vision: true,
            supports_effort: true,
            default_model: '',
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] }],
            reason: '',
        },
        {
            id: 'gemini_api',
            label: 'Gemini API',
            available: true,
            supports_vision: true,
            supports_effort: false,
            default_model: 'gemini-2.5-flash',
            models: [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }],
            reason: '',
        },
    ],
};

const accountsFixture: TradeReviewAccountsResponse = {
    mode: 'paper',
    can_trade_broker: false,
    broker_connected: true,
    broker_accounts: [
        {
            account_type: 'F',
            broker_id: '9800',
            account_id: '7654321',
            label: '期權 9800-7654321',
            source: 'broker',
            environment: 'production-readonly',
        },
    ],
    paper_accounts: [
        {
            account_type: 'F',
            broker_id: 'LOCAL',
            account_id: 'PAPER-F',
            label: '期權 LOCAL-PAPER-F',
            source: 'paper',
            environment: 'local-paper',
        },
    ],
    default_source: 'broker',
};

const snapshotFixture: DailyTradeSnapshot = {
    date: '2026-12-14',
    is_today: true,
    source: 'broker',
    mode: 'paper',
    read_only: true,
    account_scope: '全部券商帳戶（1 個）',
    accounts: [
        {
            account_type: 'F',
            broker_id: '9800',
            account_id: '7654321',
            label: '期權 9800-7654321',
            anonymized_label: '期權帳戶 #1',
        },
    ],
    metrics: {
        date: '2026-12-14',
        order_count: 3,
        filled_order_count: 2,
        cancelled_order_count: 1,
        failed_order_count: 0,
        cancel_rate: 0.3333,
        fill_count: 2,
        round_trip_count: 1,
        unmatched_fills_count: 0,
        win_count: 1,
        loss_count: 0,
        flat_count: 0,
        win_rate: 1.0,
        avg_holding_minutes: 15.0,
        max_consecutive_losses: 0,
        profit_factor: null,
        largest_win_gross: 500,
        largest_loss_gross: null,
        authoritative_realized_pnl: 500,
        authoritative_unrealized_pnl: 0,
        estimated_intraday_gross_pnl: 500,
        total_fee: 40,
        total_tax: 10,
        traded_symbols: ['TMFL6'],
        by_symbol: [],
        by_hour: [],
    },
    orders: [
        {
            id: 'ord-1',
            account_key: 'F:9800:7654321',
            anonymized_account: '期權帳戶 #1',
            code: 'TMFL6',
            security_type: 'FUT',
            side: 'Buy',
            price: 23050,
            quantity: 1,
            filled_quantity: 1,
            cancel_quantity: 0,
            unit: '口',
            status: 'Filled',
            price_type: 'LMT',
            time_in_force: 'IOC',
            octype: 'New',
            market_type: 'Future',
            session: 'regular',
            time: '09:00:05',
            message: '',
        },
    ],
    fills: [
        {
            id: 'fill-1',
            account_key: 'F:9800:7654321',
            anonymized_account: '期權帳戶 #1',
            code: 'TMFL6',
            security_type: 'FUT',
            side: 'Buy',
            price: 23050,
            quantity: 1,
            unit: '口',
            octype: 'New',
            session: 'regular',
            time: '09:00:05',
            filled_no: 'f1',
            order_no: 'o1',
            fee: null,
            tax: null,
            after_15m_move: 35,
            after_30m_move: 50,
        },
    ],
    round_trips: [
        {
            account_key: 'F:9800:7654321',
            anonymized_account: '期權帳戶 #1',
            code: 'TMFL6',
            security_type: 'FUT',
            direction: 'long',
            quantity: 1,
            unit: '口',
            entry_time: '09:00:05',
            exit_time: '09:15:05',
            entry_price: 23050,
            exit_price: 23100,
            points: 50,
            holding_minutes: 15,
            estimated_gross_pnl: 500,
            fee: null,
            tax: null,
            pnl_basis: 'intraday_fifo_estimate',
        },
    ],
    close_records: [],
    realized_rows: [],
    positions: [],
    equities: [],
    market_context: [],
    warnings: [],
    section_status: {},
    fetched_at: '2026-12-14T14:20:00+08:00',
};

const reviewFixture: TradeReviewResponse = {
    id: 'rev123456789',
    date: '2026-12-14',
    source: 'broker',
    mode: 'paper',
    read_only: true,
    account_scope: '期權帳戶 #1',
    focus: 'comprehensive',
    user_notes: '耐心等待訊號',
    provider: 'agy',
    provider_label: 'AGY (Antigravity CLI)',
    model: 'gemini-4-neon-low',
    duration_seconds: 1.4,
    generated_at: '2026-12-14T14:25:00+08:00',
    usage: null,
    review: {
        grade: 'A',
        verdict: '早盤 **TMFL6** 順勢抱單獲利 **+500** 元，紀律良好。',
        strengths: ['09:00 進場後確實抱住 15 分鐘波段'],
        issues: ['仍有 1 筆委託撤單，注意掛單價位'],
        trade_notes: [
            {
                symbol: 'TMFL6',
                time_range: '09:00 ~ 09:15',
                tag: 'good',
                comment: '順勢進場且出場果斷',
            },
        ],
        action_items: ['維持固定風險上限與停損紀律'],
    },
    analysis: '補充檢討細節。',
    metrics: snapshotFixture.metrics,
    warnings: [],
};

beforeEach(() => {
    vi.setSystemTime(new Date('2026-12-14T10:30:00+08:00'));
    localStorage.clear();
    setPrivacyMode(false);
    setPrivacyMoney(false);
    mocks.fetchProviders.mockReset().mockResolvedValue(providersFixture);
    mocks.fetchAccounts.mockReset().mockResolvedValue(accountsFixture);
    mocks.fetchDailySummary.mockReset().mockResolvedValue(snapshotFixture);
    mocks.requestReview.mockReset().mockResolvedValue(reviewFixture);
    mocks.fetchReviews.mockReset().mockResolvedValue([]);
    mocks.deleteReview.mockReset().mockResolvedValue({ deleted: true, id: reviewFixture.id });
    mocks.askReview.mockReset();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
});

afterEach(() => {
    vi.useRealTimers();
    setPrivacyMode(false);
    setPrivacyMoney(false);
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('TradeReviewWorkspace', () => {
    it('loads Paper read-only broker snapshot, switches detail tabs, runs AI review, and manages history', async () => {
        const user = userEvent.setup();
        render(<TradeReviewWorkspace active={true} />);

        // Safety banner & KPIs appear after snapshot loads
        expect(await screen.findByTestId('trade-review-safety-banner')).toBeDefined();
        expect(screen.getByText(/Paper 模式唯讀讀取富邦真實交易資料 · 不可下單／改刪/)).toBeDefined();
        expect(await screen.findByTestId('trade-review-kpis')).toBeDefined();
        expect(screen.getByText('+500')).toBeDefined();
        expect(screen.getByText('3 筆 / 2 筆')).toBeDefined();

        // Detail tables: fills -> round_trips -> orders
        expect(screen.getByText('23,050')).toBeDefined();
        await user.click(screen.getByRole('button', { name: /配對交易段 \(1\)/ }));
        expect(screen.getByText('做多')).toBeDefined();
        await user.click(screen.getByRole('button', { name: /當日委託 \(1\)/ }));
        expect(screen.getByText('Filled')).toBeDefined();

        // Enter notes and run AI review
        await user.type(screen.getByRole('textbox', { name: '今日心態或交易筆記' }), '耐心等待訊號');
        await user.click(screen.getByRole('button', { name: '開始 AI 檢討' }));

        expect(await screen.findByTestId('trade-review-verdict')).toBeDefined();
        expect(screen.getByLabelText('交易評等 A')).toBeDefined();
        expect(screen.getByText('09:00 進場後確實抱住 15 分鐘波段')).toBeDefined();
        expect(screen.getByText('維持固定風險上限與停損紀律')).toBeDefined();

        // Toggle detailed supplement markdown
        await user.click(screen.getByRole('button', { name: '展開詳細補充' }));
        expect(screen.getByText('補充檢討細節。')).toBeDefined();

        // Saved review appears in history and can be deleted
        await user.click(screen.getByRole('button', { name: /歷史檢討紀錄 \(1\)/ }));
        await user.click(screen.getByRole('button', { name: '刪除檢討紀錄' }));
        await waitFor(() => expect(mocks.deleteReview).toHaveBeenCalledWith(reviewFixture.id));
    });

    it('opens the review report in its own dialog with the full supplement and closes it again', async () => {
        const user = userEvent.setup();
        render(<TradeReviewWorkspace active />);
        await screen.findByTestId('trade-review-kpis');
        await user.click(screen.getByRole('button', { name: '開始 AI 檢討' }));
        await screen.findByTestId('trade-review-verdict');
        expect(screen.queryByText('補充檢討細節。')).toBeNull();

        await user.click(screen.getByRole('button', { name: /視窗檢視/ }));
        const dialog = await screen.findByRole('dialog', { name: '交易檢討報告' });
        expect(within(dialog).getByTestId('trade-review-modal-verdict')).toBeDefined();
        expect(within(dialog).getByLabelText('交易評等 A')).toBeDefined();
        expect(within(dialog).getByText('維持固定風險上限與停損紀律')).toBeDefined();
        // 視窗裡詳細補充直接展開，追問區也在視窗裡
        expect(within(dialog).getByText('補充檢討細節。')).toBeDefined();
        expect(within(dialog).getByRole('region', { name: '追問 AI' })).toBeDefined();
        expect(screen.getAllByRole('region', { name: '追問 AI' })).toHaveLength(1);

        await user.click(within(dialog).getByRole('button', { name: '關閉交易檢討報告' }));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: '交易檢討報告' })).toBeNull());
        expect(screen.getByTestId('trade-review-verdict')).toBeDefined();
    });

    it('keeps the fee and tax settings collapsed behind a summary until expanded, and remembers the choice', async () => {
        const user = userEvent.setup();
        const view = render(<TradeReviewWorkspace active />);
        await screen.findByTestId('trade-review-kpis');

        const toggle = screen.getByRole('button', { name: /手續費／期交稅/ });
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(toggle.textContent).toMatch(/臺指 \d+.* · 稅 [\d.]+%/);
        expect(screen.queryByLabelText(/臺指手續費/)).toBeNull();

        await user.click(toggle);
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByLabelText(/臺指手續費/)).toBeDefined();
        expect(screen.getByLabelText(/期交稅率/)).toBeDefined();

        // 重新開啟面板時沿用上次的展開狀態
        view.unmount();
        render(<TradeReviewWorkspace active />);
        await screen.findByTestId('trade-review-kpis');
        expect(screen.getByLabelText(/臺指手續費/)).toBeDefined();
        await user.click(screen.getByRole('button', { name: /手續費／期交稅/ }));
        expect(screen.queryByLabelText(/臺指手續費/)).toBeNull();
    });

    it('asks follow-up questions about a saved review and keeps the thread', async () => {
        const user = userEvent.setup();
        const answered: TradeReviewResponse = {
            ...reviewFixture,
            can_follow_up: true,
            followups: [{
                id: 'fu1', question: '09:00 那筆算追高嗎？', answer: '不算，位階 **40%**。',
                asked_at: '2026-12-14T14:30:00+08:00', provider: 'agy', provider_label: 'AGY (Antigravity CLI)',
                model: 'gemini-4-neon-low', duration_seconds: 2,
            }],
        };
        mocks.requestReview.mockResolvedValue({ ...reviewFixture, can_follow_up: true, followups: [] });
        let finishAnswer: (value: TradeReviewResponse) => void = () => {};
        mocks.askReview.mockReturnValue(new Promise<TradeReviewResponse>((resolve) => { finishAnswer = resolve; }));
        render(<TradeReviewWorkspace active={true} />);
        await screen.findByTestId('trade-review-kpis');
        await user.click(screen.getByRole('button', { name: '開始 AI 檢討' }));
        await screen.findByTestId('trade-review-verdict');

        const input = screen.getByRole('textbox', { name: '追問問題' });
        await user.type(input, '09:00 那筆算追高嗎？{Enter}');
        await waitFor(() => expect(mocks.askReview).toHaveBeenCalledTimes(1));
        const [id, payload] = mocks.askReview.mock.calls[0] as [string, unknown];
        expect(id).toBe(reviewFixture.id);
        expect(payload).toMatchObject({ question: '09:00 那筆算追高嗎？', provider: expect.any(String) });

        // 回答回來前：問題先出現在問答串，並顯示正在回答與經過秒數
        const pending = await screen.findByTestId('trade-review-followup-pending');
        expect(within(pending).getByText('問：09:00 那筆算追高嗎？')).toBeDefined();
        expect(within(pending).getByText(/正在以 .+ 回答（\d+s）…/)).toBeDefined();
        await act(async () => { finishAnswer(answered); });
        await waitFor(() => expect(screen.queryByTestId('trade-review-followup-pending')).toBeNull());
        expect(await screen.findByText('問：09:00 那筆算追高嗎？')).toBeDefined();
        expect(screen.getByText('40%')).toBeDefined();
        expect((screen.getByRole('textbox', { name: '追問問題' }) as HTMLInputElement).value).toBe('');
    });

    it('explains why an old review without stored data cannot be followed up', async () => {
        const user = userEvent.setup();
        render(<TradeReviewWorkspace active={true} />);
        await screen.findByTestId('trade-review-kpis');
        await user.click(screen.getByRole('button', { name: '開始 AI 檢討' }));
        await screen.findByTestId('trade-review-verdict');
        expect(screen.getByText(/沒有保存交易資料，無法追問/)).toBeDefined();
        expect(screen.queryByRole('textbox', { name: '追問問題' })).toBeNull();
    });

    it('masks account IDs and money amounts when privacy mode and privacy money are enabled', async () => {
        setPrivacyMode(true);
        setPrivacyMoney(true);
        const user = userEvent.setup();

        render(<TradeReviewWorkspace active={true} />);
        await screen.findByTestId('trade-review-kpis');

        // Amounts should be masked
        expect(screen.queryByText('+500')).toBeNull();
        expect(screen.getAllByText('•••••').length).toBeGreaterThan(0);

        // Account selector masks broker/account IDs to last 2 chars
        await user.click(screen.getByRole('combobox', { name: '交易帳戶' }));
        expect(await screen.findByRole('option', { name: /•••••21/ })).toBeDefined();
        expect(screen.queryByText(/7654321/)).toBeNull();
    });

    it('switches source to Paper simulation book and offers alternative provider retry on error', async () => {
        const user = userEvent.setup();
        mocks.requestReview.mockRejectedValueOnce(new Error('AGY 執行失敗'));

        render(<TradeReviewWorkspace active={true} />);
        await screen.findByTestId('trade-review-kpis');

        // Trigger review failure -> shows alternative Gemini API retry button
        await user.click(screen.getByRole('button', { name: '開始 AI 檢討' }));
        expect(await screen.findByRole('alert')).toBeDefined();
        expect(screen.getByRole('button', { name: '改用 Gemini API 重試' })).toBeDefined();

        // Switch source to Paper simulation book
        await user.click(screen.getByRole('combobox', { name: '交易資料來源' }));
        await user.click(await screen.findByRole('option', { name: 'Paper 模擬帳簿' }));

        await waitFor(() =>
            expect(mocks.fetchDailySummary).toHaveBeenLastCalledWith(
                expect.objectContaining({ source: 'paper' }),
                expect.anything(),
            ),
        );
        expect(screen.queryByTestId('trade-review-kpis')).toBeNull();
    });

    it.each([['codex', 'Codex CLI', 'gpt-6-sol'], ['claude', 'Claude CLI', 'claude-sonnet-5-5'], ['openai_api', 'OpenAI API', 'gpt-6-sol'], ['anthropic_api', 'Claude API', 'claude-sonnet-5-5']] as const)('runs trade review on the shared %s agent setting and protects a late broker result', async (cliId, cliLabel, cliModel) => {
        const user = userEvent.setup();
        localStorage.setItem('fubon.chartAi.prefs.v1', JSON.stringify({ provider: cliId, modelByProvider: { [cliId]: cliModel } }));
        mocks.fetchProviders.mockResolvedValue({
            default_provider: cliId,
            providers: [
                { ...providersFixture.providers[0]!, id: cliId, label: cliLabel, available: true, models: [{ id: cliModel, label: cliModel, efforts: ['low', 'medium', 'high'] }] },
                ...providersFixture.providers,
            ],
        });
        let resolveReview!: (item: TradeReviewResponse) => void;
        mocks.requestReview.mockImplementationOnce(() => new Promise(resolve => { resolveReview = resolve; }));
        render(<TradeReviewWorkspace active />);
        await screen.findByTestId('trade-review-kpis');
        await user.click(screen.getByRole('button', { name: '開始 AI 檢討' }));
        expect(mocks.requestReview.mock.calls[0]?.[0]).toMatchObject({ provider: cliId, model: cliModel });
        const signal = mocks.requestReview.mock.calls[0]?.[1] as AbortSignal;
        await user.click(screen.getByRole('combobox', { name: '交易資料來源' }));
        await user.click(await screen.findByRole('option', { name: 'Paper 模擬帳簿' }));
        expect(signal.aborted).toBe(true);
        await act(async () => { resolveReview(reviewFixture); });
        expect(screen.queryByTestId('trade-review-kpis')).toBeNull();
        expect(screen.queryByTestId('trade-review-verdict')).toBeNull();
        expect(JSON.parse(localStorage.getItem('fubon.chartAi.prefs.v1')!).provider).toBe(cliId);
    });

    it('defaults to today and reviews a date range once the start date is moved back', async () => {
        const user = userEvent.setup();
        mocks.fetchDailySummary.mockImplementation(async (payload: { date: string; start_date?: string }) => ({
            ...snapshotFixture,
            date: payload.date,
            start_date: payload.start_date ?? payload.date,
        }));
        render(<TradeReviewWorkspace active />);
        await screen.findByTestId('trade-review-kpis');

        const start = screen.getByLabelText('起始日期') as HTMLInputElement;
        const end = screen.getByLabelText('結束日期') as HTMLInputElement;
        const today = end.value;
        expect(start.value).toBe(today);
        expect(mocks.fetchDailySummary.mock.calls.at(-1)![0]).not.toHaveProperty('start_date');

        const shift = (day: string, days: number) => {
            const d = new Date(`${day}T00:00:00Z`);
            d.setUTCDate(d.getUTCDate() + days);
            return d.toISOString().slice(0, 10);
        };
        const weekAgo = shift(today, -6);
        fireEvent.change(start, { target: { value: weekAgo } });
        await waitFor(() => expect(mocks.fetchDailySummary.mock.calls.at(-1)![0]).toMatchObject({
            date: today,
            start_date: weekAgo,
        }));
        expect(await screen.findByText(new RegExp(`${weekAgo} ~ ${today} · `))).toBeDefined();

        await screen.findByTestId('trade-review-kpis');
        await user.click(screen.getByRole('button', { name: '開始 AI 檢討' }));
        await waitFor(() => expect(mocks.requestReview.mock.calls.at(-1)![0]).toMatchObject({
            date: today,
            start_date: weekAgo,
        }));

        // 迄日早於起日：起日跟著拉到同一天，回到單日
        const earlier = shift(weekAgo, -3);
        fireEvent.change(end, { target: { value: earlier } });
        await waitFor(() => expect(start.value).toBe(earlier));
        await waitFor(() => expect(mocks.fetchDailySummary.mock.calls.at(-1)![0].date).toBe(earlier));
        expect(mocks.fetchDailySummary.mock.calls.at(-1)![0]).not.toHaveProperty('start_date');

        // 期間超過 31 天：迄日拉近到上限
        fireEvent.change(end, { target: { value: today } });
        fireEvent.change(start, { target: { value: shift(today, -60) } });
        await waitFor(() => expect(end.value).toBe(shift(today, -30)));
    });

    it('writes an engine change back to the agent settings shared with chart analysis', async () => {
        const user = userEvent.setup();
        render(<TradeReviewWorkspace active />);
        await screen.findByTestId('trade-review-kpis');
        await user.click(screen.getByRole('combobox', { name: 'AI 引擎' }));
        await user.click(await screen.findByRole('option', { name: /Gemini API/ }));
        expect(JSON.parse(localStorage.getItem('fubon.chartAi.prefs.v1')!).provider).toBe('gemini_api');
    });

    it('supports quick-sort and column-header sorting in detail tables and blocks money sort under privacy mode', async () => {
        const user = userEvent.setup();
        mocks.fetchDailySummary.mockResolvedValue({
            ...snapshotFixture,
            round_trips: [
                { ...snapshotFixture.round_trips[0]!, code: 'TMFL6', estimated_gross_pnl: 150, entry_time: '09:00:00', exit_time: '09:05:00' },
                { ...snapshotFixture.round_trips[0]!, code: 'QEFL6', estimated_gross_pnl: -800, entry_time: '09:10:00', exit_time: '09:20:00' },
                { ...snapshotFixture.round_trips[0]!, code: 'TXFL6', estimated_gross_pnl: 1200, entry_time: '10:00:00', exit_time: '10:15:00' },
            ],
        });

        render(<TradeReviewWorkspace active={true} />);
        await screen.findByTestId('trade-review-kpis');
        await user.click(screen.getByRole('button', { name: /配對交易段 \(3\)/ }));

        const rowCodes = () =>
            Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map(
                (tr) => tr.querySelector('td')?.textContent,
            );
        expect(rowCodes()).toEqual(['TMFL6', 'QEFL6', 'TXFL6']);

        // Quick-sort by 毛利估 (desc -> asc -> reset)
        const quickBar = screen.getByRole('group', { name: '配對交易段快速排序' });
        await user.click(within(quickBar).getByRole('button', { name: /毛利估/ }));
        expect(rowCodes()).toEqual(['TXFL6', 'TMFL6', 'QEFL6']);

        await user.click(within(quickBar).getByRole('button', { name: /毛利估/ }));
        expect(rowCodes()).toEqual(['QEFL6', 'TMFL6', 'TXFL6']);

        await user.click(within(quickBar).getByRole('button', { name: '恢復預設' }));
        expect(rowCodes()).toEqual(['TMFL6', 'QEFL6', 'TXFL6']);

        // Column-header click on 商品 sorts asc -> desc
        const table = screen.getByRole('table');
        await user.click(within(table).getByRole('button', { name: /商品/ }));
        expect(rowCodes()).toEqual(['QEFL6', 'TMFL6', 'TXFL6']);

        // Under privacy money mode, P&L / quantity sort controls are blocked
        setPrivacyMoney(true);
        await waitFor(() => {
            expect(within(table).getByRole('button', { name: /毛利估/ }).hasAttribute('disabled')).toBe(true);
        });
        expect(within(quickBar).queryByRole('button', { name: /毛利估/ })).toBeNull();
    });
});
