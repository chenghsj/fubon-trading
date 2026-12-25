// 富邦條件單觸發後委託失敗的通知。來源有二：券商主動回報（即時），以及今日委託清單
// （觸發當下網頁沒開時補上）。兩者委託編號相同，同一個視窗同一筆只通知一次；即時回報每個
// 開著的視窗都通知，避免只出現在被蓋住的彈出視窗。只通知，不重送、不取消。
import { notify } from './trade';
import type { Trade } from './types/order';

const KEY = 'sj-fubon-condition-failures';
const KEEP = 100;
/** 條件單觸發的委託由富邦帶上的自訂欄位，與 server/fubon_bridge/broker.py 相同 */
const CONDITION_ORDER_TAG = /^G\d{5}$/;

export interface ConditionFailure { id: string; code: string; action: string; quantity: number; unit: string; reason: string }

const shownHere = new Set<string>();
function saved(): string[] {
    try {
        const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
        return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
    } catch { return []; /* 讀不到時本視窗照樣去重 */ }
}
function claim(id: string, late: boolean): boolean {
    if (shownHere.has(id)) return false;
    shownHere.add(id);
    const known = saved();
    if (known.includes(id)) return !late;
    try { localStorage.setItem(KEY, JSON.stringify([...known, id].slice(-KEEP))); } catch { /* 同上 */ }
    return true;
}

function report(f: ConditionFailure, late: boolean) {
    if (!claim(f.id, late)) return;
    const side = f.action === 'Sell' ? '賣出' : f.action === 'Buy' ? '買進' : '';
    const closable = f.reason.includes('可平倉') ? '通常是平倉掛單占用了口數，或部位已經平掉。' : '';
    notify({
        kind: 'err', title: '條件單已觸發，但委託失敗',
        body: `${f.code} ${side} ${f.quantity} ${f.unit}沒有送出${late ? '（今日稍早）' : ''}：${f.reason || '富邦未提供原因'}。${closable}部位若還在，這張停損停利已經失效，請立即確認持倉與委託`,
    });
}

/** SSE `fubon_condition_failed` */
export function onConditionFailedEvent(raw: string) {
    try {
        const f = JSON.parse(raw) as Partial<ConditionFailure> | null;
        if (!f || typeof f.id !== 'string' || !f.id) return;
        report({ id: f.id, code: String(f.code ?? ''), action: String(f.action ?? ''), quantity: Number(f.quantity) || 0, unit: String(f.unit ?? ''), reason: String(f.reason ?? '') }, false);
    } catch { /* 無法解讀的回報：委託清單會補上 */ }
}

/** 委託清單更新時呼叫；推送已通知過的不重複。 */
export function reportConditionFailures(trades: readonly Trade[]) {
    for (const { contract, order, status } of trades) {
        if (status.status !== 'Failed' || !CONDITION_ORDER_TAG.test(order.custom_field ?? '')) continue;
        report({
            id: order.id, code: contract.code, action: order.action, quantity: order.quantity,
            unit: contract.security_type === 'STK' ? (order.order_lot ?? 'Common') === 'Common' ? '張' : '股' : '口', reason: status.msg ?? '',
        }, true);
    }
}
