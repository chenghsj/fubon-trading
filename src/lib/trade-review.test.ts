import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    fillPositionText,
    fillPositionTitle,
    deleteTradeReview,
    formatTradeReviewForCopy,
    tradeReviewPeriodLabel,
    type TradeReviewResponse,
} from './trade-review';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('trade-review client helpers', () => {
    it('labels a single day by its date and a range by both ends', () => {
        expect(tradeReviewPeriodLabel({ date: '2026-12-14' })).toBe('2026-12-14');
        expect(tradeReviewPeriodLabel({ date: '2026-12-14', start_date: '2026-12-14' })).toBe('2026-12-14');
        expect(tradeReviewPeriodLabel({ date: '2026-12-14', start_date: '2026-12-10' })).toBe('2026-12-10 ~ 2026-12-14');
    });

    it('sends Content-Type: application/json on deleteTradeReview', async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({ deleted: true, id: 'rev_123456' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            }),
        );
        vi.stubGlobal('fetch', fetchMock);

        const res = await deleteTradeReview('rev_123456');
        expect(res).toEqual({ deleted: true, id: 'rev_123456' });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toContain('/api/v1/ai/trade-reviews/rev_123456');
        expect(init.method).toBe('DELETE');
        expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    });

    it('formats structured review into readable markdown', () => {
        const sample: TradeReviewResponse = {
            id: 'rev1',
            date: '2026-12-14',
            source: 'broker',
            mode: 'paper',
            account_scope: '期權帳戶 #1',
            focus: 'comprehensive',
            user_notes: '',
            provider: 'agy',
            provider_label: 'AGY',
            model: '',
            duration_seconds: 1.2,
            generated_at: '2026-12-14T14:30:00+08:00',
            usage: null,
            review: {
                grade: 'B',
                verdict: '整體紀律良好。',
                strengths: ['停損果斷'],
                issues: ['撤單偏多'],
                trade_notes: [{ symbol: 'TMFL6', time_range: '09:05', tag: 'good', comment: '順勢進出' }],
                action_items: ['減少追單'],
            },
            analysis: '結語補充。',
            metrics: {
                date: '2026-12-14',
                order_count: 1,
                filled_order_count: 1,
                cancelled_order_count: 0,
                failed_order_count: 0,
                cancel_rate: 0,
                fill_count: 1,
                round_trip_count: 0,
                unmatched_fills_count: 1,
                win_count: 0,
                loss_count: 0,
                flat_count: 0,
                win_rate: null,
                avg_holding_minutes: null,
                max_consecutive_losses: 0,
                profit_factor: null,
                largest_win_gross: null,
                largest_loss_gross: null,
                authoritative_realized_pnl: null,
                authoritative_unrealized_pnl: null,
                estimated_intraday_gross_pnl: null,
                total_fee: null,
                total_tax: null,
                traded_symbols: [],
                by_symbol: [],
                by_hour: [],
            },
            warnings: [],
        };
        const text = formatTradeReviewForCopy(sample);
        expect(text).toContain('2026-12-14 交易檢討');
        expect(text).toContain('評等：B');
        expect(text).toContain('[佳] TMFL6 09:05：順勢進出');
        expect(text).toContain('結語補充。');
    });
});

describe('fill intraday position', () => {
    it('formats position with change vs session open', () => {
        expect(fillPositionText({ range_pct: 85.4, vs_open: 120, price: 23120 })).toBe('85% / +120');
        expect(fillPositionText({ range_pct: 12, vs_open: -35.5, price: 23000 })).toBe('12% / -36');
        // 低價股保留小數，+0.3 不會被取整成 +0
        expect(fillPositionText({ range_pct: 45, vs_open: 0.3, price: 50.3 })).toBe('45% / +0.30');
        expect(fillPositionText({ range_pct: 50, price: 100 })).toBe('50%');
        expect(fillPositionText({ price: 100 })).toBe('—');
    });

    it('explains the point-in-time definition in the tooltip', () => {
        const title = fillPositionTitle({ range_pct: 85.4, session_open: 23000, vs_open: 120 });
        expect(title).toContain('成交當下日內位階 85.4%');
        expect(title).toContain('不含之後才出現的高低點');
        expect(title).toContain('較開盤 +120.00');
        expect(fillPositionTitle({})).toBeUndefined();
    });
});
