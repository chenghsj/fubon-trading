import { readdirSync, readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from './types/portfolio';
import type { ContractBase } from './types/contract';

const m = vi.hoisted(() => ({
    info: undefined as { broker?: string; mode?: string } | undefined,
    confirm: vi.fn(), place: vi.fn(),
    account: { account_type: 'F', broker_id: 'fixture', account_id: 'signed', signed: true, username: '', person_id: '' },
}));
vi.mock('./server-info-store', () => ({
    knownServerInfo: () => m.info,
    subscribeServerInfo: () => () => {},
    captureServerMode: () => () => true,
    SERVER_MODE_CHANGED_MESSAGE: 'changed',
}));
vi.mock('./runtime', () => ({ getApiBase: () => '', isTauri: false }));
vi.mock('./account-store', () => ({ getAccountState: () => ({ accounts: [m.account] }) }));
vi.mock('./account-tradable', () => ({ canTrade: () => true }));
vi.mock('./stream', () => ({ getStreamStatus: () => 'live' }));
vi.mock('./trading-mirror-lease', () => ({ getTradingMirrorFresh: () => true }));
vi.mock('./activity', () => ({ trackActivity: vi.fn() }));
vi.mock('./risk', () => ({ checkOrderAllowed: () => null, getRiskSettings: () => ({ confirmManualOrders: true }) }));
vi.mock('./close-order-conflict', () => ({ mayHoldCloseQuantity: () => false, checkCloseConflict: vi.fn() }));
vi.mock('./order-confirm', () => ({ accountConfirmLabel: () => '', requestOrderConfirm: m.confirm }));
vi.mock('./shioaji', () => ({ placeFuturesOrder: m.place, placeStockOrder: m.place, cancelOrders: vi.fn(), fetchTrades: vi.fn() }));

const contract = { code: 'TMFL6', security_type: 'FUT', exchange: 'TAIFEX' } as ContractBase;
let pref: typeof import('./click-no-confirm');
let trade: typeof import('./trade');
const click = (point = true) => trade.placeQuickOrder(contract, 'Buy', 100, 1, { account: m.account as Account, source: point ? 'point' : 'ticket' });

beforeEach(async () => {
    vi.resetModules();
    vi.useRealTimers();
    m.confirm.mockReset().mockResolvedValue(false);
    m.place.mockReset().mockResolvedValue({ order: { id: 'x' }, status: { status: 'Submitted' } });
    m.info = { broker: 'fubon', mode: 'live' };
    const saved = new Map<string, string>();
    vi.stubGlobal('localStorage', {
        getItem: (k: string) => saved.get(k) ?? null,
        setItem: (k: string, v: string) => saved.set(k, v),
        removeItem: (k: string) => saved.delete(k),
    });
    pref = await import('./click-no-confirm');
    trade = await import('./trade');
});

describe('點價買賣免確認', () => {
    it('預設關閉：正式交易點價仍要確認，取消就不送', async () => {
        await expect(click()).rejects.toThrow('已取消下單');
        expect(m.confirm).toHaveBeenCalledOnce();
        expect(m.place).not.toHaveBeenCalled();
    });
    it('開啟後正式交易點價不跳確認，送一筆', async () => {
        pref.setClickNoConfirm(true);
        await click();
        expect(m.confirm).not.toHaveBeenCalled();
        expect(m.place).toHaveBeenCalledOnce();
    });
    it('開啟後其他手動路徑仍要確認', async () => {
        pref.setClickNoConfirm(true);
        await expect(click(false)).rejects.toThrow('已取消下單');
        expect(m.place).not.toHaveBeenCalled();
    });
    it.each([undefined, { broker: 'fubon' }, { broker: 'fubon', mode: 'paper' }, { broker: 'other', mode: 'live' }])('非確定的富邦 live（%j）照原本的確認設定', async info => {
        pref.setClickNoConfirm(true);
        m.info = info;
        await expect(click()).rejects.toThrow('已取消下單');
        expect(m.place).not.toHaveBeenCalled();
    });
    it('送出中與冷卻期內的點擊不送，冷卻後可再送', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        pref.setClickNoConfirm(true);
        const first = click();
        await expect(click()).rejects.toMatchObject({ mutationNotStarted: true });
        await first;
        await expect(click()).rejects.toThrow('這一下沒有送出');
        expect(m.place).toHaveBeenCalledOnce();
        vi.setSystemTime(Date.now() + pref.CLICK_COOLDOWN_MS);
        await click();
        expect(m.place).toHaveBeenCalledTimes(2);
    });
    it('超過冷卻但上一筆還沒回來，仍不送', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        pref.setClickNoConfirm(true);
        let finish!: (v: unknown) => void;
        m.place.mockImplementationOnce(() => new Promise(r => { finish = r; }));
        const first = click();
        await vi.waitFor(() => expect(m.place).toHaveBeenCalledOnce());
        vi.setSystemTime(Date.now() + 10_000);
        await expect(click()).rejects.toThrow('這一下沒有送出');
        finish({ order: { id: 'x' }, status: { status: 'Submitted' } });
        await first;
        // 慢回應回來後，冷卻重新起算
        await expect(click()).rejects.toThrow('這一下沒有送出');
        expect(m.place).toHaveBeenCalledOnce();
    });
    it("只有閃電點價與圖表點價兩個呼叫點帶 source: 'point'", () => {
        const uses = (readdirSync('src', { recursive: true }) as string[])
            .filter(file => /\.tsx?$/.test(file) && !file.includes('.test.'))
            .map(file => [file.split('/').pop(), readFileSync(`src/${file}`, 'utf8').match(/source: 'point'/g)?.length ?? 0] as const)
            .filter(([, n]) => n > 0).sort();
        // 圖表點價的送單在 use-chart-order-settings（由 candle-chart 的點擊處理呼叫）
        expect(uses).toEqual([['flash-order.tsx', 1], ['use-chart-order-settings.ts', 1]]);
    });
    it('送出前開關被關掉或環境改變就不送', async () => {
        pref.setClickNoConfirm(true);
        m.place.mockImplementationOnce(async (...args: unknown[]) => {
            pref.setClickNoConfirm(false);
            const guard = args.map(a => (a as { beforeDispatch?: () => void } | null)?.beforeDispatch).find(Boolean)!;
            guard();
            return {};
        });
        await expect(click()).rejects.toThrow('免確認已關閉');
    });
});
