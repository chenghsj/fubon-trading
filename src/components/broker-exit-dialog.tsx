// 富邦券商端停損停利的送出前確認。關閉視窗不送出任何請求。
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SelectControl, SelectOption } from '@/components/ui/select-control';
import { brokerExitBody, exitAlreadyCrossed, type ExitKind, type ExitPlan } from '../lib/broker-exit';
import { checkExitConflict } from '../lib/exit-conflict';
import type { ChartOrderMarket } from '../lib/chart-order-settings';
import { setExitNoConfirm, useExitNoConfirm } from '../lib/broker-exit-prefs';
import {
    EXIT_VALIDITIES, EXIT_VALIDITY_TEXT, exitDateProblem, exitEndDate, exitWeekday, fmtExitDate, getExitValidity, lastExitDate, setExitValidity,
    type ExitValidity,
} from '../lib/broker-exit-validity';
import { dateStrOffset } from '../lib/utils/kbars';
import { fetchNativeAccounts, submitNativeAction, validateNativeDraft, type NativeAccount } from '../lib/native-panels';
import { maskAccountId, usePrivacyMode } from '../lib/privacy';
import { useServerInfo } from '../lib/server-info-store';
import { brokerCapabilities } from '../lib/broker-capabilities';
import { notify } from '../lib/trade';
import { fmtPrice } from '../lib/utils/format';

export interface BrokerExitDraft {
    kind: ExitKind;
    market: ChartOrderMarket;
    plan: ExitPlan;
    price: number;
    quantity: number;
    symbol: string;
    name?: string;
    /** 圖表目前的下單帳號；券商回傳清單裡有同一個才會預選 */
    account?: { broker_id: string; account_id: string };
    /** 空字串 = 無法判斷，須由使用者選擇 */
    session: 'regular' | 'afterhours' | '';
    /** 期貨合約結算日；有效期限不超過這一天 */
    deliveryDate?: string;
}

const row = 'grid grid-cols-[5.5rem_1fr] items-center gap-2 text-sm';

export function BrokerExitDialog({ draft, getLast, onClose }: {
    draft: BrokerExitDraft;
    getLast: () => number | null;
    onClose: () => void;
}) {
    const info = useServerInfo();
    const privacy = usePrivacyMode();
    // 視窗開著時服務重啟或換模式：這份核對內容失效
    const opened = useRef({ instance: info?.instance_id, mode: info?.mode });
    const liveAccounts = useRef(brokerCapabilities(info).brokerWrites);
    const [accounts, setAccounts] = useState<NativeAccount[]>([]);
    const [accountIndex, setAccountIndex] = useState('');
    const [quantity, setQuantity] = useState(String(draft.quantity));
    const [trigger, setTrigger] = useState(String(draft.price));
    const [priceType, setPriceType] = useState<'Market' | 'Limit'>('Market');
    const [limit, setLimit] = useState(String(draft.price));
    const [session, setSession] = useState(draft.session);
    const [validity, setValidity] = useState<ExitValidity | 'custom'>(getExitValidity);
    const [customEnd, setCustomEnd] = useState('');
    const noConfirm = useExitNoConfirm();
    const [skipNext, setSkipNext] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    // 畫面上已顯示的平倉掛單提醒。沒有提醒時送出前再查一次；已看過提醒仍要送出就不再查，避免耽誤停損
    const [conflict, setConflict] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);

    useEffect(() => {
        const controller = new AbortController();
        void fetchNativeAccounts(controller.signal).then(rows => {
            if (controller.signal.aborted) return;
            const eligible = rows.filter(a => a.account_type === draft.market);
            setAccounts(eligible);
            const same = eligible.findIndex(a => a.broker_id === draft.account?.broker_id && a.account_id === draft.account?.account_id);
            if (same >= 0) setAccountIndex(String(same));
            // 正式／Sandbox 不以「只有一個」替代圖表指定的帳戶；Paper 的圖表帳戶是本機模擬帳戶
            else if (eligible.length === 1 && (!draft.account || !liveAccounts.current)) setAccountIndex('0');
        }).catch(reason => { if (!controller.signal.aborted) setError(`券商帳戶載入失敗：${reason instanceof Error ? reason.message : String(reason)}`); });
        return () => controller.abort();
    }, [draft]);

    const futures = draft.market === 'F';
    const unit = futures ? '口' : '張';
    const title = draft.kind === 'stop' ? '停損' : '停利';
    const sideText = draft.plan.side === 'Sell' ? '賣出' : '買進';
    const sign = draft.plan.comparison === 'LessThanOrEqual' ? '≤' : '≥';
    const selected = accountIndex === '' ? undefined : accounts[Number(accountIndex)];
    const mode = info?.mode;
    const writable = brokerCapabilities(info).brokerWrites;

    const term = { market: draft.market, session, deliveryDate: draft.deliveryDate };
    const endDate = () => validity === 'custom' ? customEnd : exitEndDate(validity, term);
    const end = endDate();

    const wanted = Number(quantity);
    useEffect(() => {
        if (!writable || !selected || !Number.isSafeInteger(wanted) || wanted < 1) { setConflict(null); return; }
        let current = true;
        const timer = setTimeout(() => {
            void checkExitConflict(selected, { market: draft.market, symbol: draft.symbol, side: draft.plan.side, quantity: wanted })
                .then(text => { if (current && !busyRef.current) setConflict(text); });
        }, 300);
        return () => { current = false; clearTimeout(timer); };
    }, [writable, selected, wanted, draft]);

    const body = () => {
        if (!info?.instance_id || info.instance_id !== opened.current.instance || mode !== opened.current.mode) {
            throw new Error('服務或交易環境已變更，請關閉視窗後重新點價');
        }
        if (!selected) throw new Error('請選擇券商帳戶');
        if (session === '') throw new Error('請選擇盤別');
        const qty = Number(quantity), at = Number(trigger), lim = Number(limit);
        if (!Number.isSafeInteger(qty) || qty < 1) throw new Error(`數量須為正整數（${unit}）`);
        if (!Number.isFinite(at) || at <= 0) throw new Error('觸發價須大於零');
        if (priceType === 'Limit' && (!Number.isFinite(lim) || lim <= 0)) throw new Error('委託限價須大於零');
        const until = endDate();
        const dateProblem = exitDateProblem(until, term);
        if (dateProblem) throw new Error(dateProblem);
        if (getLast() === null) throw new Error('尚未收到這個商品的即時成交價，請稍後再送出');
        if (exitAlreadyCrossed(draft.plan.comparison, at, getLast())) {
            throw new Error(`現價 ${fmtPrice(getLast()!)} 已達觸發條件（${sign} ${fmtPrice(at)}），送出會立刻出場；請重新設定`);
        }
        return brokerExitBody({
            account: selected, instanceId: info.instance_id, requestId: crypto.randomUUID(), symbol: draft.symbol,
            market: draft.market, plan: draft.plan, quantity: qty, trigger: at,
            limit: priceType === 'Limit' ? lim : null, session, start: dateStrOffset(0), end: until,
        });
    };

    const run = async (send: boolean) => {
        if (busyRef.current) return;
        setError(''); setNotice('');
        let request: Record<string, unknown>;
        try { request = body(); } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); return; }
        busyRef.current = true; setBusy(true);
        try {
            // 送出前先由後端檢核：數量上限等明確拒絕不會留下「結果待核對」的鎖
            const checked = await validateNativeDraft(request);
            if (!send) { setNotice(checked.message); return; }
            if (!conflict) {
                const found = await checkExitConflict(selected!, { market: draft.market, symbol: draft.symbol, side: draft.plan.side, quantity: wanted });
                if (found) { setConflict(found); setNotice('尚未送出。請看完提醒，仍要建立請再按一次。'); return; }
            }
            body(); // 檢核期間價格或環境可能改變
            await submitNativeAction(request, mode!);
            if (validity !== 'custom') setExitValidity(validity);
            if (skipNext) setExitNoConfirm(true);
            notify({ kind: 'ok', title: `${title}條件單已送至富邦`, body: `${draft.symbol} 成交價 ${sign} ${trigger} → ${sideText} ${quantity} ${unit}，有效至 ${fmtExitDate(String(request.end))}。${skipNext ? '下次點價會直接送出，要恢復確認請到圖表下單設定關閉「免確認」。' : ''}是否生效、取消請到「富邦智慧條件單」面板查詢` });
            onClose();
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : String(reason));
        } finally {
            busyRef.current = false; setBusy(false);
        }
    };

    return (
        <Dialog open onOpenChange={open => { if (!open && !busyRef.current) onClose(); }}>
            <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-md overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>{title}條件單 · {draft.symbol}{draft.name ? ` ${draft.name}` : ''}</DialogTitle>
                    <DialogDescription>
                        富邦成交價 {sign} {trigger || '—'} 時，{sideText} {quantity || '—'} {unit}{futures ? '（平倉）' : '（現股）'}。條件掛在券商，關閉網頁仍有效。
                    </DialogDescription>
                </DialogHeader>
                <fieldset disabled={busy} className="grid gap-3">
                    <label className={row}>券商帳戶
                        <SelectControl aria-label="券商帳戶" value={accountIndex} onValueChange={setAccountIndex} wrapperClassName="w-full" className="w-full" disabled={busy}>
                            {accounts.map((a, i) => <SelectOption key={`${a.broker_id}:${a.account_id}`} value={i}>{maskAccountId(a.broker_id, privacy)}-{maskAccountId(a.account_id, privacy)}</SelectOption>)}
                        </SelectControl>
                    </label>
                    <label className={row}>數量（{unit}）
                        <Input type="number" min={1} step={1} value={quantity} onChange={e => setQuantity(e.target.value)} />
                    </label>
                    <label className={row}>觸發價
                        <Input type="number" min={0} step="any" value={trigger} onChange={e => setTrigger(e.target.value)} />
                    </label>
                    <label className={row}>觸發後
                        <SelectControl aria-label="觸發後" value={priceType} onValueChange={v => setPriceType(v as 'Market' | 'Limit')} wrapperClassName="w-full" className="w-full" disabled={busy}>
                            <SelectOption value="Market">{futures ? '範圍市價 IOC' : '市價 ROD'}</SelectOption>
                            <SelectOption value="Limit">限價 ROD</SelectOption>
                        </SelectControl>
                    </label>
                    {priceType === 'Limit' && <label className={row}>委託限價
                        <Input type="number" min={0} step="any" value={limit} onChange={e => setLimit(e.target.value)} />
                    </label>}
                    {futures && <label className={row}>盤別
                        <SelectControl aria-label="盤別" value={session} placeholder="請選擇盤別" onValueChange={v => setSession(v as 'regular' | 'afterhours')} wrapperClassName="w-full" className="w-full" disabled={busy}>
                            <SelectOption value="regular">日盤</SelectOption>
                            <SelectOption value="afterhours">夜盤</SelectOption>
                        </SelectControl>
                    </label>}
                    <div className={row}>有效期限
                        <div role="group" aria-label="有效期限" className="flex flex-wrap gap-1">
                            {([...EXIT_VALIDITIES, 'custom'] as const).map(v => <Button key={v} type="button" size="compact"
                                variant={validity === v ? 'default' : 'outline'} aria-pressed={validity === v}
                                onClick={() => { if (v === 'custom' && validity !== 'custom') setCustomEnd(end); setValidity(v); }}>
                                {v === 'custom' ? '自訂' : v === 'short' && exitEndDate(v, term) === dateStrOffset(0) ? '今天' : EXIT_VALIDITY_TEXT[v]}
                            </Button>)}
                        </div>
                    </div>
                    {validity === 'custom'
                        ? <label className={row}>有效至
                            <Input type="date" min={dateStrOffset(0)} max={lastExitDate(term)} value={customEnd} onChange={e => setCustomEnd(e.target.value)} />
                        </label>
                        : <div className={row}><span>有效至</span><span>{fmtExitDate(end)}（{exitWeekday(end)}）{futures && end === draft.deliveryDate ? ' 合約結算日' : ''}</span></div>}
                </fieldset>
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                    <li>{futures ? '以平倉送出；請確認此帳戶有對應部位與口數。' : '賣出現股；請確認此帳戶有足夠的整股庫存。'}</li>
                    <li>不會隨部位自動取消，停損與停利也不會互相取消。出場後請到「富邦智慧條件單」面板取消剩下的條件單。</li>
                    <li>觸發只代表送出委託，不保證成交{priceType === 'Limit' ? '；跳空時限價可能完全不成交' : ''}。</li>
                </ul>
                {!writable && <p role="status" className="text-xs text-muted-foreground">目前不是 Sandbox 或正式模式：只能檢核內容，不會送至券商。</p>}
                {writable && !noConfirm && <label className="flex items-start gap-2 text-xs">
                    <Checkbox checked={skipNext} disabled={busy} onCheckedChange={v => setSkipNext(v === true)} />
                    <span>不再顯示這個視窗：這筆送出後，以後點價<strong>直接送出</strong>停損停利（含正式模式，觸發後一律市價）。可在圖表下單設定關閉「免確認」恢復。</span>
                </label>}
                {conflict && <p role="alert" className="text-xs font-medium text-destructive">{conflict}</p>}
                {notice && <p role="status" className="text-xs">{notice}</p>}
                {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
                <DialogFooter className="gap-2">
                    <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>取消</Button>
                    {writable
                        ? <Button variant="destructive" size="sm" disabled={busy || !selected} onClick={() => void run(true)}>{busy ? '等待富邦回覆…' : `${conflict ? '仍要' : '確認'}送出至${mode === 'live' ? '富邦（正式）' : ' Sandbox'}`}</Button>
                        : <Button size="sm" disabled={busy || !selected} onClick={() => void run(false)}>檢核內容（不送出）</Button>}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
