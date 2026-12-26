// 送出結果不明時鎖住該帳戶的券商送出，直到使用者核對。原生面板共用。
import { useEffect, useState } from 'react';
import { Button } from './ui/button';
import * as s from './fubon-api-panel.css';
import { fetchNativeAttempts, nativeAccountKey, reconcileNativeAttempt, type NativeAccount, type PendingNativeAttempt } from '../lib/native-panels';
import { forgetNativeAttempt, useNativeAttempt } from '../lib/native-attempts';

export function useAttemptLock(selected: NativeAccount | undefined, info: { mode?: string; instance_id?: string } | null | undefined) {
    const accountKey = selected ? nativeAccountKey(selected, info?.mode ?? 'paper') : '';
    const localAttempt = useNativeAttempt(accountKey);
    const [serverAttempts, setServerAttempts] = useState<PendingNativeAttempt[]>([]);
    const [loading, setLoading] = useState(false), [error, setError] = useState('');
    useEffect(() => {
        if (!selected) { setServerAttempts([]); setError(''); return; }
        let active = true;
        setLoading(true); setError('');
        void fetchNativeAttempts(selected)
            .then(rows => { if (active) setServerAttempts(rows); })
            .catch(reason => { if (active) setError(String(reason)); })
            .finally(() => { if (active) setLoading(false); });
        return () => { active = false; };
    }, [accountKey, localAttempt?.request_id]); // eslint-disable-line react-hooks/exhaustive-deps
    const blocked: PendingNativeAttempt[] = [...serverAttempts, ...(localAttempt && !serverAttempts.some(row => row.request_id === localAttempt.request_id) ? [{ ...localAttempt, status: 'uncertain' }] : [])];
    const reconcile = async () => {
        if (!selected) return;
        const account = { account_type: selected.account_type, broker_id: selected.broker_id, account_id: selected.account_id };
        for (const row of blocked) {
            await reconcileNativeAttempt({ account, request_id: row.request_id, instance_id: info?.instance_id, acknowledgement: '已於券商核對此請求' });
            forgetNativeAttempt(accountKey, row.request_id);
        }
        setServerAttempts([]);
    };
    return { accountKey, blocked, error, open: !!selected && !blocked.length && !loading && !error, reconcile };
}

export function AttemptLockNotice({ lock, disabled, onDone, onError }: {
    lock: ReturnType<typeof useAttemptLock>; disabled: boolean; onDone: (notice: string) => void; onError: (error: string) => void;
}) {
    const [checked, setChecked] = useState(false);
    useEffect(() => setChecked(false), [lock.accountKey, lock.blocked.length]);
    return <>
        {lock.error && <div role='alert'>送出結果核對狀態載入失敗，已停止券商送出；請重新選擇帳戶或重新連線。</div>}
        {lock.blocked.length > 0 && <section className={s.notice} aria-label='送出結果待核對'><div>
            <strong>送出結果尚待核對，已鎖住此帳戶的券商送出</strong>
            <p>請先查詢券商委託／條件單紀錄；不要以新識別碼重送相同意圖。</p>
            {lock.blocked.map(row => <div key={row.request_id}>{row.operation} · {row.request_id} · {row.created_at}</div>)}
            <label><input type='checkbox' checked={checked} onChange={e => setChecked(e.target.checked)} /> 我已於券商核對以上請求的實際結果</label>
            <Button size='sm' variant='outline' disabled={!checked || disabled} onClick={() => {
                lock.reconcile().then(() => { setChecked(false); onDone('已記錄人工核對；未重新送出任何券商委託。'); }, reason => onError(String(reason)));
            }}>記錄核對並解除鎖定</Button>
        </div></section>}
    </>;
}
