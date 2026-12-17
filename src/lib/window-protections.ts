// src/lib/window-protections.ts — whether this App runs the window
// protection engines (觸價單 trigger engine, 括號單 runtime).
//
// The Fubon App starts neither (src/main.tsx; the status bar says 自動停損停利
// 尚未支援). Then there is no window 停損停利 to end before a 平倉, and no main
// window will ever publish their state: waiting for it would refuse every
// 平倉／反手 as「主視窗的停損停利狀態未更新」.
//
// Each engine's start marks it in every window it is called in (main or
// mirror), before deciding its own role.

let running = false;

export function markWindowProtectionsRunning(): void {
    running = true;
}

export function windowProtectionsRunning(): boolean {
    return running;
}
