// 一個券商帳戶的條件單清單。帳戶就緒時、送出或取消後、委託成交回報後、
// 行情恢復連線與切回視窗時查詢，不定時輪詢；失敗就清掉舊資料，不讓它看起來仍是現況。
import { useCallback, useEffect, useRef, useState } from 'react';
import { onConditionChange } from '../lib/condition-change';
import { fetchConditionList, type ConditionListResult } from '../lib/condition-list';
import { createFubonReconciler } from '../lib/fubon-reconcile';
import { nativeAccountKey, type NativeAccount } from '../lib/native-panels';
import { getStreamStatus, onStreamEvent, subscribeStatusStore } from '../lib/stream';

export interface ConditionListView { loading: boolean; result: ConditionListResult | null; error: string | null }
const NONE: ConditionListView = { loading: false, result: null, error: null };
// 至少要晚於後端共用查詢結果的 0.9 秒
const CHANGE_DELAY_MS = 1000;
const FOLLOW_UP_MS = 6000;
const FOCUS_STALE_MS = 60_000;

export function useConditionList(account: NativeAccount | undefined) {
    const key = account ? nativeAccountKey(account, '') : '';
    const [state, setState] = useState<{ key: string; view: ConditionListView }>({ key: '', view: NONE });
    const reload = useRef<(() => void) | null>(null);
    useEffect(() => {
        if (!account) return;
        let active = true, running = false, dirty = false, stale = false, at = 0;
        const update = (view: ConditionListView | ((old: ConditionListView) => ConditionListView)) => {
            if (active) setState(old => ({ key, view: typeof view === 'function' ? view(old.key === key ? old.view : NONE) : view }));
        };
        const load = async () => {
            if (running) { dirty = true; return; }
            running = true;
            do {
                dirty = stale = false;
                update(old => ({ ...old, loading: true }));
                try { update({ loading: false, result: await fetchConditionList(account), error: null }); }
                catch (reason) { update({ loading: false, result: null, error: reason instanceof Error ? reason.message : String(reason) }); }
                at = Date.now();
            } while (dirty && active);
            running = false;
        };
        reload.current = () => void load();
        const reconcile = createFubonReconciler(load, CHANGE_DELAY_MS);
        // 看不到面板時先記著，切回來再查，把帳務查詢次數留給下單
        const request = (after?: number[]) => {
            if (document.visibilityState === 'hidden') stale = true;
            else reconcile.request(after);
        };
        const onFocus = () => {
            if (document.visibilityState !== 'hidden' && !running && (stale || Date.now() - at > FOCUS_STALE_MS)) reconcile.request();
        };
        let status = getStreamStatus();
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onFocus);
        const stops = [
            onConditionChange(() => request([FOLLOW_UP_MS])),
            onStreamEvent('fubon_reconcile_required', () => request()),
            subscribeStatusStore(() => {
                const next = getStreamStatus();
                if (next === 'live' && status !== 'live') request();
                status = next;
            }),
        ];
        void load();
        return () => {
            active = false;
            reload.current = null;
            reconcile.stop();
            stops.forEach(stop => stop());
            window.removeEventListener('focus', onFocus);
            document.removeEventListener('visibilitychange', onFocus);
        };
    }, [key]); // eslint-disable-line react-hooks/exhaustive-deps -- key 就是帳戶的內容
    const refresh = useCallback(() => reload.current?.(), []);
    const view: ConditionListView = !account ? NONE : state.key === key ? state.view : { ...NONE, loading: true };
    return { view, refresh };
}
