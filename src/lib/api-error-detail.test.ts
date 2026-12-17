// @vitest-environment jsdom
// The Fubon bridge answers a refusal as FastAPI does — {"detail": "..."} —
// and that reason must reach the notice, not a bare "400 Bad Request".
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('./runtime', () => ({ isTauri: false, getApiBase: () => 'http://api-detail.invalid' }));

import { apiPost } from './api';

const fetchMock = vi.fn<typeof fetch>();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
    status, statusText: status === 400 ? 'Bad Request' : '', headers: { 'Content-Type': 'application/json' },
});

beforeEach(() => { fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { vi.unstubAllGlobals(); });

it('shows the bridge refusal text of an order and keeps the 4xx status', async () => {
    fetchMock.mockResolvedValueOnce(json(400, { detail: '超過本機單筆數量上限 10' }));
    const error = await apiPost('/api/v1/order/place_order', {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('400 超過本機單筆數量上限 10');
    expect(error).toMatchObject({ status: 400 });
});

it('still prefers a shioaji message, and falls back to the status text', async () => {
    fetchMock.mockResolvedValueOnce(json(400, { message: 'price out of range', detail: 'ignored' }));
    await expect(apiPost('/api/v1/data/x', {})).rejects.toThrow('400 price out of range');
    fetchMock.mockResolvedValueOnce(json(400, {}));
    await expect(apiPost('/api/v1/data/x', {})).rejects.toThrow('400 Bad Request');
});

it('a bridge refusal marked OrderNotSent is certainly not sent; a plain 400 is not', async () => {
    const { orderNotSent } = await import('./order-outcome');
    fetchMock.mockResolvedValueOnce(json(400, { detail: '此商品目前不在交易時段', error_code: 'OrderNotSent' }));
    const refused = await apiPost('/api/v1/order/place_order', {}).catch((e: unknown) => e);
    expect((refused as Error).message).toBe('400 此商品目前不在交易時段');
    expect(orderNotSent(refused)).toBe(true);
    fetchMock.mockResolvedValueOnce(json(400, { detail: 'Symbol Name error' }));
    const rejected = await apiPost('/api/v1/order/place_order', {}).catch((e: unknown) => e);
    expect(orderNotSent(rejected)).toBe(false);
});
