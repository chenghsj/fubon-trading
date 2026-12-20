// K 線圖的下單設定（#204）：每張圖自己一組（每市場一份）、信用條件檢查、
// 下單帳號，以及點價買賣的送單函式。圖表元件只拿結果去畫工具列與處理點擊。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChartOrderAccountView } from '../components/chart-order-popover';
import { ensureAccounts, useAccounts } from '../lib/account-store';
import { canTrade } from '../lib/account-tradable';
import {
    chartActionCredit,
    chartCreditTag,
    chartEffective,
    chartExitBlocked,
    chartPlaceOptions,
    loadChartOrderDefault,
    normalizeChartOrder,
    saveChartOrderDefault,
    warrantChartOrder,
    type ChartOrderMarket,
    type ChartOrderPanelState,
    type ChartOrderSettings,
} from '../lib/chart-order-settings';
import { contractMarket, isWarrantContract } from '../lib/contract-market';
import { creditEnquireCond, creditSideBlocks, creditStatus, useCreditEnquire, type CreditCheck } from '../lib/credit-eligibility';
import { resolveFlashAccount } from '../lib/flash-account';
import { flashAccountLabels } from '../lib/flash-display';
import { quickOrderNote } from '../lib/order-conditions';
import { loadOrderLotPreference, saveOrderLotPreference, QUICK_ORDER_LOTS } from '../lib/order-lot-preference';
import { reportOrderError } from '../lib/order-outcome';
import { orderStatusWithNumber } from '../lib/order-status-label';
import { usePrivacyMode } from '../lib/privacy';
import { captureServerMode } from '../lib/server-info-store';
import { notify, placeQuickOrder } from '../lib/trade';
import type { ContractBase } from '../lib/types/contract';
import type { Account } from '../lib/types/portfolio';
import { fmtPrice } from '../lib/utils/format';
import { WARRANT_FLASH_TEXT, warrantMarketOrderBlock } from '../lib/warrant-rules';
import { ORDER_CONTEXT_CHANGED_MESSAGE, useOrderContext } from './use-order-context';

export type SendPointOrder = (
    c: ContractBase, action: 'Buy' | 'Sell', price: number, settings: ChartOrderSettings, market: ChartOrderMarket,
    account: Account, isAccountCurrent: () => boolean,
) => Promise<void>;

export function useChartOrderSettings({
    contract,
    orderSettings: orderSettingsProp,
    onOrderSettingsChange,
}: {
    contract: ContractBase;
    // 有 onOrderSettingsChange（主視窗 block）時跟版面一起存；沒有時（彈出視窗）只在元件內
    orderSettings?: ChartOrderPanelState;
    onOrderSettingsChange?: (next: ChartOrderPanelState) => void;
}) {
    // 圖表下單設定（#204）：每張圖自己一組（每市場一份），缺省取「設為預設」
    const orderMarket: ChartOrderMarket | null = contractMarket(contract.security_type);
    const warrant = isWarrantContract(contract);
    // 外國標的權證：K 線圖停損／停利觸發後是市價，交易所不收 → 按鈕停用並寫原因
    const warrantExitBlock = warrantMarketOrderBlock(contract) ? WARRANT_FLASH_TEXT.chartForeign : null;
    const [localOrder, setLocalOrder] = useState<ChartOrderPanelState>(() => orderSettingsProp ?? {});
    const panelOrder = onOrderSettingsChange ? (orderSettingsProp ?? {}) : localOrder;
    // 沒有自訂過的市場用「設為預設」的值 — 圖表建立時就對股票與期貨兩種
    // 市場各取一份快照，之後別的圖按「設為預設」不會改到這張圖（包括它之後
    // 才切到的市場）；這張圖自己的「設為預設」才更新快照（#204）
    const defaultSnapshot = useRef<Record<ChartOrderMarket, ChartOrderSettings> | null>(null);
    defaultSnapshot.current ??= { S: loadChartOrderDefault('S'), F: loadChartOrderDefault('F') };
    const defaultFor = (m: ChartOrderMarket) => defaultSnapshot.current![m];
    const savedOrder = panelOrder[orderMarket ?? 'S'];
    const marketSettings: ChartOrderSettings = useMemo(() => {
        const m = orderMarket ?? 'S';
        return savedOrder ? normalizeChartOrder(savedOrder, m) : defaultFor(m);
        // defaultFor reads a per-chart snapshot, stable for the chart's lifetime
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [savedOrder, orderMarket]);
    const lotPreferences = useRef(new Map<string, ChartOrderSettings['lot']>());
    const stockSettingsFor = (initial: boolean, previous?: ChartOrderSettings) => {
        const lot = lotPreferences.current.get(contract.code) ?? loadOrderLotPreference(
            'chart', contract, QUICK_ORDER_LOTS, initial ? marketSettings.lot : defaultFor('S').lot,
        );
        // 換商品不沿用上一檔的單位；股數不能成為張數，零股換檔也歸 1。
        const reset = lot !== marketSettings.lot || (previous && (previous.lot !== lot || previous.lot === 'IntradayOdd'));
        return normalizeChartOrder({ ...marketSettings, lot, ...(reset ? { qty: 1 } : {}) }, 'S');
    };
    const [stockOrder, setStockOrder] = useState(() => ({
        code: contract.code, source: savedOrder,
        settings: orderMarket === 'S' ? stockSettingsFor(true) : marketSettings,
    }));
    // 在 render 中先套用新商品，確保行情訂閱與送單 ref 不會短暫使用舊單位。
    if (orderMarket === 'S' && stockOrder.code !== contract.code) {
        setStockOrder({ code: contract.code, source: savedOrder, settings: stockSettingsFor(false, stockOrder.settings) });
    } else if (orderMarket === 'S' && stockOrder.source !== savedOrder) {
        // 父元件更新帳戶／委託或重建設定物件時，仍以本商品單位解讀數量。
        const previousSource = normalizeChartOrder(stockOrder.source ?? defaultFor('S'), 'S');
        const lot = stockOrder.settings.lot;
        const qty = marketSettings.lot !== lot ? 1
            : marketSettings.qty === previousSource.qty ? stockOrder.settings.qty : marketSettings.qty;
        setStockOrder({ ...stockOrder, source: savedOrder, settings: normalizeChartOrder({ ...marketSettings, lot, qty }, 'S') });
    }
    const orderSettings = orderMarket === 'S'
        ? (warrant ? warrantChartOrder(stockOrder.settings) : stockOrder.settings)
        : marketSettings;
    const setOrderSettings = (next: ChartOrderSettings) => {
        if (!orderMarket) return;
        const settings = normalizeChartOrder({ ...next, ...(next.lot !== orderSettings.lot ? { qty: 1 } : {}) }, orderMarket);
        if (orderMarket === 'S') {
            lotPreferences.current.set(contract.code, settings.lot);
            saveOrderLotPreference('chart', contract, settings.lot);
            setStockOrder({ code: contract.code, source: savedOrder, settings });
        }
        const value = { ...panelOrder, [orderMarket]: settings };
        if (onOrderSettingsChange) onOrderSettingsChange(value);
        else setLocalOrder(value);
    };
    // 「設為預設」：存成新圖的預設，並更新這張圖自己的快照
    const saveAsDefault = () => {
        if (!orderMarket) return;
        saveChartOrderDefault(orderMarket, orderSettings);
        defaultSnapshot.current![orderMarket] = orderSettings;
    };
    const orderSettingsRef = useRef(orderSettings);
    orderSettingsRef.current = orderSettings;
    // 點下去實際套用的條件（零股只用 ROD＋現股；設定保留，切回整股恢復）
    const orderEff = chartEffective(orderSettings, orderMarket ?? 'S');
    const creditApplies = orderMarket === 'S' && orderSettings.lot === 'Common';
    // 可否融資券：與閃電共用（只在融資／融券時查，當日快取；確定是 0 才擋，查詢失敗不擋）
    const creditCond = creditApplies ? creditEnquireCond(orderEff.credit) : null;
    const creditEnquiry = useCreditEnquire(contract, creditCond !== null);
    const creditCheck: CreditCheck = creditCond === null ? 'ok'
        : creditEnquiry.loading ? 'loading' : creditEnquiry.failed ? 'unknown' : creditStatus(creditEnquiry.row, creditCond);
    const creditSides = creditSideBlocks(contract as { code: string; day_trade?: string }, orderEff.credit, creditCheck);
    const exitBlocked = orderMarket ? chartExitBlocked(orderSettings, orderMarket) : null;
    const creditTagText = chartCreditTag(orderEff.credit);
    // 設定面板信用列下的一句話（同閃電的提示）
    const creditStatusNote: { text: string; bad: boolean } | undefined = !creditApplies || !creditTagText ? undefined
        : creditSides.creditBlocked || creditSides.dayTradeBlocked ? { text: (creditSides.creditBlocked ?? creditSides.dayTradeBlocked)!, bad: true }
            : creditCheck === 'unknown' ? { text: '無法確認可否融資券（不擋單，由券商端決定）', bad: false }
                : creditCheck === 'loading' ? { text: '確認可否融資券中…', bad: false }
                    : creditSides.sellOnly ? { text: `${creditTagText}：只能點價賣（${creditTagText}賣出）；點價買停用`, bad: false }
                        : undefined;
    // 送單時的固定規則（融券不能買、不可當沖）；可否融資券在點擊時重新查詢
    const creditRuleRef = useRef(creditSides.rule);
    creditRuleRef.current = creditSides.rule;
    // 委託條件的鍵：換信用、當沖、效期、倉別、單位任何一項都算換條件
    const conditionKey = `${orderSettings.lot}:${orderEff.credit.cond}:${orderEff.credit.daytradeShort ? 'dt' : ''}:${orderEff.orderType}:${orderEff.octype ?? ''}`;
    // 確認視窗開著時條件改變（換回來也一樣）：那筆不送（同閃電）
    const captureContext = useOrderContext(contract, conditionKey);
    // 帳號：沒固定就跟隨主畫面；固定的帳號不可用時絕不改用別的帳號
    const accountState = useAccounts();
    const privacy = usePrivacyMode();
    useEffect(ensureAccounts, []);
    const orderAccountView: ChartOrderAccountView = useMemo(() => {
        const m = orderMarket ?? 'S';
        const eligible = accountState.accounts.filter(a => canTrade(a) && a.account_type === m);
        const global = m === 'S' ? accountState.selectedStock : accountState.selectedFutures;
        const resolved = resolveFlashAccount(accountState.accounts, m, orderSettings.accountKey, global, true);
        const labels = flashAccountLabels(eligible, privacy);
        return { eligible, active: resolved.account, following: resolved.following, missing: resolved.missing, ...labels };
    }, [accountState, orderMarket, orderSettings.accountKey, privacy]);
    const orderAccountRef = useRef(orderAccountView);
    orderAccountRef.current = orderAccountView;
    // 點價買賣（一次性）：條件取點下去當下的設定；信用檢查、確認後重查、送出前
    // 檢查都沿用閃電的共用函式（credit-eligibility／placeQuickOrder）
    const sendPointOrder: SendPointOrder = async (c, action, price, settings, market, account, isAccountCurrent) => {
        const isContextCurrent = captureContext();
        const qty = settings.qty;
        const odd = market === 'S' && settings.lot === 'IntradayOdd';
        const eff = chartEffective(settings, market);
        const creditOn = market === 'S' && !odd;
        const label = creditOn ? chartActionCredit(eff.credit, action) : '';
        try {
            // 不能用的一邊不送（不會改成現股）
            const ruleBlock = creditOn ? creditRuleRef.current[action] : null;
            if (ruleBlock) throw new Error(ruleBlock);
            // 伺服器模式在點下去的當下（任何等待之前）就固定
            const serverMode = captureServerMode();
            // 可否融資券由送單流程查（所有入口共用）
            const trade = await placeQuickOrder(c, action, price, qty, {
                ...chartPlaceOptions(settings, market, action), source: 'point', account, isAccountCurrent, serverMode,
                beforeSend: () => {
                    if (!isContextCurrent()) throw new Error(ORDER_CONTEXT_CHANGED_MESSAGE);
                    // 確認期間合約更新（例如變成不可當沖）：照目前的規則再看一次
                    const nowBlocked = creditOn ? creditRuleRef.current[action] : null;
                    if (nowBlocked) throw new Error(nowBlocked);
                    if (!isAccountCurrent()) throw new Error('帳戶已變更，已停止後續下單');
                },
            });
            const conditions = quickOrderNote({ market: false, futures: market === 'F', orderType: eff.orderType, octype: eff.octype });
            notify({
                kind: 'ok',
                title: `📈 圖表${label}${action === 'Buy' ? '買進' : '賣出'}已送出`,
                body: `${c.code} ${qty}${odd ? ' 股（零股）' : ''} @ ${fmtPrice(price)}${conditions ? ` · ${conditions}` : ''}（${orderStatusWithNumber(trade)}）`,
            });
        } catch (e) {
            reportOrderError('圖表下單', e, notify);
        }
    };
    const sendPointOrderRef = useRef(sendPointOrder);
    sendPointOrderRef.current = sendPointOrder;

    return {
        orderMarket, warrant, warrantExitBlock,
        orderSettings, setOrderSettings, saveAsDefault, orderSettingsRef,
        creditApplies, creditSides, exitBlocked, creditStatusNote, conditionKey,
        orderAccountView, orderAccountRef, sendPointOrderRef,
    };
}

export type ChartOrderState = ReturnType<typeof useChartOrderSettings>;
