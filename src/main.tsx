import './lib/polyfills';
import { prepareFubonSession } from './lib/fubon-session';

// 開發版 React 會無上限累積 performance.measure 紀錄，長開會耗盡分頁記憶體。
if (import.meta.env.DEV) {
    void import('./lib/dev-perf-trim').then(m => m.startDevPerfTrim());
}

const openTerminal = async () => { await import('./terminal'); };
void prepareFubonSession().then(async authorized => {
    if (authorized) await openTerminal();
    else {
        const { showPasskeyGate } = await import('./passkey-gate');
        await showPasskeyGate(openTerminal);
    }
});
