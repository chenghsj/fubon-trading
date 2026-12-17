// src/lib/drawing-session.ts — 一張圖（writer）的畫圖操作生命週期（CONTEXT.md
// 「畫圖操作」）。不依賴 React：
//   - 操作序號：新操作接手時，還在等鎖的復原／重做步驟作廢
//   - tx：一次同步操作，只記這個 writer 實際寫入的物件；寫入時才發現遠端
//     衝突就不記
//   - 復原／重做：一次只套用一步（套用中不重入）；失敗時只在沒有新操作接手
//     時清掉該商品的歷史
//   - 進行中的互動（拖曳、文字編輯）：登記後，遠端改到同物件就取消它；
//     沒受影響的互動繼續，完成後的一步以已觀察的遠端改動為歷史起點
//
// 儲存層由呼叫端注入（正式環境：chart-drawings；測試：記憶體版）。
import { DrawingHistory, type HistoryStep } from './chart-drawing-history';
import type { Drawing } from './chart-drawings';

/** session 用到的儲存層操作。 */
export interface DrawingStorePort {
    getDrawings(key: string): Drawing[];
    /** 以 writer 身分執行同步寫入 */
    withWriter<T>(writer: string, fn: () => T): T;
    /** 擷取 fn 期間這個 writer 寫入的物件；conflicted＝其中有物件同時被遠端改過 */
    captureWrites(key: string, fn: () => void): { before: Drawing[]; after: Drawing[]; ids: ReadonlySet<string>; conflicted: boolean };
    /** 已觀察到的遠端改動的版本起點 */
    historyStart(): number;
    /** 在鎖內套用一步歷史；isCurrent 為 false 時放棄 */
    applyHistory(step: HistoryStep, applied: (success: boolean) => void, isCurrent: () => boolean): void;
    /** 把物件還原成 originals（遠端已改過的 remoteIds 保留遠端版本），回傳還原後的物件 */
    cancelChanges(key: string, originals: Drawing[], remoteIds?: ReadonlySet<string>): Drawing[];
    /** 其他 writer 改了某商品的哪些物件 */
    subscribeRemote(listener: (key: string, ids: ReadonlySet<string>) => void, writer: string): () => void;
    /** 通知使用者復原紀錄因其他視窗的改動而清除 */
    noteConflict(): void;
}

/** 進行中的互動（拖曳或文字編輯）。 */
export interface DrawingInteraction {
    key: string;
    ids: readonly string[];
    /** 遠端改到這些物件時取消；remoteIds 是遠端改到的物件 */
    cancel(remoteIds: ReadonlySet<string>): void;
    /** 因遠端改動被取消時要通知使用者（文字編輯） */
    noteConflict?: boolean;
}

export interface DrawingSession {
    readonly writer: string;
    readonly canUndo: boolean;
    readonly canRedo: boolean;
    /** 以這個 writer 寫入 */
    write<T>(fn: () => T): T;
    /** 新操作接手：還在等鎖的復原／重做步驟作廢 */
    newOperation(): void;
    /** 一次同步操作：只記這個 writer 實際寫入的物件 */
    tx(key: string, fn: () => void, tag?: string): void;
    /** 一步開始前：以目前已觀察的遠端改動為這個商品的歷史起點 */
    startStep(key: string): void;
    /** 記一步：只記 ids 這些物件 */
    record(key: string, before: Drawing[], after: Drawing[], ids: Iterable<string>): void;
    /** 取消已寫入的改動（拖曳、文字），並把歷史接到還原後的版本 */
    revert(key: string, originals: Drawing[], remoteIds?: ReadonlySet<string>): Drawing[];
    /** 套用中回 false；`applied` 在套用結束時收到該商品目前的物件 id */
    undo(applied: (ids: ReadonlySet<string>) => void): boolean;
    redo(applied: (ids: ReadonlySet<string>) => void): boolean;
    readonly busy: boolean;
    /** 登記進行中的互動；回傳結束登記的函式 */
    track(interaction: DrawingInteraction): () => void;
    /** 清掉歷史（切換商品）；key 省略＝全部 */
    clear(key?: string): void;
    /** 開始接收其他 writer 的改動；回傳停止接收的函式（React effect 用） */
    connect(): () => void;
}

export function createDrawingSession(opts: {
    store: DrawingStorePort;
    writer: string;
    /** 目前畫面上的商品鍵 */
    currentKey: () => string;
    /** 可復原／可重做狀態可能變了 */
    onChange: () => void;
}): DrawingSession {
    const { store, writer, currentKey, onChange } = opts;
    const history = new DrawingHistory();
    const interactions = new Set<DrawingInteraction>();
    let sequence = 0;
    let busy = false;
    let pending: { sequence: number; step: HistoryStep } | null = null;

    const write = <T,>(fn: () => T): T => store.withWriter(writer, fn);

    const newOperation = () => {
        // 待套用步驟已移入另一個 stack；新操作接手時移除這一步。
        if (pending?.sequence === sequence) {
            history.discard(pending.step);
            onChange();
        }
        sequence++;
    };

    const startStep = (key: string) => history.begin(key, store.historyStart());

    const apply = (step: HistoryStep | null, applied: (ids: ReadonlySet<string>) => void) => {
        if (!step) return;
        // 鎖內檢查整個商品與操作序號；保留等待期間新建的歷史。
        busy = true;
        const at = sequence;
        pending = { sequence: at, step };
        write(() => store.applyHistory(step, (success) => {
            if (!success && at === sequence) history.clear(step.key);
            applied(new Set(store.getDrawings(step.key).map((d) => d.id)));
            onChange();
            busy = false;
            pending = null;
        }, () => at === sequence));
    };

    const onRemote = (key: string, ids: ReadonlySet<string>) => {
        const current = key === currentKey();
        if (current) sequence++;
        const changed = history.clear(key);
        for (const i of [...interactions]) {
            if (i.key !== key || !i.ids.some((id) => ids.has(id))) continue;
            i.cancel(ids);
            if (i.noteConflict) store.noteConflict();
        }
        // 未受影響的互動繼續；完成後的新一步以已觀察遠端改動為歷史起點。
        if (current && interactions.size) startStep(key);
        if (changed) {
            store.noteConflict();
            onChange();
        }
    };

    return {
        writer,
        get canUndo() { return history.canUndo; },
        get canRedo() { return history.canRedo; },
        get busy() { return busy; },
        write,
        newOperation,
        tx(key, fn, tag) {
            const { before, after, ids, conflicted } = write(() => store.captureWrites(key, fn));
            // 同步回呼中的遠端取消已被觀察；新歷史從這個起點開始。
            startStep(key);
            // 同步期間才發現同物件的遠端版本，仍不能建立跨越該版本的歷史。
            if (ids.size && !conflicted) {
                history.push(key, before, after, tag, undefined, ids, true);
                onChange();
            }
        },
        startStep,
        record(key, before, after, ids) {
            history.push(key, before, after, undefined, undefined, ids);
            onChange();
        },
        revert(key, originals, remoteIds) {
            const restored = write(() => store.cancelChanges(key, originals, remoteIds));
            for (const original of originals) {
                const d = restored.find((x) => x.id === original.id);
                if (d) history.rebase(key, original, d);
            }
            return restored;
        },
        undo(applied) {
            if (busy) return false;
            apply(history.undo(), applied);
            return true;
        },
        redo(applied) {
            if (busy) return false;
            apply(history.redo(), applied);
            return true;
        },
        track(interaction) {
            interactions.add(interaction);
            return () => { interactions.delete(interaction); };
        },
        clear(key) {
            history.clear(key);
            onChange();
        },
        connect() {
            return store.subscribeRemote(onRemote, writer);
        },
    };
}
