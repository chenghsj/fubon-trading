// src/lib/position-close.ts — 平倉／反手 of one account × tradable contract
// (CONTEXT.md「平倉」). Every caller that closes one position goes through
// closePosition(): the 閃電 panel and the dock's 平／反／批次平倉. 全平並取消
// (conditional/flatten) is a different thing and does not use it.
//
// The order of a close, always the same:
//   1. check the position and the account (nothing touched yet);
//   2. take the account + contract's 平倉 lock (also across windows);
//   2b. Fubon: refuse while a broker 條件單 on the product may still fire —
//      it would close the position again and open the other side;
//   3. end the position's 停損停利 — while any exit is out or unknown, or an
//      end is not confirmed, nothing is sent (#216: never two exits);
//   4. send the close (stocks: whole lots at market + odd shares at the limit;
//      futures over the server's 單筆上限: one order per chunk, in turn, and
//      no further chunk once one fails);
//   5. futures: once the close is final, put the protection back for what is
//      still held on the original side; stocks: only warn (a sell trigger
//      without the shares could open a short).
// closePosition() resolves once the send's outcome is known; step 5 runs on
// while the lock is held and reports by itself. The broker and the engines
// are reached only through ClosePorts (loaded on first use).

import { orderNotSent } from './order-outcome';
import { canTrade } from './account-tradable';
import { contractMarket } from './contract-market';
import { restoreAfterUnfilledClose, restoreTriggers, warnIfStillHeld, withFlattenLock, type CloseState, type RestoreLeg } from './flash-flatten-restore';
import type { ProtectionScope, ProtectionSnapshot } from './flash-trigger';
import { secretMoney } from './privacy';
import { knownServerInfo } from './server-info-store';
import type { NewTrigger } from './trigger-engine';
import type { ContractBase } from './types/contract';
import type { Trade } from './types/order';
import type { Account } from './types/portfolio';
import { warrantExitBySharesProblem } from './warrant-rules';
import { fmtStockLots } from './utils/format';

export type CloseMode = 'close' | 'reverse';

export interface PositionToClose {
    /** the position's own account (never inferred from the selected one) */
    account: Account | null | undefined;
    /** the tradable contract (TXFR1 resolves to TXFJ6 via target_code) */
    contract: ContractBase & { limit_up?: number; limit_down?: number };
    /** signed held quantity: futures in 口, stocks in shares */
    net: number;
    /** stocks: the trading condition; only 現股 (Cash) is closed here */
    cond?: string | null;
}

export interface CloseGuard {
    /** the caller's account is still the one the close was for */
    isAccountCurrent?: () => boolean;
    /** last check right before each order goes out; throwing sends nothing */
    beforeSend?: () => void;
}

export interface Notice { kind: 'ok' | 'err' | 'info'; title: string; body: string }

export interface StopResult { stopped: number; blocked: string[]; failed: string[]; restore: ProtectionSnapshot[]; env?: string }

/** Everything a close reaches outside itself. Production: the App's engines
 * and broker; tests: in-memory fakes. */
export interface ClosePorts {
    /** broker 條件單 (Fubon 停損停利) on these products that may still fire; [] when the broker keeps none */
    brokerConditions(account: Account, codes: readonly string[]): Promise<{ guid: string; status: string }[]>;
    /** the server's 單筆數量上限 (futures, in 口); null when it has none or it is unknown */
    maxOrderQuantity?(): number | null;
    stopProtections(scope: Omit<ProtectionScope, 'env'>): Promise<StopResult>;
    restoreProtection(legs: NewTrigger[], contract: ContractBase, account: Account): Promise<boolean>;
    readHeld(account: Account, codes: readonly string[]): Promise<number>;
    readClose(account: Account, orderId: string): Promise<CloseState | null>;
    lastPrice(code: string): Promise<number | null>;
    envIs(env: string | undefined): Promise<boolean>;
    sendFutures(contract: ContractBase, action: 'Buy' | 'Sell', quantity: number,
        opts: { account: Account; ocType: 'Cover' | 'Auto'; /** already confirmed as a whole (chunked) */ confirmed?: boolean } & CloseGuard): Promise<Trade>;
    /** one confirmation for a chunked close (the whole quantity); throws OrderConfirmCancelled when declined */
    confirmChunked?(contract: ContractBase, action: 'Buy' | 'Sell', quantity: number, chunks: number[], account: Account): Promise<void>;
    sendStockShares(contract: PositionToClose['contract'], action: 'Buy' | 'Sell', shares: number, account: Account, guard: CloseGuard): Promise<Trade[]>;
    withLock(key: string, fn: () => Promise<void>): Promise<boolean>;
    canTrade(account: Account): boolean;
    /** reports of the background restore watch (after closePosition resolved) */
    notify(n: Notice): void;
    reconcile(): void;
    sleep?: (ms: number) => Promise<void>;
    delays?: readonly number[];
}

/** The protections ended before the send. */
export interface EndedProtections { count: number; lots: number; shares: number }

export type CloseOutcome =
    /** the close went out; the restore watch (if any) runs on */
    | { kind: 'sent'; mode: CloseMode; code: string; action: 'Buy' | 'Sell'; quantity: number; stock: boolean; ended: EndedProtections; watch: 'restore' | 'warn' | 'none';
        /** futures over the 單筆上限: the quantities sent, one order each */
        chunks?: number[] }
    /** refused before anything was sent (position, account, protections, lock) */
    | { kind: 'refused'; mode: CloseMode; code: string; reason: string; ended?: number }
    /** certainly not sent (confirmation cancelled, server mode changed, broker refused at once) */
    | { kind: 'notSent'; mode: CloseMode; code: string; reason: string; accountChanged: boolean; protections: 'restoring' | 'unprotected' | 'none' }
    /** may have gone out, partly or wholly: check orders, never resend */
    | { kind: 'unknown'; mode: CloseMode; code: string; reason: string; protections: 'unprotected' | 'none' };

const ACCOUNT_CHANGED = '確認期間帳戶已變更，請重新確認';

function unprotectedNotice(mode: CloseMode, code: string, why: string, prefix = ''): Notice {
    const verb = mode === 'reverse' ? '反手' : '平倉';
    return { kind: 'err', title: `${prefix}停損停利已取消（未受保護）`,
        body: `${code}：${why}，${verb}前取消的停損停利沒有恢復。請到委託與持倉確認，必要時自行設定停損停利` };
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The lock key: account + tradable contract (an alias panel and a direct one share it). */
export function closeLockKey(account: Pick<Account, 'account_type' | 'broker_id' | 'account_id'>, contract: Pick<ContractBase, 'code' | 'target_code'>): string {
    return `${account.account_type}:${account.broker_id}:${account.account_id}:${contract.target_code || contract.code}`;
}

/** Why this position cannot be closed here; null: it can. Touches nothing. */
export function closeProblem(p: PositionToClose, mode: CloseMode, isTradable: (a: Account) => boolean = canTrade): string | null {
    const a = p.account;
    if (!a || !isTradable(a) || !a.broker_id || !a.account_id || !['S', 'F'].includes(a.account_type)) return '持倉帳戶歸屬不明，未送出委託';
    const market = contractMarket(p.contract.security_type);
    if (market !== a.account_type) return '商品與持倉帳戶市場不符，未送出委託';
    if (!Number.isSafeInteger(p.net) || p.net === 0) return '持倉數量或方向不明，未送出委託';
    if (market === 'S') {
        if (mode === 'reverse' || p.cond !== 'Cash') return '股票反手或信用持倉請分開確認交易條件，未送出委託';
        const warrant = warrantExitBySharesProblem(p.contract, Math.abs(p.net));
        if (warrant) return `${warrant}；停損停利維持不變`;
    }
    return null;
}

export const defaultClosePorts: ClosePorts = {
    maxOrderQuantity() {
        const max = (knownServerInfo() as { max_order_quantity?: unknown } | null)?.max_order_quantity;
        return typeof max === 'number' && Number.isSafeInteger(max) && max > 0 ? max : null;
    },
    async brokerConditions(account, codes) {
        const [{ knownServerInfo }, { brokerCapabilities }] = await Promise.all([import('./server-info-store'), import('./broker-capabilities')]);
        const caps = brokerCapabilities(knownServerInfo());
        if (!caps.brokerExits || !caps.brokerWrites) return [];
        const { fetchExitConditions } = await import('./shioaji');
        return (await fetchExitConditions(account, codes)).conditions;
    },
    async stopProtections(scope) { return (await import('./flash-conditional')).flashStopProtections(scope); },
    async restoreProtection(legs, contract, account) { return (await import('./flash-conditional')).flashRestoreProtection(legs, contract, account); },
    async readHeld(account, codes) { return (await import('./flash-conditional')).flashReadHeld(account, codes, false); },
    async readClose(account, orderId) { return (await import('./flash-conditional')).flashReadClose(account, orderId); },
    async lastPrice(code) { return (await import('./flash-conditional')).flashLastPrice(code); },
    async envIs(env) { return (await import('./flash-conditional')).flashEnvIs(env); },
    async confirmChunked(contract, action, quantity, chunks, account) {
        const { confirmOrderPlan, OrderConfirmCancelled } = await import('./trade');
        const { accountConfirmLabel } = await import('./order-confirm');
        const approved = await confirmOrderPlan('closeout', {
            code: contract.code, name: (contract as { name?: string }).name, action, price: null, quantity, unit: '口',
            accountLabel: accountConfirmLabel(account), note: `超過單筆上限，拆為 ${chunks.length} 筆市價（${chunks.join('、')} 口）`,
        });
        if (!approved) throw new OrderConfirmCancelled();
    },
    sendFutures: async (contract, action, quantity, o) => (await import('./trade')).placeQuickOrder(contract, action, null, quantity,
        { source: o.confirmed ? 'system' : 'closeout', account: o.account, ocType: o.ocType,
            ...(o.isAccountCurrent ? { isAccountCurrent: o.isAccountCurrent } : {}), ...(o.beforeSend ? { beforeSend: o.beforeSend } : {}) }),
    async sendStockShares(contract, action, shares, account, guard) {
        const { placeStockExitByShares } = await import('./trade');
        return guard.isAccountCurrent || guard.beforeSend
            ? placeStockExitByShares(contract, action, shares, account, guard)
            : placeStockExitByShares(contract, action, shares, account);
    },
    withLock: withFlattenLock,
    canTrade,
    notify: n => { void import('./trade').then(m => m.notify(n)); },
    reconcile: () => { void import('./order-outcome').then(m => m.reconcileAfterUnknownOutcome()); },
};

/** Split a quantity into orders of at most `max` (the server's 單筆上限). */
export function splitQuantity(quantity: number, max: number | null): number[] {
    if (!max || quantity <= max) return [quantity];
    const out: number[] = [];
    for (let left = quantity; left > 0; left -= max) out.push(Math.min(max, left));
    return out;
}

/** 平倉 or 反手 one position. Resolves once the send's outcome is known. */
export function closePosition(p: PositionToClose, mode: CloseMode, guard: CloseGuard = {}, ports: ClosePorts = defaultClosePorts): Promise<CloseOutcome> {
    const code = p.contract.code;
    const problem = closeProblem(p, mode, ports.canTrade);
    if (problem) return Promise.resolve({ kind: 'refused', mode, code, reason: problem });
    const account = p.account!;
    const stock = account.account_type === 'S';
    const net = p.net;
    const action = net > 0 ? 'Sell' : 'Buy';
    const quantity = mode === 'reverse' ? Math.abs(net) * 2 : Math.abs(net);
    const unit = stock ? '張' : '口';
    const codes = [p.contract.code, p.contract.target_code].filter((x): x is string => !!x);

    return new Promise<CloseOutcome>(resolve => {
        let settled = false;
        const done = (o: CloseOutcome) => { if (!settled) { settled = true; resolve(o); } };
        void ports.withLock(closeLockKey(account, p.contract), async () => {
            let stop: StopResult | null = null;
            // what an unfilled close puts back (futures only)
            const restoreFor = () => (stop && !stock ? stop.restore : []);
            const watch = (readClose: () => Promise<CloseState | null>) => {
                const group = `restore-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
                let n = 0;
                return restoreAfterUnfilledClose(net, restoreFor(), code, unit, {
                    readClose,
                    readHeld: () => ports.readHeld(account, codes),
                    last: () => ports.lastPrice(code),
                    envOk: () => ports.envIs(stop?.env),
                    // every restored protection its own OCO group (one firing never cancels another's legs)
                    restore: (leg: RestoreLeg) => ports.restoreProtection(restoreTriggers(leg, { code, futures: true, odd: false, group: `${group}-${++n}` }), p.contract, account),
                    notify: n => ports.notify(n),
                    ...(ports.sleep ? { sleep: ports.sleep } : {}),
                    ...(ports.delays ? { delays: ports.delays } : {}),
                });
            };
            const stockWatch = () => (stop?.restore.length
                ? warnIfStillHeld(net, code, { readHeld: () => ports.readHeld(account, codes), notify: n => ports.notify(n),
                    ...(ports.sleep ? { sleep: ports.sleep } : {}), ...(ports.delays ? { delays: ports.delays } : {}) })
                : Promise.resolve(false));
            const verb = mode === 'reverse' ? '反手' : '平倉';
            try {
                const conditions = await ports.brokerConditions(account, codes);
                if (conditions.length) {
                    const statuses = [...new Set(conditions.map(c => c.status))].join('、');
                    done({ kind: 'refused', mode, code, reason: `${code} 在富邦還有 ${conditions.length} 筆可能觸發的條件單（${statuses}）。`
                        + `為避免${verb}後條件單再觸發、反向開倉，這筆沒有送出；請先到「富邦智慧條件單」面板取消後再${verb}` });
                    return;
                }
            } catch (error) {
                done({ kind: 'refused', mode, code, reason: `無法確認富邦條件單（${message(error)}）。為避免${verb}後條件單再觸發，這筆沒有送出` });
                return;
            }
            try {
                stop = await ports.stopProtections({
                    account: { account_type: account.account_type, broker_id: account.broker_id, account_id: account.account_id },
                    // stocks: both units (a stock close sends whole and odd lots)
                    codes, odd: null,
                });
                if (stop.blocked.length || stop.failed.length) {
                    done({ kind: 'refused', mode, code, ended: stop.stopped, reason: stop.blocked.length
                        ? `${stop.blocked.join('；')}。為避免重複出場，這筆沒有送出；請到條件單面板處理後再${mode === 'reverse' ? '反手' : '平倉'}`
                        : `停損停利取消未確認（${stop.failed.join('；')}）。為避免重複出場，這筆沒有送出` });
                    return;
                }
                let closeId: string | null = null;
                const chunks = stock ? [quantity] : splitQuantity(quantity, ports.maxOrderQuantity?.() ?? null);
                if (stock) await ports.sendStockShares(p.contract, action, quantity, account, guard);
                else {
                    let sentLots = 0;
                    // chunked: ask once for the whole quantity, never once per chunk (a cancel midway would leave it half closed)
                    const confirmed = chunks.length > 1 && !!ports.confirmChunked;
                    if (confirmed) await ports.confirmChunked!(p.contract, action, quantity, chunks, account);
                    for (const chunk of chunks) {
                        try {
                            const trade = await ports.sendFutures(p.contract, action, chunk,
                                { account, ocType: mode === 'reverse' ? 'Auto' : 'Cover', ...(confirmed ? { confirmed } : {}), ...guard });
                            closeId = trade?.order?.id ?? null;
                        } catch (error) {
                            if (!sentLots) throw error;
                            // earlier chunks are out: never resend, never call it not sent
                            done({ kind: 'unknown', mode, code, protections: stop.restore.length ? 'unprotected' : 'none',
                                reason: `已送出 ${sentLots}/${quantity} 口後，下一筆 ${chunk} 口未完成（${message(error)}），其餘沒有送出` });
                            ports.reconcile();
                            return;
                        }
                        sentLots += chunk;
                    }
                }
                const lots = stop.restore.filter(r => !r.odd).reduce((s, r) => s + r.quantity, 0);
                const shares = stop.restore.filter(r => r.odd).reduce((s, r) => s + r.quantity, 0);
                // a chunked close has no single order to watch: protection is not put back, and the user is told
                const w = chunks.length > 1 ? 'none' : restoreFor().length ? 'restore' : stock && stop.restore.length ? 'warn' : 'none';
                done({ kind: 'sent', mode, code, action, quantity, stock, ended: { count: stop.stopped, lots, shares }, watch: w, ...(chunks.length > 1 ? { chunks } : {}) });
                if (chunks.length > 1 && restoreFor().length) ports.notify(unprotectedNotice(mode, code, `${mode === 'reverse' ? '反手' : '平倉'}超過單筆上限分 ${chunks.length} 筆送出`));
                try {
                    if (stock) await stockWatch();
                    // the close may not fill (IOC): once it is final, put the protection back for what is still held
                    else if (w === 'restore') await watch(() => (closeId ? ports.readClose(account, closeId) : Promise.resolve(null)));
                } catch (error) {
                    // the caller already has its outcome: say here that nothing was put back
                    if (stop.restore.length) ports.notify(unprotectedNotice(mode, code, `${mode === 'reverse' ? '反手' : '平倉'}後的確認失敗（${message(error)}）`));
                }
            } catch (error) {
                const notStarted = orderNotSent(error);
                const accountChanged = message(error) === ACCOUNT_CHANGED;
                const hadProtection = !!stop?.restore.length;
                if (notStarted || accountChanged) {
                    done({ kind: 'notSent', mode, code, reason: message(error), accountChanged, protections: hadProtection ? 'restoring' : 'none' });
                    // protections were ended but the close did not go out: put them back
                    if (hadProtection) {
                        if (stock) await stockWatch();
                        else await watch(() => Promise.resolve({ final: true, filled: 0 }));
                    }
                } else {
                    done({ kind: 'unknown', mode, code, reason: message(error), protections: hadProtection ? 'unprotected' : 'none' });
                    ports.reconcile();
                }
            }
        }).then(ran => {
            if (!ran) done({ kind: 'refused', mode, code, reason: `這個商品前一次${mode === 'reverse' ? '反手' : '平倉'}的結果還在確認中（可能在其他視窗），請稍候再試` });
        }, error => done({ kind: 'unknown', mode, code, reason: message(error), protections: 'none' }));
    });
}

/** The notices of one outcome, in one wording for every caller. `prefix`
 * marks the source (the 閃電 panel's「⚡ 」). */
export function closeNotices(o: CloseOutcome, prefix = ''): Notice[] {
    const verb = o.mode === 'reverse' ? '反手' : '平倉';
    const t = (s: string) => `${prefix}${s}`;
    switch (o.kind) {
        case 'sent': {
            const qty = o.stock ? fmtStockLots(o.quantity) : `${o.quantity} 口`;
            const unit = o.stock ? '張' : '口';
            // protected quantities are position sizes: masked like the quantity (#268)
            const ended = o.stock && o.ended.shares
                ? `已先取消停損停利（${secretMoney(`${o.ended.lots} 張、${o.ended.shares} 股`)}）；`
                : o.ended.lots > 0 ? `已先取消停損停利（${secretMoney(`${o.ended.lots} ${unit}`)}）；` : o.ended.count ? '已先取消停損停利；' : '';
            const after = o.watch === 'restore' ? `；若沒有成交，會對剩餘部位恢復停損停利`
                : o.watch === 'warn' ? '；股票的停損停利不會自動恢復' : '';
            const split = o.chunks && o.chunks.length > 1 ? `（超過單筆上限，分 ${o.chunks.length} 筆送出）` : '';
            return [{ kind: 'info', title: t(`${verb}已送出`),
                body: `${o.code} 市價${o.action === 'Buy' ? '買' : '賣'} ${secretMoney(qty)}${split}。${ended}請以委託與成交回報確認結果${after}` }];
        }
        case 'refused': {
            const out: Notice[] = [{ kind: 'err', title: t(`${verb}未送出`), body: o.reason }];
            // some were ended before another failed: those lots are unprotected now
            if (o.ended && o.ended > 0) out.push({ kind: 'err', title: t('部分停損停利已取消（未受保護）'),
                body: `${o.code}：已取消 ${o.ended} 筆停損停利、其他取消未確認，${verb}沒有送出，已取消的保護沒有恢復。請到條件單面板確認，必要時重新設定停損停利` });
            return out;
        }
        case 'notSent':
            return [{ kind: 'err', title: t(`${verb}未成立（未送出或被券商拒絕）`),
                body: o.accountChanged ? '確認期間帳戶已變更，這筆沒有送出，請重新確認' : o.reason }];
        case 'unknown': {
            const out: Notice[] = [{ kind: 'err', title: t(`${verb}未完整確認`), body: `可能已有部分委託送出或結果未知，請手動核對委託，勿直接重送。${o.reason}` }];
            if (o.protections === 'unprotected') out.push(unprotectedNotice(o.mode, o.code, `${verb}結果不明`, prefix));
            return out;
        }
    }
}

/** One notice for a 批次平倉: counts, then each problem by product. The
 * 未受保護 warnings of any item are kept as their own notices. */
export function batchCloseNotices(outcomes: readonly CloseOutcome[]): Notice[] {
    const sent = outcomes.filter(o => o.kind === 'sent').length;
    const refused = outcomes.filter(o => o.kind === 'refused' || o.kind === 'notSent');
    const unknown = outcomes.filter(o => o.kind === 'unknown');
    const parts = [`已送出 ${sent} 筆`];
    if (refused.length) parts.push(`未送出 ${refused.length} 筆`);
    if (unknown.length) parts.push(`結果不明 ${unknown.length} 筆（可能部分送出，勿直接重送）`);
    const details = [...unknown, ...refused].map(o => `${o.code}：${'reason' in o ? o.reason : ''}`);
    const head: Notice = { kind: refused.length || unknown.length ? 'err' : 'ok', title: '批次平倉請核對委託',
        body: `${parts.join('／')}${details.length ? `｜${details.join('｜')}` : ''}` };
    const unprotected = outcomes.flatMap(o => closeNotices(o).slice(1));
    return [head, ...unprotected];
}
