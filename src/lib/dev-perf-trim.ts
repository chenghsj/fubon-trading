// src/lib/dev-perf-trim.ts
//
// React 19.2 的開發版每次 commit 都會對每個重繪的元件呼叫
// performance.measure()，並在 detail 附上 props 差異，供 DevTools 的
// Performance 軌道使用。瀏覽器的 User Timing 紀錄沒有上限、也不會自動清除；
// 即時報價讓畫面整天重繪，長時間開著的 dev App 會把紀錄累積到分頁記憶體
// 耗盡（Chrome「糟糕！」錯誤代碼 5，伺服器紀錄出現
// "DataCloneError: Failed to execute 'measure' on 'Performance' … out of memory"）。
//
// 這裡只在開發模式定期清掉 mark／measure。App 本身不使用 User Timing；
// DevTools 錄製中的 trace 在錄製當下已取得事件，清除不影響已錄到的內容。

export const DEV_PERF_TRIM_INTERVAL_MS = 60_000;

type PerfLike = Pick<Performance, 'clearMarks' | 'clearMeasures'>;

export function startDevPerfTrim(
    perf: PerfLike | null = globalThis.performance ?? null,
    intervalMs: number = DEV_PERF_TRIM_INTERVAL_MS,
): () => void {
    if (
        !perf ||
        typeof perf.clearMeasures !== 'function' ||
        typeof perf.clearMarks !== 'function'
    ) {
        return () => {};
    }
    const timer = setInterval(() => {
        perf.clearMeasures();
        perf.clearMarks();
    }, intervalMs);
    return () => clearInterval(timer);
}
