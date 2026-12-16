// 停損停利免確認的開關。預設關閉；只存在這個瀏覽器，刻意不納入設定備份。
// 不 import 任何下單路徑的模組：下單設定面板會載入這個檔案。
import { useSyncExternalStore } from 'react';

const KEY = 'sj-fubon-exit-no-confirm';
const listeners = new Set<() => void>();
let memory: boolean | null = null;

function read(): boolean {
    try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
}
export function getExitNoConfirm(): boolean {
    return memory ??= read();
}
export function setExitNoConfirm(on: boolean) {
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
export function useExitNoConfirm(): boolean {
    return useSyncExternalStore(subscribe, getExitNoConfirm);
}

