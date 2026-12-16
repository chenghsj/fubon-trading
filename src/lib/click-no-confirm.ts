// 富邦正式交易的「點價買賣免確認」。只適用閃電下單點價／市價鈕與圖表點價買賣
// （送單來源為 point），其他手動路徑照常確認。
// 預設關閉；只存在這個瀏覽器，刻意不納入設定備份。
import { useSyncExternalStore } from 'react';
import { knownServerInfo } from './server-info-store';
import { brokerCapabilities } from './broker-capabilities';

const KEY = 'sj-fubon-click-no-confirm';
const listeners = new Set<() => void>();
let memory: boolean | null = null;

function read(): boolean {
    try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}
export function getClickNoConfirm(): boolean {
    return memory ??= read();
}
export function setClickNoConfirm(on: boolean) {
    memory = on;
    try {
        if (on) localStorage.setItem(KEY, '1'); else localStorage.removeItem(KEY);
    } catch { /* 存不了時本視窗照樣生效 */ }
    listeners.forEach(l => l());
}
function subscribe(listener: () => void) {
    listeners.add(listener);
    // 其他視窗關掉開關時立刻跟著關
    const onStorage = (e: StorageEvent) => { if (e.key === KEY || e.key === null) { memory = read(); listener(); } };
    window.addEventListener('storage', onStorage);
    return () => { listeners.delete(listener); window.removeEventListener('storage', onStorage); };
}
export function useClickNoConfirm(): boolean {
    return useSyncExternalStore(subscribe, getClickNoConfirm);
}

/** 開關開著，而且確定目前是富邦正式交易（模式不明一律不算）。 */
export function clickNoConfirmActive(): boolean {
    return getClickNoConfirm() && brokerCapabilities(knownServerInfo()).clickNoConfirm;
}

// 確認視窗原本一次只開一筆，順帶擋住連點；免確認時由這裡擋（每個視窗各自一把鎖）
export const CLICK_COOLDOWN_MS = 600;
let inFlight = false;
let readyAt = 0;

export async function withClickLock<T>(send: () => Promise<T>): Promise<T> {
    if (inFlight || Date.now() < readyAt) {
        throw Object.assign(new Error('免確認：上一筆點價委託剛送出，這一下沒有送出，請稍候再點'), { mutationNotStarted: true as const });
    }
    inFlight = true;
    readyAt = Date.now() + CLICK_COOLDOWN_MS;
    try {
        return await send();
    } finally {
        inFlight = false;
        // 券商回得慢時，冷卻要從回來那一刻重新起算
        readyAt = Date.now() + CLICK_COOLDOWN_MS;
    }
}
