import { describe, expect, it } from 'vitest';
import { cancelOutcome, clauseText, failureText, periodText, quantityText, sideDetail, statusText, triggerText, type ConditionDetail } from './condition-list';

const row = (extra: Partial<ConditionDetail> = {}): ConditionDetail => ({
    guid: 'G1', state: 'comparing', status: '洗價中(Y)', side: 'Sell', side_text: '賣', action: '平倉',
    triggers: [{ on: '台指期202611', basis: '成交價', comparison: '<=', price: 22280 }], content: '原文', price_text: '市價(IOC)',
    quantity: 2, unit: '口', volume_text: '2口', filled: 0, start: '2026/11/10', end: '2027/01/02', error: '', ...extra,
});

describe('條件單清單文字', () => {
    it('觸發條件：同商品不重複寫名稱，看別的商品時要寫出來', () => {
        expect(triggerText(row(), '台指期202611', false)).toBe('成交價 ≤ 22,280');
        expect(triggerText(row(), '微型臺指202611', false)).toBe('台指期202611 成交價 ≤ 22,280');
    });
    it('多個條件都列出；不是價格的用富邦原文；沒有就明說', () => {
        expect(triggerText(row({ triggers: [{ on: '', basis: '成交價', comparison: '>=', price: 575 }, { text: '成交總量大於等於1001張' }] }), '', false))
            .toBe('成交價 ≥ 575，且 成交總量大於等於1001張');
        expect(triggerText(row({ triggers: [] }), '', false)).toBe('富邦未提供觸發條件');
    });
    it('遮金額時觸發價、原文與數量都遮', () => {
        expect(clauseText(row().triggers[0]!, '台指期202611', true)).not.toContain('22');
        expect(clauseText({ text: '從1000(原始基準價)下跌' }, '', true)).not.toContain('1000');
        expect(quantityText(row(), true)).not.toContain('2');
    });
    it('讀不出的數量、期間與狀態不補預設值', () => {
        expect(quantityText(row({ quantity: null, volume_text: '' }), false)).toBe('數量不明');
        expect(periodText(row(), '2026-11-10')).toBe('11/10–2027/01/02');
        expect(periodText(row({ end: '' }), '2026-11-10')).toBe('11/10–不明');
        expect(statusText(row())).toBe('洗價中');
        expect(statusText(row({ state: 'unknown', status: '條件單中止(I)' }))).toBe('條件單中止（待確認）');
        expect(statusText(row({ state: 'unknown', status: '' }))).toBe('狀態不明');
    });
    it('方向補充保留現股／融資與新平倉', () => {
        expect(sideDetail(row())).toBe('平倉');
        expect(sideDetail(row({ side_text: '現股賣', action: '當沖' }))).toBe('現股賣 · 當沖');
        expect(sideDetail(row({ side: null, side_text: '?', action: '' }))).toBe('?');
    });
    it('查詢失敗寫明是哪一盤、哪一種，且不說成沒有', () => {
        expect(failureText('F', [{ session: 'afterhours', trail: false, message: 'x' }, { session: 'afterhours', trail: true, message: 'x' }]))
            .toBe('期貨夜盤條件單、期貨夜盤移動鎖利查詢失敗，以下沒有列出這部分，不代表沒有條件單。');
    });
    it.each([
        ['成功筆數:1,失敗筆數:0!', true], ['成功筆數:0,失敗筆數:1!', false], ['成功筆數:0,失敗筆數:0!', false], ['已受理', false], ['', false],
    ])('取消回覆「%s」→ 成功 %s', (advisory, ok) => {
        expect(cancelOutcome([{ advisory }]).ok).toBe(ok);
    });
});
