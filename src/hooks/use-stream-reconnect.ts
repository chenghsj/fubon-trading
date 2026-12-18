// src/hooks/use-stream-reconnect.ts — 行情串流斷線後重新接回的通知

import { useEffect, useRef } from 'react';
import { getStreamStatus, subscribeStatusStore } from '../lib/stream';

/**
 * 串流從 live 掉線、再回到 live 時呼叫 `onReconnect`（延後 `delayMs`，讓上游先備妥
 * 斷線期間的資料）。斷線期間的成交不會補送，靠即時成交堆出來的畫面要自己重抓。
 * 第一次連上不算重連。
 */
export function useStreamReconnect(onReconnect: () => void, delayMs = 2000) {
    const callback = useRef(onReconnect);
    callback.current = onReconnect;
    useEffect(() => {
        let wasLive = getStreamStatus() === 'live';
        let dropped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unsubscribe = subscribeStatusStore(() => {
            const live = getStreamStatus() === 'live';
            if (live === wasLive) return;
            wasLive = live;
            if (!live) {
                dropped = true;
                clearTimeout(timer);
                return;
            }
            if (!dropped) return;
            dropped = false;
            timer = setTimeout(() => callback.current(), delayMs);
        });
        return () => {
            unsubscribe();
            clearTimeout(timer);
        };
    }, [delayMs]);
}
