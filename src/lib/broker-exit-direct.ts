// 停損停利免確認：點價後直接建立券商條件單（含正式模式）。
import { brokerExitBody, exitAlreadyCrossed } from './broker-exit';
import { checkExitConflict } from './exit-conflict';
import type { BrokerExitDraft } from '../components/broker-exit-dialog';
import { fetchNativeAccounts, submitNativeAction, validateNativeDraft } from './native-panels';
import { knownServerInfo } from './server-info-store';
import { brokerCapabilities } from './broker-capabilities';
import { notify } from './trade';
import { dateStrOffset } from './utils/kbars';
import { fmtPrice } from './utils/format';
import { getExitNoConfirm } from './broker-exit-prefs';
import { exitDateProblem, exitEndDate, fmtExitDate, getExitValidity } from './broker-exit-validity';

/**
 * 能直接送就送並回傳 true；需要使用者補資料或目前不送券商時回傳 false，
 * 由呼叫端開確認視窗。回傳 true 之後的失敗一律以通知回報，不重試。
 */
export async function trySendBrokerExit(
    draft: BrokerExitDraft,
    ctx: { getLast: () => number | null; isCurrent: () => boolean },
): Promise<boolean> {
    const info = knownServerInfo();
    const mode = info?.mode, instance = info?.instance_id;
    if (!getExitNoConfirm() || !instance || !mode || !brokerCapabilities(info).brokerWrites) return false;
    const session = draft.market === 'S' ? 'regular' : draft.session;
    if (!session || !draft.account) return false;
    const title = draft.kind === 'stop' ? '停損' : '停利';
    const term = { market: draft.market, session, deliveryDate: draft.deliveryDate };
    try {
        const end = exitEndDate(getExitValidity(), term);
        const problem = exitDateProblem(end, term);
        if (problem) throw new Error(`${problem}，未送出`);
        const account = (await fetchNativeAccounts()).find(a => a.account_type === draft.market
            && a.broker_id === draft.account!.broker_id && a.account_id === draft.account!.account_id);
        if (!account) {
            if (ctx.isCurrent()) return false;
            throw new Error('商品、帳戶或免確認設定已變更，未送出');
        }
        const body = brokerExitBody({
            account, instanceId: instance, requestId: crypto.randomUUID(), symbol: draft.symbol,
            market: draft.market, plan: draft.plan, quantity: draft.quantity, trigger: draft.price,
            limit: null, session, start: dateStrOffset(0), end,
        });
        await validateNativeDraft(body);
        // 有平倉掛單（或查不到委託）：改開確認視窗顯示提醒，由使用者決定
        const conflict = await checkExitConflict(account, { market: draft.market, symbol: draft.symbol, side: draft.plan.side, quantity: draft.quantity });
        if (conflict && ctx.isCurrent()) return false;
        const now = knownServerInfo();
        if (now?.instance_id !== instance || now?.mode !== mode) throw new Error('服務或交易環境已變更，未送出');
        if (!ctx.isCurrent()) throw new Error('商品、帳戶或免確認設定已變更，未送出');
        const last = ctx.getLast();
        if (last === null) throw new Error('沒有這個商品的即時成交價，未送出');
        if (exitAlreadyCrossed(draft.plan.comparison, draft.price, last)) {
            throw new Error(`現價 ${fmtPrice(last)} 已達觸發價 ${fmtPrice(draft.price)}，送出會立刻出場，未送出`);
        }
        await submitNativeAction(body, mode);
        const sign = draft.plan.comparison === 'LessThanOrEqual' ? '≤' : '≥';
        notify({
            kind: 'ok', title: `${title}條件單已送至富邦`,
            body: `${draft.symbol} 成交價 ${sign} ${fmtPrice(draft.price)} → ${draft.market === 'F' ? '範圍市價平倉' : '市價賣出'} ${draft.quantity} ${draft.market === 'F' ? '口' : '張'}，有效至 ${fmtExitDate(end)}。取消請到「富邦智慧條件單」面板`,
        });
    } catch (reason) {
        notify({ kind: 'err', title: `${title}條件單未完成`, body: reason instanceof Error ? reason.message : String(reason) });
    }
    return true;
}
