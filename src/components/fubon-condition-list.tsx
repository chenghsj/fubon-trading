// 「富邦智慧條件單」的第一頁：期貨日夜盤與股票的條件單一次列出，逐列取消。
import { useEffect, useState, type ReactNode } from 'react';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { Button } from './ui/button';
import * as s from './fubon-api-panel.css';
import * as c from './fubon-condition-list.css';
import { AttemptLockNotice, useAttemptLock } from './native-attempt-lock';
import { useConditionList } from '../hooks/use-condition-list';
import { ensureAccounts, useAccounts } from '../lib/account-store';
import { brokerCapabilities } from '../lib/broker-capabilities';
import { cancelOutcome, conditionSummary, failureReason, failureText, marketText, periodText, quantityText, sideDetail, sideText, statusText, triggerText, type AccountKind, type ConditionDetail, type ConditionRecord } from '../lib/condition-list';
import type { ConditionSession } from '../lib/broker-exit-lines';
import { fetchNativeAccounts, nativeAccountKey, submitNativeAction, type NativeAccount } from '../lib/native-panels';
import { maskAccountId, maskMoney, revealText, usePrivacyMode, usePrivacyMoney } from '../lib/privacy';
import { useServerInfo } from '../lib/server-info-store';
import type { Account } from '../lib/types/portfolio';
import { todayStr } from '../lib/utils/date';

const KIND_TEXT = { F: '期權', S: '證券' } as const;
const KINDS: AccountKind[] = ['F', 'S'];
const identity = (account: Pick<NativeAccount, 'account_type' | 'broker_id' | 'account_id'>) => nativeAccountKey(account, '');

/** label 只給清單以外的單號；清單上的列在顯示時才組字，遮金額才跟得上 */
export interface ConditionCancel { kind: AccountKind; guid: string; session: ConditionSession; label?: string }
export interface ConditionLookupContext {
    accounts: Partial<Record<AccountKind, NativeAccount>>;
    /** 按鈕停用的原因；undefined = 可以取消 */
    blockedReason: (kind: AccountKind) => string | undefined;
    onCancel: (cancel: ConditionCancel) => void;
}
interface Review extends ConditionCancel { place: string; account: NativeAccount; body: Record<string, unknown> }

/** 目前下單帳戶；對不上券商帳戶（例如 Paper）時，只有一個可選就用它，否則交給使用者。 */
function pickAccount(accounts: NativeAccount[], kind: AccountKind, picked: string | undefined, current: Account | null): NativeAccount | undefined {
    const eligible = accounts.filter(row => row.account_type === kind);
    return eligible.find(row => identity(row) === picked)
        ?? eligible.find(row => row.broker_id === current?.broker_id && row.account_id === current?.account_id)
        ?? (eligible.length === 1 ? eligible[0] : undefined);
}

export function FubonConditionList({ lookup }: { lookup?: (context: ConditionLookupContext) => ReactNode }) {
    const info = useServerInfo(), caps = brokerCapabilities(info);
    const priv = usePrivacyMode(), money = usePrivacyMoney();
    const { selectedStock, selectedFutures } = useAccounts();
    const [accounts, setAccounts] = useState<NativeAccount[] | null>(null), [accountError, setAccountError] = useState('');
    const [picked, setPicked] = useState<Partial<Record<AccountKind, string>>>({});
    const [all, setAll] = useState(false);
    const [review, setReview] = useState<Review | null>(null), [sending, setSending] = useState(false);
    const [error, setError] = useState(''), [notice, setNotice] = useState('');
    const readable = !!info?.connected && !caps.syntheticData;

    useEffect(() => ensureAccounts(), []);
    useEffect(() => {
        if (!readable) return;
        const controller = new AbortController();
        setAccountError('');
        fetchNativeAccounts(controller.signal).then(setAccounts, reason => { if (!controller.signal.aborted) setAccountError(String(reason)); });
        return () => controller.abort();
    }, [readable, info?.instance_id]);

    const chosen = {
        F: readable ? pickAccount(accounts ?? [], 'F', picked.F, selectedFutures) : undefined,
        S: readable ? pickAccount(accounts ?? [], 'S', picked.S, selectedStock) : undefined,
    };
    const futures = useConditionList(chosen.F), stocks = useConditionList(chosen.S);
    const lists = { F: futures, S: stocks };
    const futuresLock = useAttemptLock(chosen.F, info), stockLock = useAttemptLock(chosen.S, info);
    const locks = { F: futuresLock, S: stockLock };

    const rows = KINDS.flatMap(kind => (lists[kind].view.result?.records ?? []).map((record, index, records) => ({ kind, record,
        // 同單號可能有兩筆（內容不同），用出現次序區分
        key: `${kind}:${record.guid || '#'}:${records.slice(0, index).filter(other => other.guid === record.guid).length}` })))
        .sort((a, b) => Number(b.record.active) - Number(a.record.active) || b.record.created.localeCompare(a.record.created));
    const activeCount = rows.filter(row => row.record.active).length;
    const shown = all ? rows : rows.filter(row => row.record.active);
    const queried = KINDS.filter(kind => chosen[kind]);
    const loading = queried.some(kind => lists[kind].view.loading);
    const incomplete = queried.some(kind => lists[kind].view.error !== null || (lists[kind].view.result?.failed.length ?? 0) > 0);
    const answered = (kind: AccountKind) => !!lists[kind].view.result || lists[kind].view.error !== null;
    const settled = queried.length > 0 && queried.every(answered);

    // 核對中的條件單換了帳戶，或重查後已不在、已結束，就不能再送出
    // 看的是那一個單號本身：主單成交後附掛的還有效，也不能再取消主單
    const reviewed = review && rows.filter(row => row.kind === review.kind)
        .flatMap(({ kind, record }) => [record, ...record.attached].map(detail => ({ kind, record, detail })))
        .find(({ detail }) => detail.guid === review.guid && detail.state !== 'ended');
    const reviewStale = !!review && (!chosen[review.kind] || identity(chosen[review.kind]!) !== identity(review.account)
        || (review.place !== 'lookup' && answered(review.kind) && !reviewed));
    useEffect(() => {
        if (!reviewStale) return;
        setReview(null);
        setNotice('帳戶或條件單狀態已改變，已關閉取消核對；請看最新的清單。');
    }, [reviewStale]);

    const ids = (accounts ?? []).flatMap(row => [row.account_id, row.broker_id]);
    const reveal = (text: string) => money ? '券商原始訊息已依遮金額設定隱藏' : revealText(text, { priv, privMoney: money, accountIds: ids });
    const accountText = (account: NativeAccount) => `${maskAccountId(account.broker_id, priv)}-${maskAccountId(account.account_id, priv)}`;
    const blockedReason = (kind: AccountKind) => !caps.brokerWrites ? 'Paper／展示模式不取消券商條件單'
        : !locks[kind].open ? '送出結果核對狀態尚未確認，或此帳戶有結果待核對' : sending ? '等待券商回覆' : undefined;

    const openReview = (cancel: ConditionCancel, place: string) => {
        const account = chosen[cancel.kind];
        setError(''); setNotice('');
        if (!account) { setError('請先選擇券商帳戶'); return; }
        setReview({ ...cancel, place, account, body: {
            operation: 'condition_cancel', guid: cancel.guid, instance_id: info?.instance_id, request_id: crypto.randomUUID(),
            account: { account_type: account.account_type, broker_id: account.broker_id, account_id: account.account_id },
            // 期貨日夜盤分開管理：沒指定盤別時富邦只會找日盤
            ...(cancel.kind === 'F' ? { session: cancel.session } : {}),
        } });
    };
    const send = async () => {
        if (!review || reviewStale || blockedReason(review.kind)) return;
        const { body } = review;
        setReview(null); setSending(true); setError(''); setNotice('');
        try {
            const outcome = cancelOutcome((await submitNativeAction(body, info?.mode ?? 'paper')).rows ?? []);
            if (outcome.ok) setNotice(outcome.text); else setError(outcome.text);
        } catch (reason) {
            setError(`取消沒有確認成功：${reason instanceof Error ? reason.message : String(reason)}`);
        } finally { setSending(false); }
    };
    const reviewBox = (place: string) => review?.place === place && <section className={c.review} aria-label='取消條件單前核對'>
        <strong>{info?.mode === 'sandbox' ? '官方 Sandbox 測試請求' : '正式券商請求'} · 最後核對</strong>
        <div>取消 {review.label ?? (reviewed && conditionSummary(reviewed.kind, reviewed.record, reviewed.detail, money))}</div>
        {!review.label && reviewed?.kind === 'F' && !reviewed.record.session && <div>富邦在日盤與夜盤都回傳這張，將以{marketText('F', review.session)}送出取消。</div>}
        <div className={s.muted}>{KIND_TEXT[review.kind]}帳戶 {accountText(review.account)} · 單號 {review.guid}。取消後這張不會再觸發。</div>
        <div className={c.buttons}>
            <Button size='sm' variant='destructive' disabled={reviewStale || !!blockedReason(review.kind)} onClick={() => void send()}>確認取消條件單</Button>
            <Button size='sm' variant='ghost' onClick={() => setReview(null)}>返回</Button>
        </div>
    </section>;

    const cancelButton = (kind: AccountKind, record: ConditionRecord, detail: ConditionDetail, place: string, text: string) => {
        if (detail.state === 'ended') return null;
        const reason = detail.guid ? blockedReason(kind) : '富邦沒有提供這張的單號，無法從這裡取消';
        return <Button size='compact' variant='outline' disabled={!!reason} title={reason} aria-label={`${text} ${record.name || record.symbol} ${triggerText(detail, record.name, money)}`}
            onClick={() => openReview({ kind, guid: detail.guid, session: record.query_session }, place)}>{text}</Button>;
    };

    return <>
        <div className={c.toolbar}>
            {KINDS.map(kind => {
                const eligible = (accounts ?? []).filter(row => row.account_type === kind);
                return eligible.length > 0 && <label key={kind} className={c.account}>{KIND_TEXT[kind]}帳戶
                    <select className={s.input} disabled={sending} value={chosen[kind] ? identity(chosen[kind]) : ''} onChange={e => { setReview(null); setError(''); setNotice(''); setPicked(old => ({ ...old, [kind]: e.target.value })); }}>
                        {!chosen[kind] && <option value=''>請選擇</option>}
                        {eligible.map(row => <option key={identity(row)} value={identity(row)}>{accountText(row)}{row.environment === 'sandbox' ? ' · 共用測試帳戶' : ''}</option>)}
                    </select></label>;
            })}
            <div className={c.filters} role='group' aria-label='顯示範圍'>
                <Button size='compact' variant={all ? 'ghost' : 'secondary'} aria-pressed={!all} onClick={() => setAll(false)}>仍可能觸發{settled ? ` ${activeCount}` : ''}</Button>
                <Button size='compact' variant={all ? 'secondary' : 'ghost'} aria-pressed={all} title='富邦目前回傳的所有條件單；更早的請用下方進階查詢' onClick={() => setAll(true)}>全部{settled ? ` ${rows.length}` : ''}</Button>
                <Button size='compact' variant='outline' disabled={!queried.length || loading} onClick={() => queried.forEach(kind => lists[kind].refresh())}><RefreshCw />{loading ? '查詢中…' : '重查'}</Button>
            </div>
        </div>
        {!readable && <div role='status'>{caps.syntheticData ? '展示模式沒有券商條件單。' : '富邦尚未連線，無法查詢條件單。'}</div>}
        {accountError && <div role='alert'>券商帳戶查詢失敗，無法確認有沒有條件單。{reveal(accountError)}</div>}
        {readable && accounts?.length === 0 && <div role='status'>本次登入沒有回傳券商帳戶。</div>}
        {readable && !caps.brokerWrites && <div className={s.muted}>Paper 模式只能查看，不能取消券商條件單。</div>}
        {KINDS.map(kind => accounts?.some(row => row.account_type === kind) && !chosen[kind]
            && <div key={kind} className={s.warning} role='status'><TriangleAlert className={c.icon} size={15} /><span>有多個{KIND_TEXT[kind]}帳戶，請先選擇；尚未查詢{kind === 'F' ? '期貨' : '股票'}條件單。</span></div>)}
        {queried.map(kind => {
            const { error: failure, result } = lists[kind].view;
            if (failure === null && !result?.failed.length) return null;
            return <div key={kind} className={s.warning} role='alert'><TriangleAlert className={c.icon} size={15} /><span>
                {failure !== null ? `${kind === 'F' ? '期貨日盤、夜盤' : '股票'}條件單查詢失敗，以下沒有列出這部分，不代表沒有條件單。` : failureText(kind, result!.failed)}
                <span className={s.muted}> {reveal(failure ?? failureReason(result!.failed))}</span></span></div>;
        })}
        {queried.map(kind => <AttemptLockNotice key={kind} lock={locks[kind]} disabled={sending} onDone={setNotice} onError={setError} />)}
        {sending && <div role='status'>等待券商回覆，請勿重複送出…</div>}
        {error && <div className={s.warning} role='alert'><TriangleAlert className={c.icon} size={15} /><span>{reveal(error)}</span></div>}
        {notice && <div role='status'>{notice}</div>}
        {queried.length > 0 && <div className={c.list}>
            {shown.length > 0 && <div className={c.head} aria-hidden><span>商品</span><span>方向</span><span>觸發條件</span><span>數量</span><span>狀態</span><span>有效期間</span><span /></div>}
            <ul className={c.rows} aria-label='條件單清單'>{shown.map(({ kind, record, key }) => {
                const place = `${key}|`;
                // 主單結束後附掛的停損停利仍在：同一單號只給一個取消按鈕
                const orphanGuids = new Set<string>();
                return <li key={key} className={record.active ? c.item : c.endedItem}>
                    <div className={c.row}>
                        <span className={c.product}><strong>{record.name || record.symbol || '商品不明'}</strong>{record.name && record.symbol && <span className={s.muted}>{record.symbol}</span>}
                            <span className={c.badges}><span className={c.badge}>{marketText(kind, record.session)}</span>{record.trail && <span className={c.badge}>移動鎖利</span>}</span></span>
                        <span data-label='方向'><span className={s.tone[record.side === 'Buy' ? 'up' : record.side === 'Sell' ? 'down' : 'neutral']}>{sideText(record)}</span>{sideDetail(record) && <span className={s.muted}>{sideDetail(record)}</span>}</span>
                        <span data-label='觸發條件' title={money ? undefined : record.content || undefined}><span>{triggerText(record, record.name, money)}</span>{record.price_text && <span className={s.muted}>觸發後 {maskMoney(record.price_text, money)}</span>}</span>
                        <span data-label='數量'><span>{quantityText(record, money)}</span>{!!record.filled && <span className={s.muted}>已成交 {maskMoney(String(record.filled), money)}</span>}</span>
                        <span data-label='狀態'><span>{statusText(record)}</span>{record.error && <span className={s.muted}>{reveal(record.error)}</span>}</span>
                        <span data-label='有效期間'>{periodText(record, todayStr())}</span>
                        <span className={c.action}>{cancelButton(kind, record, record, `${place}main`, '取消')}</span>
                    </div>
                    {reviewBox(`${place}main`)}
                    {record.attached.map((child, index) => {
                        const own = record.state === 'ended' && child.state !== 'ended' && !orphanGuids.has(child.guid || `#${index}`);
                        if (own) orphanGuids.add(child.guid || `#${index}`);
                        const childPlace = `${place}${index}`;
                        return <div key={index} className={c.attached}><div className={c.attachedRow}>
                            <span>附掛：{sideText(child)}{child.action ? ` ${child.action}` : ''} {quantityText(child, money)} · {triggerText(child, record.name, money)} · {statusText(child)}</span>
                            {own && cancelButton(kind, record, child, childPlace, '取消附掛')}</div>
                            {reviewBox(childPlace)}</div>;
                    })}
                </li>;
            })}</ul>
            {!shown.length && <div className={c.empty} role='status'>{!settled ? '查詢中…'
                : incomplete ? '已查到的部分沒有符合的條件單；查詢失敗的部分未知。'
                    : all ? '富邦沒有回傳條件單。' : `沒有仍可能觸發的條件單。${rows.length ? '已結束的在「全部」。' : ''}`}</div>}
        </div>}
        {queried.length > 0 && <div className={s.muted}>不含選擇權與分時分量條件單；取消附掛停損停利的主單前，請確認部位是否仍需要保護。
            {settled && queried.map(kind => lists[kind].view.result && ` ${KIND_TEXT[kind]}更新於 ${new Date(lists[kind].view.result!.fetched_at).toLocaleTimeString('zh-TW', { hour12: false })}。`)}</div>}
        {lookup && readable && queried.length > 0 && <details className={c.lookup}><summary>進階查詢：依單號、建立日期歷史</summary>
            {lookup({ accounts: chosen, blockedReason, onCancel: cancel => openReview(cancel, 'lookup') })}
            {reviewBox('lookup')}</details>}
    </>;
}
