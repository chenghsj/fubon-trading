// 富邦券商端停損停利的送出前確認。關閉視窗不送出任何請求。
// 帶 replaces 時是調整既有條件單的觸發價：先建立新的，確認開始比對後才取消原本那張（broker-exit-adjust）。
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SelectControl, SelectOption } from '@/components/ui/select-control';
import { brokerExitBody, exitAlreadyCrossed, type ExitKind, type ExitPlan } from '../lib/broker-exit';
import { finishExitReplace, type ExitReplace, type ExitReplaceCheck } from '../lib/broker-exit-adjust';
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
    /** 調整既有條件單：新的確認開始比對後取消這一張。帳戶與盤別沿用原本的，不能改 */
    replaces?: ExitReplace;
}

const row = 'grid grid-cols-[5.5rem_1fr] items-center gap-2 text-sm';

const STAGE_TEXT = { send: '等待富邦回覆…', verify: '確認新條件單開始比對…', cancel: '取消原條件單…' } as const;
/** 原條件單不能確認還在時，為什麼不送出 */
const REPLACED_TEXT: Record<Exclude<ExitReplaceCheck, 'ok'>, string> = {
    checking: '正在向富邦確認原條件單還在，請稍候再送出',
    gone: '原條件單已不在富邦的清單上（可能已觸發、取消或到期），不能調整。請關閉視窗，看圖上最新的條件單',
    unknown: '現在查不到富邦的條件單清單，無法確認原條件單還在，不能調整。清單查到後可以再送出',
};

export function BrokerExitDialog({ draft, getLast, onClose, replaced = 'ok' }: {
    draft: BrokerExitDraft;
    getLast: () => number | null;
    onClose: () => void;
    /** 調整時：原條件單在最新一次查詢裡的情形。只有 ok 可以送出 */
    replaced?: ExitReplaceCheck;
}) {
    const replaces = draft.replaces;
    // 送出前的檢核要用最新的查詢結果，不是按下當時的
    const replacedRef = useRef(replaced);
    replacedRef.current = replaced;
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
    // 調整時沿用原條件單的最後有效日；已過期或現在不能用就改用平常的期限
    const [keptEnd] = useState(() => replaces?.end
        && !exitDateProblem(replaces.end, { market: draft.market, session: draft.session, deliveryDate: draft.deliveryDate }) ? replaces.end : '');
    const [validity, setValidity] = useState<ExitValidity | 'custom'>(() => keptEnd ? 'custom' : getExitValidity());
    const [customEnd, setCustomEnd] = useState(keptEnd);
    const noConfirm = useExitNoConfirm();
    const [skipNext, setSkipNext] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    // 畫面上已顯示的平倉掛單提醒。沒有提醒時送出前再查一次；已看過提醒仍要送出就不再查，避免耽誤停損
    const [conflict, setConflict] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);
    const busyRef = useRef(false);
    const [stage, setStage] = useState<keyof typeof STAGE_TEXT>('send');
    // 新條件單已送出、但原本那張沒有確認取消：只能看完說明後關閉，不能再送
    const [outcome, setOutcome] = useState('');

    useEffect(() => {
        const controller = new AbortController();
        void fetchNativeAccounts(controller.signal).then(rows => {
            if (controller.signal.aborted) return;
            const eligible = rows.filter(a => a.account_type === draft.market);
            setAccounts(eligible);
            const same = eligible.findIndex(a => a.broker_id === draft.account?.broker_id && a.account_id === draft.account?.account_id);
            if (same >= 0) setAccountIndex(String(same));
            // 原條件單在圖表的下單帳號上：換帳戶就取消不到它
            else if (draft.replaces) setError('券商帳戶清單裡沒有原條件單的帳戶，無法調整');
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
        if (replaces && at === replaces.price) throw new Error('新的觸發價和原本相同，不需要調整');
        if (replaces && replacedRef.current !== 'ok') throw new Error(REPLACED_TEXT[replacedRef.current]);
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
            setStage('send');
            const created = await submitNativeAction(request, mode!);
            if (replaces) {
                const result = await finishExitReplace({
                    created, replaces, account: selected!, symbol: draft.symbol, instanceId: String(request.instance_id), mode: mode!,
                    oldText: `${sign} ${fmtPrice(replaces.price)}`, onStage: setStage,
                });
                const moved = `${draft.symbol} 觸發價 ${sign} ${fmtPrice(replaces.price)} → ${sign} ${fmtPrice(Number(trigger))}，${sideText} ${quantity} ${unit}，有效至 ${fmtExitDate(String(request.end))}。`;
                notify({ kind: result.ok ? 'ok' : 'err', title: `${title}條件單${result.ok ? '已調整' : '調整未完成'}`, body: `${moved}${result.text}` });
                if (result.ok) onClose(); else setOutcome(result.text);
                return;
            }
            if (validity !== 'custom') setExitValidity(validity);
            if (skipNext) setExitNoConfirm(true);
            notify({ kind: 'ok', title: `${title}條件單已送至富邦`, body: `${draft.symbol} 成交價 ${sign} ${trigger} → ${sideText} ${quantity} ${unit}，有效至 ${fmtExitDate(String(request.end))}。${skipNext ? '下次點價會直接送出，要恢復確認請到圖表下單設定關閉「免確認」。' : ''}是否生效、取消請到「條件單管理」面板查詢` });
            onClose();
        } catch (reason) {
            // 這裡只會是新條件單送出前或送出時的失敗：還沒有動到原條件單
            setError(`${reason instanceof Error ? reason.message : String(reason)}${replaces && send ? '。原條件單沒有變動' : ''}`);
        } finally {
            busyRef.current = false; setBusy(false);
        }
    };
    const locked = busy || outcome !== '';
    const newPrice = Number(trigger) > 0 ? fmtPrice(Number(trigger)) : '—';
    // 送出後清單會重查、原條件單會消失：那時不再提示
    const blocked = replaces && replaced !== 'ok' && !busy && !outcome ? replaced : null;

    return (
        <Dialog open onOpenChange={open => { if (!open && !busyRef.current) onClose(); }}>
            <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-md overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>{replaces ? '調整' : ''}{title}條件單 · {draft.symbol}{draft.name ? ` ${draft.name}` : ''}</DialogTitle>
                    <DialogDescription>
                        {replaces && <>觸發價由 {sign} {fmtPrice(replaces.price)} 改為 {sign} {newPrice}。富邦不能直接修改條件單：會先建立新的，確認它開始比對後，才取消原本那張。<br /></>}
                        富邦成交價 {sign} {trigger || '—'} 時，{sideText} {quantity || '—'} {unit}{futures ? '（平倉）' : '（現股）'}。條件掛在券商，關閉網頁仍有效。
                    </DialogDescription>
                </DialogHeader>
                <fieldset disabled={locked} className="grid gap-3">
                    <label className={row}>券商帳戶
                        <SelectControl aria-label="券商帳戶" value={accountIndex} onValueChange={setAccountIndex} wrapperClassName="w-full" className="w-full" disabled={locked || !!replaces}>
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
                        <SelectControl aria-label="觸發後" value={priceType} onValueChange={v => setPriceType(v as 'Market' | 'Limit')} wrapperClassName="w-full" className="w-full" disabled={locked}>
                            <SelectOption value="Market">{futures ? '範圍市價 IOC' : '市價 ROD'}</SelectOption>
                            <SelectOption value="Limit">限價 ROD</SelectOption>
                        </SelectControl>
                    </label>
                    {priceType === 'Limit' && <label className={row}>委託限價
                        <Input type="number" min={0} step="any" value={limit} onChange={e => setLimit(e.target.value)} />
                    </label>}
                    {futures && <label className={row}>盤別
                        <SelectControl aria-label="盤別" value={session} placeholder="請選擇盤別" onValueChange={v => setSession(v as 'regular' | 'afterhours')} wrapperClassName="w-full" className="w-full" disabled={locked || !!replaces}>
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
                    {replaces && <li>新舊兩張會同時存在幾秒。新的沒有確認開始比對、或原本那張取消不成功時，兩張都會留著並在這裡說明，不會讓部位沒有條件單。</li>}
                    <li>不會隨部位自動取消，停損與停利也不會互相取消。出場後請到「條件單管理」面板取消剩下的條件單。</li>
                    <li>觸發只代表送出委託，不保證成交{priceType === 'Limit' ? '；跳空時限價可能完全不成交' : ''}。</li>
                </ul>
                {!writable && <p role="status" className="text-xs text-muted-foreground">目前不是 Sandbox 或正式模式：只能檢核內容，不會送至券商。</p>}
                {writable && !noConfirm && !replaces && <label className="flex items-start gap-2 text-xs">
                    <Checkbox checked={skipNext} disabled={busy} onCheckedChange={v => setSkipNext(v === true)} />
                    <span>不再顯示這個視窗：這筆送出後，以後點價<strong>直接送出</strong>停損停利（含正式模式，觸發後一律市價）。可在圖表下單設定關閉「免確認」恢復。</span>
                </label>}
                {conflict && !outcome && <p role="alert" className="text-xs font-medium text-destructive">{conflict}</p>}
                {blocked === 'checking' && <p role="status" className="text-xs text-muted-foreground">正在向富邦確認原條件單還在…</p>}
                {blocked && blocked !== 'checking' && <p role="alert" className="text-xs font-medium text-destructive">{REPLACED_TEXT[blocked]}。</p>}
                {notice && <p role="status" className="text-xs">{notice}</p>}
                {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
                {outcome && <p role="alert" className="text-xs font-medium text-destructive">{outcome}</p>}
                <DialogFooter className="gap-2">
                    {outcome ? <Button size="sm" onClick={onClose}>知道了</Button> : <>
                        <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>取消</Button>
                        {writable
                            ? <Button variant="destructive" size="sm" disabled={busy || !selected || blocked !== null} onClick={() => void run(true)}>{busy ? STAGE_TEXT[stage] : `${conflict ? '仍要' : '確認'}${replaces ? '調整，' : ''}送出至${mode === 'live' ? '富邦（正式）' : ' Sandbox'}`}</Button>
                            : <Button size="sm" disabled={busy || !selected} onClick={() => void run(false)}>檢核內容（不送出）</Button>}
                    </>}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
