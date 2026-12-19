// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Trade } from '../lib/types/order';

const m = vi.hoisted(() => ({ notify: vi.fn(), save: vi.fn(), ensure: vi.fn() }));
vi.mock('../lib/trade', () => ({ notify: m.notify }));
vi.mock('../lib/shioaji', () => ({ cancelOrder: vi.fn(), updateOrderPrice: vi.fn(), updateOrderQty: vi.fn() }));
vi.mock('../lib/contracts-cache', () => ({ ensureContract: m.ensure }));
vi.mock('../lib/deals-export', async importOriginal => ({
    ...await importOriginal<typeof import('../lib/deals-export')>(), saveDealsCsv: m.save,
}));
import { OrdersPane } from './bottom-dock-orders';

// 測試資料皆為虛構
function trade(id: string, over: { code?: string; name?: string; sec?: string; filled?: number; deals?: Trade['status']['deals'] }): Trade {
    const futures = over.sec === 'FUT';
    return {
        contract: { code: over.code ?? '2330', ...(over.name ? { name: over.name } : {}), security_type: over.sec ?? 'STK', exchange: futures ? 'TAIFEX' : 'TSE' } as Trade['contract'],
        order: {
            id, seqno: `S${id}`, ordno: `X${id}`, action: 'Buy', price: 100, quantity: 2, price_type: 'LMT', order_type: 'ROD',
            order_lot: 'Common', account: { account_type: futures ? 'F' : 'S', broker_id: '9A95', account_id: futures ? '7654321' : '1234567' },
        } as Trade['order'],
        status: { id, status: 'Filled', status_code: '00', order_quantity: 2, deal_quantity: over.filled ?? 2, cancel_quantity: 0, modified_price: 0, msg: '', deals: over.deals ?? [] },
    };
}

const stock = trade('1', { name: '台積電', deals: [{ seq: 'd2', price: 101, quantity: 1, ts: 1_789_200_010 }, { seq: 'd1', price: 100, quantity: 1, ts: 1_789_200_000 }] });
const future = trade('2', { code: 'MXFA7', sec: 'FUT', deals: [{ seq: 'f1', price: 23000, quantity: 2, ts: 1_789_200_005 }] });

const show = (trades: Trade[], props: Partial<Parameters<typeof OrdersPane>[0]> = {}) => render(
    <OrdersPane trades={trades} initialStatus='ready' mode='merged' market='all' scopeKey=''
        fallback={{ stock: null, futures: null }} onChanged={() => {}} onSelectCode={() => {}} {...props} />,
);
const clickExport = () => fireEvent.click(screen.getByRole('button', { name: /匯出成交/ }));

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
    m.save.mockResolvedValue('成交明細.csv');
    m.ensure.mockResolvedValue({ name: '小型臺指01' });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('匯出目前範圍內每筆成交，依成交時間排序，期貨名稱從合約快取補上', async () => {
    show([stock, future]);
    clickExport();
    await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
    const lines = (m.save.mock.calls[0]![0] as string).slice(1).trimEnd().split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines.slice(1).map(l => l.split(',').slice(1, 9).join(','))).toEqual([
        '證券,9A95-1234567,2330,台積電,買,100,1,張',
        '期貨,9A95-7654321,MXFA7,小型臺指01,買,23000,2,口',
        '證券,9A95-1234567,2330,台積電,買,101,1,張',
    ]);
    expect(m.ensure).toHaveBeenCalledWith('MXFA7', 'FUT');
    expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ok', title: '已匯出成交明細 3 筆' }));
});

it('市場篩選為期貨時只匯出期貨成交', async () => {
    show([stock, future], { market: 'F' });
    clickExport();
    await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
    expect((m.save.mock.calls[0]![0] as string).trimEnd().split('\r\n')).toHaveLength(2);
});

it('成交明細還沒讀齊時不匯出', async () => {
    show([stock, trade('3', { name: '聯發科', code: '2454', filled: 2, deals: [] })]);
    clickExport();
    await waitFor(() => expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ title: '成交明細尚未齊全，未匯出' })));
    expect(m.save).not.toHaveBeenCalled();
});

it('委託還沒查詢完成時不匯出', async () => {
    show([stock], { initialStatus: 'loading' });
    clickExport();
    await waitFor(() => expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ body: '委託還沒查詢完成，請更新委託後再匯出' })));
    expect(m.save).not.toHaveBeenCalled();
});

it('沒有成交時提示且不產生檔案', async () => {
    show([trade('4', { name: '台積電', filled: 0, deals: [] })]);
    clickExport();
    await waitFor(() => expect(m.notify).toHaveBeenCalledWith(expect.objectContaining({ title: '沒有成交可匯出' })));
    expect(m.save).not.toHaveBeenCalled();
});
