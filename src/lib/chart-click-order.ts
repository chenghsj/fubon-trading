// K 線圖主圖的點擊：觀察模式帶價到下單匣；武裝的交易模式則是一次性的
// 點價買賣、停損／停利（本機觸價單或富邦券商條件單）、警示。
// 所有狀態都由圖表元件的 ref 讀取，點擊當下看到的一定是最新值。
import type { ISeriesApi, MouseEventParams } from 'lightweight-charts';
import type { MutableRefObject, RefObject } from 'react';
import type { BrokerExitDraft } from '../components/broker-exit-dialog';
import type { ChartOrderAccountView } from '../components/chart-order-popover';
import type { SendPointOrder } from '../hooks/use-chart-order-settings';
import type { ChartDrawingsApi } from '../hooks/use-chart-drawings';
import type { ChartPointer } from '../hooks/use-chart-pointer';
import { brokerCapabilities } from './broker-capabilities';
import { brokerExitBlock, planBrokerExit } from './broker-exit';
import { trySendBrokerExit } from './broker-exit-direct';
import { getExitNoConfirm } from './broker-exit-prefs';
import type { TradeMode } from './candle-chart-shared';
import { chartExitBlocked, chartTriggerFields, type ChartOrderMarket, type ChartOrderSettings } from './chart-order-settings';
import { pointerOwnerMayClickChart } from './chart-pointer-owner';
import { contractMarket } from './contract-market';
import { accountMatches } from './flash-account';
import { setPickedPrice } from './price-sync';
import { knownServerInfo } from './server-info-store';
import { notify } from './trade';
import { addTrigger } from './trigger-engine';
import type { ContractBase } from './types/contract';
import type { Account } from './types/portfolio';
import { roundToTick } from './utils/ticksize';
import { WARRANT_FLASH_TEXT, warrantMarketOrderBlock } from './warrant-rules';

export type ChartClickDeps = {
    series: ISeriesApi<'Candlestick'>;
    chartPointerRef: RefObject<ChartPointer | null>;
    drawingsRef: RefObject<ChartDrawingsApi | null>;
    modeRef: MutableRefObject<TradeMode>;
    armedDrawingSequenceRef: MutableRefObject<number | null>;
    contractRef: RefObject<ContractBase>;
    orderSettingsRef: RefObject<ChartOrderSettings>;
    orderAccountRef: RefObject<ChartOrderAccountView>;
    sendPointOrderRef: RefObject<SendPointOrder>;
    lastPriceRef: RefObject<number | null>;
    // lastPriceRef 來自哪一檔：換商品後、第一筆成交前不能拿前一檔的價格建券商條件單
    lastPriceCodeRef: RefObject<string | null>;
    oddLastRef: RefObject<number | null>;
    setMode: (mode: TradeMode) => void;
    setExitDraft: (draft: BrokerExitDraft | null) => void;
};

export function createChartClickHandler({
    series: candles, chartPointerRef, drawingsRef, modeRef, armedDrawingSequenceRef, contractRef,
    orderSettingsRef, orderAccountRef, sendPointOrderRef, lastPriceRef, lastPriceCodeRef, oddLastRef,
    setMode, setExitDraft,
}: ChartClickDeps) {
    return (param: MouseEventParams) => {
        // 這一下按下時的指標擁有者不是點價下單／圖表（畫圖、委託線、武裝中
        // 按在委託線上）：不下單也不帶入價格
        const owner = chartPointerRef.current?.takePressOwner() ?? null;
        if (owner !== null && !pointerOwnerMayClickChart(owner)) return;
        // 第二道防線：畫圖選取／草稿／拖曳／文字／量測均不能進入下單路徑。
        if (drawingsRef.current?.drawingBusy()) return;
        const m = modeRef.current;
        // 武裝以後只要發生畫圖互動，這次授權就失效；即使 mode 的更新
        // 尚未 render 或某入口未清模式，也不得進入 placeQuickOrder。
        if (m !== 'observe' && (armedDrawingSequenceRef.current === null ||
            armedDrawingSequenceRef.current !== drawingsRef.current?.interactionSequence())) return;
        if (!param.point || (param.paneIndex !== undefined && param.paneIndex !== 0)) return;
        const raw = candles.coordinateToPrice(param.point.y);
        if (raw === null) return;
        const c = contractRef.current;
        const price = roundToTick(c, Number(raw));
        if (m === 'observe') {
            setPickedPrice(c.code, price); // sync to order tickets
            return;
        }
        const market: ChartOrderMarket = contractMarket(c.security_type) ?? 'F';
        const settings = orderSettingsRef.current;
        const qty = settings.qty;
        const last = lastPriceRef.current;
        const oddLast = oddLastRef.current;
        const odd = market === 'S' && settings.lot === 'IntradayOdd';
        const view = orderAccountRef.current;
        const account: Account | undefined = view.active;
        modeRef.current = 'observe';
        armedDrawingSequenceRef.current = null;
        setMode('observe'); // one-shot
        if (m !== 'alert' && (view.missing || !account)) {
            notify({ kind: 'err', title: '圖表下單未送出', body: view.missing ? '圖表設定的固定帳號已不可用，請在下單設定重新選擇' : '沒有可用的下單帳號' });
            return;
        }
        // a pinned account must still be this chart's account when the
        // (optional) confirmation returns
        const isAccountCurrent = () => accountMatches(orderAccountRef.current.active, account);
        if (m === 'buy' || m === 'sell') {
            void sendPointOrderRef.current(c, m === 'buy' ? 'Buy' : 'Sell', price, settings, market, account as Account, isAccountCurrent);
            return;
        }
        // stop / take triggers — direction inferred from click vs last
        // alerts stay on the round-lot price; odd-lot stops/takes decide
        // their side from the odd-lot trade price they will fire on
        const ref = m !== 'alert' && odd ? oddLast
            : brokerCapabilities(knownServerInfo()).brokerExits && lastPriceCodeRef.current !== c.code ? null : last;
        if (ref === null) {
            notify({
                kind: 'err',
                title: '無法掛觸價單',
                body: m !== 'alert' && odd ? '等待零股行情：尚未收到盤中零股成交價' : '尚未收到即時成交價',
            });
            return;
        }
        const below = price <= ref;
        if (m === 'alert') {
            addTrigger({
                code: c.code,
                condition: below ? 'below' : 'above',
                price,
                action: 'Sell', // unused for alerts
                quantity: 0,
                kind: 'alert',
            });
            return;
        }
        // 停損停利只送現股：信用條件生效時不建立（按鈕已停用，這裡再擋一次）；
        // 外國標的權證觸發後的市價不會被接受，同樣不建立
        const exitBlock = (warrantMarketOrderBlock(c) ? WARRANT_FLASH_TEXT.chartForeign : null) ?? chartExitBlocked(settings, market);
        if (exitBlock) {
            notify({ kind: 'err', title: '無法掛觸價單', body: exitBlock });
            return;
        }
        if (brokerCapabilities(knownServerInfo()).brokerExits) {
            // 本機觸價引擎在富邦停用：改建立券商端條件單，不落到 addTrigger
            const block = brokerExitBlock(c, market, settings.lot, knownServerInfo());
            const plan = block ? { error: block } : planBrokerExit(m as 'stop' | 'take', market, price, ref);
            if ('error' in plan) {
                notify({ kind: 'err', title: '無法建立條件單', body: plan.error });
                return;
            }
            const info = knownServerInfo();
            // 盤別無法確定就留空讓使用者選，不默默當成日盤
            const known = [info?.session, (c as { market_session?: string }).market_session]
                .find((v): v is 'regular' | 'afterhours' => v === 'regular' || v === 'afterhours');
            const session = market === 'S' ? 'regular' : known ?? '';
            const draft: BrokerExitDraft = {
                kind: m as 'stop' | 'take', market, plan, price, quantity: qty,
                symbol: c.target_code || c.code, name: (c as { name?: string }).name,
                ...(account ? { account: { broker_id: account.broker_id, account_id: account.account_id } } : {}),
                session,
                ...(market === 'F' ? { deliveryDate: (c as { delivery_date?: string }).delivery_date } : {}),
            };
            if (!getExitNoConfirm()) { setExitDraft(draft); return; }
            const isCurrent = () => contractRef.current.code === c.code && isAccountCurrent() && getExitNoConfirm();
            void trySendBrokerExit(draft, {
                getLast: () => lastPriceCodeRef.current === c.code ? lastPriceRef.current : null,
                isCurrent,
            }).then(handled => { if (!handled && contractRef.current.code === c.code) setExitDraft(draft); });
            return;
        }
        const fields = chartTriggerFields(settings, market);
        const fixed = view.following ? undefined : { account };
        if (m === 'stop') {
            addTrigger({
                code: c.code,
                condition: below ? 'below' : 'above',
                price,
                action: below ? 'Sell' : 'Buy',
                quantity: qty,
                kind: 'stop',
                ...fields,
            }, c, fixed);
        } else {
            addTrigger({
                code: c.code,
                condition: below ? 'below' : 'above',
                price,
                action: below ? 'Buy' : 'Sell',
                quantity: qty,
                kind: 'take',
                ...fields,
            }, c, fixed);
        }
    };
}
