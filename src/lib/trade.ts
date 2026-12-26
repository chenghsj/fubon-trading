import { contractMarket } from './contract-market';
import { stockExitLegs } from './stock-exit-legs';
import { warrantExitBySharesProblem } from './warrant-rules';
import { canTrade } from './account-tradable';
import { checkOrder } from './order-rules';
import { prepareCreditOrder } from './credit-eligibility';
import { createAccountQuery } from './account-query';
import { remainingWorkingOrderQuantity } from './working-order-quantity';
import { getApiBase } from './runtime';
import { cancellationSummary } from './trade-mutations';
// src/lib/trade.ts — one-shot order helper + in-app notification channel

import { getAccountState } from './account-store';
import { trackActivity } from './activity';
import { accountConfirmLabel, requestOrderConfirm } from './order-confirm';
import { creditLabel, isOddLot, lotLabel, orderQtyUnit, type CreditLabel } from './odd-lot';
import { defaultOrderTypeFor, quickOrderNote } from './order-conditions';
import { classifyOrderError, orderNotSent, type OrderErrorKind } from './order-outcome';
import { fmtPrice } from './utils/format';
import { checkOrderAllowed, getRiskSettings } from './risk';
import { clickNoConfirmActive, withClickLock } from './click-no-confirm';
import { checkCloseConflict, mayHoldCloseQuantity } from './close-order-conflict';
import {
    cancelOrders,
    fetchTrades,
    placeFuturesOrder,
    placeStockOrder,
} from './shioaji';
import { getStreamStatus } from './stream';
import { getTradingMirrorFresh } from './trading-mirror-lease';
import { captureServerMode, knownServerInfo, SERVER_MODE_CHANGED_MESSAGE, type ServerModeGuard } from './server-info-store';
import type { ContractBase, ContractInfo } from './types/contract';
import type { Account } from './types/portfolio';
import {
    type Action,
    type StockOrderCond,
    type StockOrderLot,
    type FuturesOCType,
    type FuturesPriceType,
    type OrderType,
    type Trade,
} from './types/order';

export interface AppNotice {
    kind: 'ok' | 'err' | 'info';
    title: string;
    body: string;
}

const noticeListeners = new Set<(n: AppNotice) => void>();

export function onNotice(listener: (n: AppNotice) => void) {
    noticeListeners.add(listener);
    return () => {
        noticeListeners.delete(listener);
    };
}

// ---- persistent notice log (通知中心) ----

export interface LoggedNotice extends AppNotice {
    ts: number;
}

const LOG_LIMIT = 200;
let noticeLog: LoggedNotice[] = [];
const logListeners = new Set<() => void>();

// record without raising a toast (order events already toast elsewhere)
export function logNotice(n: AppNotice) {
    noticeLog = [...noticeLog.slice(-(LOG_LIMIT - 1)), { ...n, ts: Date.now() }];
    logListeners.forEach((l) => l());
}

export function subscribeNoticeLog(listener: () => void) {
    logListeners.add(listener);
    return () => {
        logListeners.delete(listener);
    };
}

export function getNoticeLog(): LoggedNotice[] {
    return noticeLog;
}

export function clearNoticeLog() {
    noticeLog = [];
    logListeners.forEach((l) => l());
}

export function notify(n: AppNotice) {
    logNotice(n);
    noticeListeners.forEach((l) => l(n));
}

function mutationNotStartedError(message: string): Error & {
    mutationNotStarted: true;
} {
    return Object.assign(new Error(message), {
        mutationNotStarted: true as const,
    });
}

export function isFuturesContract(contract: ContractBase): boolean {
    return contractMarket(contract.security_type) === 'F';
}

// price === null → market order (futures MKT/IOC, stocks MKT/IOC)
// hard safety net: never let an order through while the quote feed is not
// LIVE — a dead/reconnecting connection silently drops orders, and users
// (esp. with real money on the line) must not think a click went through
// when it didn't (issue #2). UI also disables the buttons; this backs it up.
export function assertTradingLive() {
    if (getStreamStatus() !== 'live' || !getTradingMirrorFresh()) {
        throw mutationNotStartedError(
            '行情非 LIVE 或主視窗交易狀態未連線，已暫停下單，請待連線恢復',
        );
    }
}

// 手動下單確認被取消 — 呼叫端的錯誤通知會顯示這個訊息
export class OrderConfirmCancelled extends Error {
    // 取消確認＝確定沒有送出
    readonly mutationNotStarted = true as const;
    constructor() {
        super('已取消下單');
        this.name = 'OrderConfirmCancelled';
    }
}

function orderUnit(contract: ContractBase, orderLot?: StockOrderLot): string {
    return orderQtyUnit(isFuturesContract(contract), orderLot);
}

/**
 * 委託從哪裡來。送單模組依此決定要不要跳人工確認
 * （docs/design/order-confirm-split.md）：
 * - `ticket`：下單面板、分倉、鋪單、整零價差等手動票券 → 依「下單確認」設定
 * - `point`：閃電點價／市價鈕、圖表點價買賣 → 同上；只有這一種適用富邦正式的
 *   「點價買賣免確認」（click-no-confirm）
 * - `closeout`：手動平倉、反手 → 依「下單確認」設定
 * - `system`：停損／停利／括號單、觸價單、鋪單跟隨補單等系統觸發 → 不跳確認
 *   （使用者可能不在場，彈窗＝錯過行情）；也用於外層已整批確認過的分腳
 * - `agent`：Agent 語意交易 → 核可走原生 agent-approval 視窗，不跳這裡的確認
 * 富邦正式或模式不明時，risk.ts 把「下單確認」強制為開。
 */
export type OrderSource = 'ticket' | 'point' | 'closeout' | 'system' | 'agent';

/** 富邦正式「點價買賣免確認」開著，且這筆是點價：不確認、改由點價鎖擋連點。 */
function skipsConfirmByClick(source: OrderSource): boolean {
    return source === 'point' && clickNoConfirmActive();
}

/** 這個來源的委託現在要不要跳人工確認。 */
export function orderNeedsConfirmation(source: OrderSource): boolean {
    if (source === 'system' || source === 'agent') return false;
    if (!getRiskSettings().confirmManualOrders) return false;
    return !skipsConfirmByClick(source);
}

type ConfirmPayload = Parameters<typeof requestOrderConfirm>[0];

/**
 * 非單筆送單的手動計畫（例如整零價差的執行、補單）：依來源決定是否跳確認。
 * 不需要確認或使用者按確認 → true；取消 → false。確認服務本身拒絕（例如
 * 已有待確認委託、確認期間模式變了）照原樣丟出 mutationNotStarted 錯誤。
 */
export async function confirmOrderPlan(
    source: OrderSource,
    request: ConfirmPayload,
    opts?: { serverMode?: ServerModeGuard },
): Promise<boolean> {
    if (!orderNeedsConfirmation(source)) return true;
    return requestOrderConfirm(request, opts?.serverMode ? { serverMode: opts.serverMode } : undefined);
}

const CREDIT_NOTE: Record<CreditLabel, string> = { 融資: '融資', 融券: '融券', 借券: '借券', 借券豁免: '借券豁免', 現沖: '現股當沖' };

export interface SubmitOrderOptions {
    /** 缺省 `ticket`（會依設定確認）。 */
    source?: OrderSource;
    /**
     * 明確的價別（下單面板）。有給時 orderType 對市價／範圍市價也照用
     * （缺省依價別：限價 ROD、市價 IOC），限價時 price 必須是有效價格。
     * 沒給時沿用點價語意：price === null 為市價（期貨可用 futuresPriceType 選 MKP），一律 IOC。
     */
    priceType?: FuturesPriceType;
    // 期貨市價單的價別：市價（缺省）或範圍市價 MKP；一律 IOC（priceType 沒給時）
    futuresPriceType?: 'MKT' | 'MKP';
    // 限價單的委託條件（圖表下單設定，#204）；缺省 ROD
    orderType?: OrderType;
    /** 只用於緊急平倉（conditional/flatten）：風控鎖時也要能出場。 */
    bypassRisk?: boolean;
    orderLot?: StockOrderLot;
    account?: Account;
    ocType?: FuturesOCType;
    agentCallId?: string;
    agentAuto?: boolean;
    // 呼叫端的帳戶仍是送單帳戶？確認期間改選帳戶就中止（閃電下單各視窗）
    isAccountCurrent?: () => boolean;
    // Runs once per order at dispatch, after confirmation/risk checks and
    // transport loading. Throwing refuses the order (nothing is sent).
    beforeSend?: () => void;
    // 待確認觸價單在人工確認視窗顯示持續更新的目前成交價。
    confirmLivePriceCode?: string;
    // 股票委託的 custom_field 標記（整零價差、鋪單用來對回自己送出的委託）
    customField?: string;
    // 讀下單回應的標頭（X-Shioaji-Instance，SDK 1.7.8+）
    onResponse?: (res: Response) => void;
    // 整批共用的伺服器模式閘門（外層一次確認、內層多筆送出）
    serverMode?: ServerModeGuard;
    // 股票信用條件：缺省／Cash＝現股
    orderCond?: StockOrderCond;
    // 現股當沖先賣：只在賣出時帶出；買進（回補）一律是現股買進
    daytradeShort?: boolean;
    // 確認之後、送出之前的非同步最後檢查（例如重新查可否融資券）；丟出錯誤就不送
    afterConfirm?: () => Promise<void>;
    // 確認視窗多顯示一句（例如閃電下單附自動停損停利，#216；分倉、鋪單說明）
    confirmNote?: string;
}

/** 一批委託中的一筆：價格與數量；帳戶缺省用整批的 account。 */
export interface OrderLeg {
    price: number | null;
    quantity: number;
    account?: Account;
}

export type OrderLegResult =
    | { index: number; leg: OrderLeg; account: Account; status: 'sent'; trade: Trade }
    | { index: number; leg: OrderLeg; account: Account; status: OrderErrorKind; error: unknown };

export interface SubmitBatchOptions extends Omit<SubmitOrderOptions, 'confirmLivePriceCode'> {
    /** 確認視窗的覆寫顯示（缺省依各筆自動組出價格區間與帳戶） */
    confirm?: { priceLabel?: string; accountLabel?: string };
    /** 風控單筆上限以整批合計檢查（一次鋪單＝一個下單動作）；每筆送出前仍各自再檢查 */
    riskTotal?: boolean;
    /**
     * 某筆失敗後：`stop`（缺省）停止後續；`continue` 繼續送下一筆（券商拒單），但結果
     * 不確定、風控擋下或送單閘門擋下（環境、帳戶、連線變了）一律停止。
     */
    onLegError?: 'stop' | 'continue';
    /** 每筆送出前（beforeSend 之後）再檢查；丟出錯誤＝這筆不送 */
    beforeLegSend?: (leg: OrderLeg, index: number) => void;
    /** 每筆有結果就回報（送出或失敗），例如立刻記下委託擁有者 */
    onLegResult?: (result: OrderLegResult) => void;
}

/** 送出前就擋下（環境、帳戶、連線、呼叫端檢查）：確定沒送出，整批停止 */
function gateRejectedError(message: string) {
    return Object.assign(mutationNotStartedError(message), { tradingGateRejected: true as const });
}

/** 風控擋下：確定沒送出 */
export function riskBlockedError(message: string) {
    return Object.assign(mutationNotStartedError(message), { riskBlocked: true as const });
}

/** 單筆送單：閃電、圖表點價、下單面板、觸價、括號單與平倉都走這裡。 */
export async function placeQuickOrder(
    contract: ContractBase,
    action: Action,
    price: number | null,
    quantity: number,
    opts?: SubmitOrderOptions,
): Promise<Trade> {
    const [result] = await submit(contract, action, [{ price, quantity }], opts ?? {}, true);
    // single: any failure was thrown above
    return (result as Extract<OrderLegResult, { status: 'sent' }>).trade;
}

/**
 * 一次確認、多筆送出（分倉、鋪單、零股拆單）。驗證、風控與確認在送出任何一筆
 * 之前完成，失敗就丟出（整批沒送）；開始送出後每筆的結果放在回傳陣列，
 * 依序對應實際嘗試的筆數（停止後的筆數不在陣列中）。
 */
export async function submitOrderBatch(
    contract: ContractBase,
    action: Action,
    legs: readonly OrderLeg[],
    opts: SubmitBatchOptions = {},
): Promise<OrderLegResult[]> {
    if (legs.length === 0) return [];
    return submit(contract, action, legs, opts, false);
}

function submit(
    contract: ContractBase,
    action: Action,
    legs: readonly OrderLeg[],
    opts: SubmitBatchOptions & { confirmLivePriceCode?: string },
    single: boolean,
): Promise<OrderLegResult[]> {
    const source = opts.source ?? 'ticket';
    if (skipsConfirmByClick(source)) {
        return withClickLock(() => runSubmission(contract, action, legs, opts, single, source, true));
    }
    return runSubmission(contract, action, legs, opts, single, source, false);
}

interface PreparedLeg {
    index: number;
    leg: OrderLeg;
    account: Account;
    priceType: FuturesPriceType;
    orderType: OrderType;
}

const sameAccount = (a: Account, b: Account) =>
    a.account_type === b.account_type && a.broker_id === b.broker_id && a.account_id === b.account_id;

function accountUsable(account: Account): boolean {
    return getAccountState().accounts.some(a => canTrade(a) && sameAccount(a, account));
}

async function runSubmission(
    contract: ContractBase,
    action: Action,
    legs: readonly OrderLeg[],
    opts: SubmitBatchOptions & { confirmLivePriceCode?: string },
    single: boolean,
    source: OrderSource,
    clickUnconfirmed: boolean,
): Promise<OrderLegResult[]> {
    const startedBase = getApiBase();
    // 伺服器模式代次：確認期間模擬重啟成正式（同一位址）也不送
    const sameServerMode = opts.serverMode ?? captureServerMode();
    const futures = isFuturesContract(contract);
    const selected = futures ? getAccountState().selectedFutures : getAccountState().selectedStock;
    assertTradingLive();
    const expectedAccountType = futures ? 'F' : 'S';
    const odd = !futures && isOddLot(opts.orderLot);
    // 信用條件：照下單面板現行規則在確認前就檢查，送單時 placeStockOrder 會再檢查一次
    const orderCond = opts.orderCond && opts.orderCond !== 'Cash' ? opts.orderCond : undefined;
    const daytradeShort = opts.daytradeShort === true && action === 'Sell';
    const explicit = opts.priceType;
    const prepared: PreparedLeg[] = legs.map((leg, index) => {
        let priceType: FuturesPriceType;
        let orderType: OrderType;
        if (explicit) {
            priceType = explicit;
            orderType = opts.orderType ?? defaultOrderTypeFor(explicit);
        } else {
            // 零股沒有市價單（#204）；需要立即成交的呼叫端自行帶漲跌停限價
            priceType = leg.price === null
                ? (futures && opts.futuresPriceType === 'MKP' ? 'MKP' : 'MKT')
                : 'LMT';
            orderType = leg.price === null ? 'IOC' : (opts.orderType ?? 'ROD');
        }
        // 下單規則（CONTEXT.md「下單規則」）：確認前就擋，送到券商前 placeStockOrder／
        // placeFuturesOrder 會再以同一套規則檢查一次
        const problem = checkOrder(contract, {
            action,
            priceType: !futures && opts.futuresPriceType === 'MKP' ? 'MKP' : priceType,
            price: priceType === 'LMT' ? leg.price : null,
            quantity: leg.quantity,
            orderType,
            ...(futures ? { ocType: opts.ocType ?? 'Auto' } : { orderLot: opts.orderLot ?? 'Common' }),
            ...(opts.orderCond ? { orderCond: opts.orderCond } : {}),
            // 買單帶當沖先賣是呼叫端的錯：交給規則拒絕，不默默拿掉
            daytradeShort: opts.daytradeShort === true,
        }, knownServerInfo());
        if (problem) throw mutationNotStartedError(problem.message);
        const account = leg.account ?? opts.account ?? selected ?? undefined;
        if (!account || !canTrade(account) || account.account_type !== expectedAccountType || !accountUsable(account)) {
            throw mutationNotStartedError('缺少有效且符合商品市場的下單帳戶，請重新選擇帳戶');
        }
        return { index, leg, account, priceType, orderType };
    });
    const credit = futures ? undefined : creditLabel(action, orderCond, daytradeShort);
    const riskLot = odd ? opts.orderLot : undefined;
    const riskCheck = (quantity: number) => {
        if (opts.bypassRisk) return;
        const blocked = checkOrderAllowed(quantity, riskLot);
        if (blocked) throw riskBlockedError(blocked);
    };
    if (opts.riskTotal) riskCheck(prepared.reduce((s, p) => s + p.leg.quantity, 0));
    else prepared.forEach(p => riskCheck(p.leg.quantity));
    // 可否融資券（所有送單入口共用）：融資買進／融券賣出先查 credit_enquire，確定
    // 是 0 才擋，查不到不擋（由券商端決定）；確認之後不用快取再查一次；送出前
    // 確認沒有跨日或換伺服器（現沖也要同一天）
    let creditGate: Awaited<ReturnType<typeof prepareCreditOrder>> | null = null;
    if (!futures && !odd && (orderCond || daytradeShort)) {
        try {
            creditGate = await prepareCreditOrder(contract, action, { cond: orderCond ?? 'Cash', daytradeShort });
        } catch (e) {
            throw mutationNotStartedError(e instanceof Error ? e.message : String(e));
        }
    }
    // 會掛著的平倉單可能讓已設定的富邦停損停利觸發時被拒：在確認視窗提醒。
    // 免確認的來源先查，有提醒（或查不到）才改開確認視窗
    const asks = orderNeedsConfirmation(source);
    const conflict = source === 'ticket' || source === 'point'
        ? closeConflictWarning(contract, action, prepared, { ocType: opts.ocType, orderCond, daytradeShort, odd, trustChart: !asks })
        : null;
    const confirmShown = asks || !!(await conflict);
    if (confirmShown) {
        // 開始時模式未知（冷啟動）：在按下確認的當下，以確認視窗顯示的模式為準
        const approved = await requestOrderConfirm(
            confirmPayload(contract, action, prepared, opts, credit, odd),
            { serverMode: sameServerMode, ...(conflict ? { warning: conflict } : {}) },
        );
        if (!approved) throw new OrderConfirmCancelled();
    }
    const gatesAfterConfirm = () => {
        assertTradingLive();
        if (getApiBase() !== startedBase) throw mutationNotStartedError('確認期間伺服器已切換，請重新確認');
        if (!sameServerMode()) throw mutationNotStartedError(SERVER_MODE_CHANGED_MESSAGE);
    };
    gatesAfterConfirm();
    // 確認後重查只在真的開過確認視窗時（觸價單、免確認點價不重複查）
    if (confirmShown && creditGate?.afterConfirm) {
        try {
            await creditGate.afterConfirm();
        } catch (e) {
            throw mutationNotStartedError(e instanceof Error ? e.message : String(e));
        }
        gatesAfterConfirm();
    }
    if (opts.afterConfirm) {
        try {
            await opts.afterConfirm();
        } catch (e) {
            throw mutationNotStartedError(e instanceof Error ? e.message : String(e));
        }
        gatesAfterConfirm();
    }
    if (opts.isAccountCurrent && !opts.isAccountCurrent()) throw mutationNotStartedError('確認期間帳戶已變更，請重新確認');
    if (prepared.some(p => !accountUsable(p.account))) throw mutationNotStartedError('帳戶已不可用，請重新確認');

    const results: OrderLegResult[] = [];
    for (const p of prepared) {
        try {
            // 第二筆起每筆送出前都重新核對；第一筆剛在上面核對過
            if (p.index > 0) {
                try {
                    gatesAfterConfirm();
                } catch (e) {
                    throw gateRejectedError(e instanceof Error ? e.message : String(e));
                }
                if (opts.isAccountCurrent && !opts.isAccountCurrent()) throw gateRejectedError('帳戶已變更，已停止後續委託');
                if (!accountUsable(p.account)) throw gateRejectedError('帳戶已不可用，已停止後續委託');
            }
            riskCheck(p.leg.quantity);
            const beforeDispatch = () => {
                if (!sameServerMode()) throw gateRejectedError(SERVER_MODE_CHANGED_MESSAGE);
                if (clickUnconfirmed && !clickNoConfirmActive()) throw gateRejectedError('點價買賣免確認已關閉或交易環境已變更，未送出');
                try {
                    creditGate?.check();
                    opts.beforeSend?.();
                    opts.beforeLegSend?.(p.leg, p.index);
                } catch (e) {
                    // refused by the caller before sending: nothing was sent
                    throw gateRejectedError(e instanceof Error ? e.message : String(e));
                }
            };
            // 整批：確認或前一筆等待回應期間呼叫端的狀態可能已變（例如換了商品）。
            // 每筆在進入傳輸層之前先跑一次呼叫端檢查，傳輸層送出前一刻還會再跑一次
            if (!single) beforeDispatch();
            trackActivity(
                '下單',
                `${contract.code} ${credit ?? ''}${action === 'Buy' ? '買' : '賣'} ${p.leg.quantity}${odd ? '股（零股）' : ''} @${p.priceType === 'LMT' ? p.leg.price : '市價'}`,
            );
            const trade = await sendOrder(contract, action, p, {
                orderLot: opts.orderLot,
                agentInitiated: source === 'agent',
                agentContext: opts.agentCallId ? { agentCallId: opts.agentCallId, agentAuto: opts.agentAuto } : undefined,
                ocType: opts.ocType,
                customField: opts.customField,
                onResponse: opts.onResponse,
                beforeDispatch,
                orderCond,
                daytradeShort,
            });
            const r: OrderLegResult = { index: p.index, leg: p.leg, account: p.account, status: 'sent', trade };
            results.push(r);
            opts.onLegResult?.(r);
        } catch (e) {
            if (single) throw e;
            const status = classifyOrderError(e);
            const r: OrderLegResult = { index: p.index, leg: p.leg, account: p.account, status, error: e };
            results.push(r);
            opts.onLegResult?.(r);
            const gate = (e as { tradingGateRejected?: boolean } | null)?.tradingGateRejected === true;
            // 送出期間風控擋下（例如風控鎖剛啟動）：後續各筆同樣會被擋，停止以免連發通知
            const risk = (e as { riskBlocked?: boolean } | null)?.riskBlocked === true;
            if (opts.onLegError !== 'continue' || status === 'unknown' || gate || risk) break;
        }
    }
    return results;
}

/** 依帳戶合計這批會掛著的平倉數量，查是否影響富邦停損停利；不適用時回傳 null（不查詢）。 */
function closeConflictWarning(
    contract: ContractBase,
    action: Action,
    prepared: readonly PreparedLeg[],
    o: { ocType?: FuturesOCType; orderCond?: StockOrderCond; daytradeShort: boolean; odd: boolean; trustChart: boolean },
): Promise<string | null> | null {
    const futures = isFuturesContract(contract);
    const byAccount = new Map<string, { account: Account; quantity: number }>();
    for (const p of prepared) {
        if (!mayHoldCloseQuantity(contract, { action, priceType: p.priceType, orderType: p.orderType, ...o })) continue;
        const key = `${p.account.broker_id}:${p.account.account_id}`;
        const entry = byAccount.get(key) ?? { account: p.account, quantity: 0 };
        entry.quantity += futures || o.odd ? p.leg.quantity : p.leg.quantity * 1000;
        byAccount.set(key, entry);
    }
    if (!byAccount.size) return null;
    const symbol = contract.target_code || contract.code;
    return Promise.all([...byAccount.values()].map(e => checkCloseConflict(e.account,
        { market: futures ? 'F' : 'S', symbol, side: action, quantity: e.quantity }, { trustChart: o.trustChart }),
    )).then(texts => [...new Set(texts.filter(Boolean))].join('\n') || null);
}

function confirmPayload(
    contract: ContractBase,
    action: Action,
    prepared: readonly PreparedLeg[],
    opts: SubmitBatchOptions & { confirmLivePriceCode?: string },
    credit: CreditLabel | undefined,
    odd: boolean,
): ConfirmPayload {
    const first = prepared[0]!;
    const market = first.priceType !== 'LMT';
    const note = [quickOrderNote({
        market,
        futures: isFuturesContract(contract),
        priceType: first.priceType,
        orderType: first.orderType,
        marketOrderType: opts.priceType ? first.orderType : undefined,
        octype: opts.ocType,
        credit: credit ? CREDIT_NOTE[credit] : undefined,
        oddLotLabel: odd ? lotLabel(opts.orderLot) : undefined,
    }), opts.confirmNote].filter(Boolean).join('・') || undefined;
    const prices = prepared.map(p => (p.priceType === 'LMT' ? p.leg.price : null));
    const samePrice = prices.every(p => p === prices[0]);
    const limits = prices.filter((p): p is number => p !== null);
    const accounts = prepared.map(p => p.account);
    const oneAccount = accounts.every(a => sameAccount(a, accounts[0]!));
    const quantity = prepared.reduce((s, p) => s + p.leg.quantity, 0);
    const priceLabel = opts.confirm?.priceLabel
        ?? (!samePrice && limits.length === prices.length
            ? `${fmtPrice(Math.min(...limits))} ～ ${fmtPrice(Math.max(...limits))} 限價`
            : undefined);
    const accountLabel = opts.confirm?.accountLabel
        ?? (oneAccount
            ? accountConfirmLabel(accounts[0]!)
            : `分倉 ${prepared.length} 戶：${prepared.map(p => `${accountConfirmLabel(p.account)}×${p.leg.quantity}`).join('、')}`);
    return {
        code: contract.code,
        name: (contract as Partial<ContractInfo>).name,
        action,
        price: samePrice ? prices[0]! : null,
        ...(priceLabel ? { priceLabel } : {}),
        quantity,
        unit: orderUnit(contract, opts.orderLot),
        // 顯示實際送單的帳戶（閃電下單各視窗可與主畫面選擇不同）
        accountLabel,
        note,
        ...(prepared.length === 1 && opts.confirmLivePriceCode ? { livePriceCode: opts.confirmLivePriceCode } : {}),
        ...(credit ? { credit } : {}),
    };
}

async function sendOrder(
    contract: ContractBase,
    action: Action,
    p: PreparedLeg,
    o: {
        orderLot?: StockOrderLot;
        agentInitiated: boolean;
        agentContext?: { agentCallId?: string; agentAuto?: boolean };
        ocType?: FuturesOCType;
        customField?: string;
        onResponse?: (res: Response) => void;
        beforeDispatch: () => void;
        orderCond?: StockOrderCond;
        daytradeShort?: boolean;
    },
): Promise<Trade> {
    if (contract.security_type === 'IND') {
        throw new Error('指數商品僅提供行情，不可下單');
    }
    const market = p.priceType !== 'LMT';
    const price = market ? 0 : (p.leg.price ?? 0);
    const transport = { agentInitiated: o.agentInitiated, ...o.agentContext, beforeDispatch: o.beforeDispatch };
    return isFuturesContract(contract)
        ? placeFuturesOrder(contract, {
              action,
              price,
              quantity: p.leg.quantity,
              price_type: p.priceType,
              order_type: p.orderType,
              octype: o.ocType ?? 'Auto',
              ...(o.customField ? { custom_field: o.customField } : {}),
          }, p.account, transport)
        : placeStockOrder(contract, {
              action,
              price,
              quantity: p.leg.quantity,
              price_type: p.priceType as 'LMT' | 'MKT',
              order_type: p.orderType,
              order_lot: o.orderLot ?? 'Common',
              ...(o.orderCond ? { order_cond: o.orderCond } : {}),
              ...(o.daytradeShort ? { daytrade_short: true } : {}),
              ...(o.customField ? { custom_field: o.customField } : {}),
          }, p.account, { ...transport, ...(o.onResponse ? { onResponse: o.onResponse } : {}) });
}

// close/flip a stock position counted in SHARES: whole lots go out as a
// market Common order (張); the odd remainder as an IntradayOdd LIMIT at
// the price limit (盤中零股 only accepts LMT — the limit price acts as a
// marketable order)
export async function placeStockExitByShares(
    contract: ContractBase & { limit_up?: number; limit_down?: number },
    action: Action,
    shares: number,
    account?: Account,
    opts?: { isAccountCurrent?: () => boolean; beforeSend?: () => void },
): Promise<Trade[]> {
    const capturedAccount = account ?? getAccountState().selectedStock ?? undefined;
    const base = getApiBase();
    // 一次確認、兩腳送出：整批用同一個伺服器模式閘門，任一腳之前變了就不送
    const serverMode = captureServerMode();
    assertTradingLive();
    if (!capturedAccount || capturedAccount.account_type !== 'S') throw mutationNotStartedError('缺少股票平倉帳戶');
    if (contractMarket(contract.security_type) !== 'S') throw mutationNotStartedError('股票股數平倉僅支援股票');
    const legs = stockExitLegs(contract, action, shares);
    if ('problem' in legs) throw mutationNotStartedError(legs.problem);
    const { lots, odd, oddLimit: limitPrice } = legs;
    const warrantProblem = warrantExitBySharesProblem(contract, shares);
    if (warrantProblem) throw mutationNotStartedError(`${warrantProblem}，尚未送出任何分單`);
    if (odd && limitPrice === null) throw mutationNotStartedError('零股需要有效漲跌停價，尚未送出任何分單');
    // 拆單前先做一次合併的平倉確認（整張市價＋零股限價兩腳只問一次，
    // 內層兩腳已確認過，以 source:'system' 送出免得連問兩次）
    if (orderNeedsConfirmation('closeout')) {
        const approved = await requestOrderConfirm({
            code: contract.code,
            name: (contract as Partial<ContractInfo>).name,
            action,
            price: null,
            quantity: shares,
            unit: orderUnit(contract, 'IntradayOdd'),
            accountLabel: accountConfirmLabel(capturedAccount),
            note: lots > 0 && odd > 0 ? `拆為 ${lots} 張市價＋${odd} 股盤中零股限價` : undefined,
        }, { serverMode });
        if (!approved) throw new OrderConfirmCancelled();
    }
    assertTradingLive();
    if (getApiBase() !== base) throw mutationNotStartedError('確認期間伺服器已切換');
    if (!serverMode()) throw mutationNotStartedError(SERVER_MODE_CHANGED_MESSAGE);
    if (opts?.isAccountCurrent && !opts.isAccountCurrent()) throw mutationNotStartedError('確認期間帳戶已變更，請重新確認');
    const out: Trade[] = [];
    if (lots > 0) {
        out.push(
            await placeQuickOrder(contract, action, null, lots, {
                source: 'system',
                account: capturedAccount,
                isAccountCurrent: opts?.isAccountCurrent,
                beforeSend: opts?.beforeSend,
                serverMode,
            }),
        );
    }
    if (odd > 0) {
        if (getApiBase() !== base) {
            if (out.length === 0) throw mutationNotStartedError('伺服器已切換，尚未送出任何分單');
            throw new Error('伺服器已切換；整張分單已送出，零股分單未送出');
        }
        if (out.length > 0 && !serverMode()) throw new Error('確認後伺服器或模式已變更：整張分單已送出，零股分單未送出，請核對委託');
        if (!limitPrice) {
            throw new Error('零股需要漲跌停價作為限價，無法取得');
        }
        try {
            out.push(
                await placeQuickOrder(contract, action, limitPrice, odd, {
                    orderLot: 'IntradayOdd',
                    source: 'system',
                    account: capturedAccount,
                    isAccountCurrent: opts?.isAccountCurrent,
                    beforeSend: opts?.beforeSend,
                    serverMode,
                }),
            );
        } catch (e) {
            // 整張那一腳已送出：這筆不能報成「沒有送出」
            if (out.length > 0) {
                const msg = e instanceof Error ? e.message : String(e);
                // 只有確定沒送出（mutationNotStarted）才說未送出；否則結果未知
                // 整張已送出：整筆一律是「結果不確定」，明確標記，不讓訊息裡夾帶的
                // 原始錯誤文字（例如 NotConnected）被誤判成確定沒送出
                throw Object.assign(new Error(orderNotSent(e)
                    // mutationNotStarted 也包含券商立即回 Failed（已送達但未成立）
                    ? `整張分單已送出，零股分單未成立（未送出或被券商拒絕）：${msg}`
                    : `整張分單已送出，零股分單結果未知，請核對委託，勿直接重送：${msg}`), { mutationOutcomeUnknown: true as const });
            }
            throw e;
        }
    }
    return out;
}

// cancel every working order across stock + futures accounts
export async function cancelAllOrders(): Promise<number> {
    trackActivity('全刪委託');
    const query = createAccountQuery();
    // 與 tradesPoll 同款帳戶 fan-out（issue #19）— dock 看得到的委託，
    // 全刪就必須刪得到；只查選中帳戶會靜默漏掉其他帳戶的掛單，通知
    // 卻顯示 N/N 像是全刪完
    const tradable = getAccountState().accounts.filter(
        (a) => canTrade(a) && (a.account_type === 'S' || a.account_type === 'F'),
    );
    if (!tradable.length) throw new Error('尚未取得可查詢帳戶；未執行全部刪單');
    // Rare, safety-critical: always the authoritative update_status read
    // (refresh:true), never the sidecar cache (ADR 0003).
    const fetches = tradable.map(a => query.read(a.account_type as 'S' | 'F', a,
        current => fetchTrades(current.account_type as 'S' | 'F', current, { refresh: true })));
    const rs = await Promise.allSettled(fetches);
    query.assertCurrent();
    const failedAccounts = rs.filter(r => r.status === 'rejected').length;
    const merged = rs.flatMap((r) =>
        r.status === 'fulfilled' ? r.value : [],
    );
    // server 可能每呼叫回整份快取 — 以委託 id 去重，空 id 不合併
    const seen = new Set<string>();
    const all: Trade[] = [];
    for (const t of merged) {
        const k = t.order.id;
        if (k && seen.has(k)) continue;
        if (k) seen.add(k);
        all.push(t);
    }
    const working = all.filter((t) =>
        remainingWorkingOrderQuantity(t) > 0,
    );
    const results = await cancelOrders(working.map((t) => t.order.id));
    const summary = cancellationSummary(results);
    const ok = results.filter(r => r.status === 'fulfilled' && r.value.status.status === 'Cancelled').length;
    notify({
        kind: failedAccounts ? 'err' : summary.kind,
        title: '🚨 全部刪單',
        body: `${summary.body}${failedAccounts ? ` ${failedAccounts} 個帳戶委託查詢失敗，該範圍未執行刪單。` : ''}`,
    });
    return ok;
}
