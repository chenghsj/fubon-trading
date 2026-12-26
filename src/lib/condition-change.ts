// 券商條件單可能有變動（送出、取消，含結果不明）的跨視窗通知。只是「該重查了」，不帶內容。
const listeners = new Set<() => void>();
const channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('sj-fubon-condition-change') : null;
channel?.addEventListener('message', () => listeners.forEach(l => l()));

export function announceConditionChange() {
    listeners.forEach(l => l());
    try { channel?.postMessage(1); } catch { /* 其他視窗會在下次委託回報或切回視窗時更新 */ }
}
export function onConditionChange(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
import.meta.hot?.dispose(() => channel?.close());
