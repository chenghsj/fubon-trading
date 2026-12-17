import { describe, expect, it, vi } from 'vitest';
import { applyChanges } from './chart-drawing-history';
import type { Drawing } from './chart-drawings';
import { createDrawingSession, type DrawingStorePort } from './drawing-session';

const K = 'TXF';
let rev = 0;
const line = (id: string, price: number): Drawing => ({
    id, tool: 'horizontal', anchors: [{ time: 1, price }], style: { color: '#fff', width: 1, dash: 'solid', opacity: 1 } as Drawing['style'],
    locked: false, hidden: false, createdAt: 0, updatedAt: 0, revision: `${String(++rev).padStart(16, '0')}:t`,
});
const price = (d: Drawing | undefined) => d?.anchors[0]?.price;

/** 記憶體版儲存層：鎖用佇列模擬（runLock 才執行），遠端寫入由 remote() 觸發。 */
function memoryStore() {
    const data = new Map<string, Drawing[]>();
    const locks: (() => void)[] = [];
    let listener: ((key: string, ids: ReadonlySet<string>) => void) | null = null;
    let capture: { key: string; after: Drawing[]; ids: Set<string> } | null = null;
    let start = 0;
    let fail = false;
    const conflictIds = new Set<string>();
    const get = (key: string) => data.get(key) ?? [];
    const put = (key: string, list: Drawing[]) => {
        data.set(key, list);
        if (capture?.key === key) capture.after = list;
    };
    const store = {
        getDrawings: get,
        withWriter: (_w, fn) => fn(),
        captureWrites(key, fn) {
            const before = get(key);
            capture = { key, after: before, ids: new Set() };
            const c = capture;
            try { fn(); } finally { capture = null; }
            return { before, after: c.after, ids: c.ids, conflicted: [...c.ids].some((id) => conflictIds.has(id)) };
        },
        historyStart: () => start,
        applyHistory(step, applied, isCurrent) {
            locks.push(() => {
                if (!isCurrent() || !step.changes.length || fail) return applied(false);
                put(step.key, applyChanges(get(step.key), step.changes, step.side, step.order));
                applied(true);
            });
        },
        cancelChanges(key, originals, remoteIds = new Set()) {
            const keep = originals.filter((o) => !remoteIds.has(o.id));
            put(key, get(key).map((d) => keep.find((o) => o.id === d.id) ? { ...keep.find((o) => o.id === d.id)!, revision: `${String(++rev).padStart(16, '0')}:t` } : d));
            return get(key).filter((d) => originals.some((o) => o.id === d.id));
        },
        subscribeRemote(l) { listener = l; return () => { listener = null; }; },
        noteConflict: vi.fn<() => void>(),
    } satisfies DrawingStorePort;
    return {
        store,
        /** 這個 writer 寫入（被 tx 擷取） */
        write(key: string, list: Drawing[], ids: string[]) {
            put(key, list);
            for (const id of ids) capture?.ids.add(id);
        },
        /** 其他視窗寫入 */
        remote(key: string, list: Drawing[], ids: string[]) {
            data.set(key, list);
            start++;
            listener?.(key, new Set(ids));
        },
        markConflict: (id: string) => conflictIds.add(id),
        /** 鎖內發現步驟已失效（例如其他視窗已改過） */
        failApply: () => { fail = true; },
        runLock: () => locks.splice(0).forEach((f) => f()),
        get: (key: string) => get(key),
        connected: () => listener !== null,
    };
}

function setup(key = K) {
    const mem = memoryStore();
    const onChange = vi.fn();
    const s = createDrawingSession({ store: mem.store, writer: 'w1', currentKey: () => key, onChange });
    const stop = s.connect();
    return { mem, s, onChange, stop };
}

describe('tx：一次同步操作', () => {
    it('只記這個 writer 寫入的物件，可以復原', () => {
        const { mem, s } = setup();
        mem.write(K, [line('a', 1)], []);
        s.tx(K, () => mem.write(K, [line('a', 1), line('b', 2)], ['b']));
        expect(s.canUndo).toBe(true);
        const applied = vi.fn();
        s.undo(applied);
        mem.runLock();
        expect(mem.get(K).map((d) => d.id)).toEqual(['a']);
        expect(applied).toHaveBeenCalledWith(new Set(['a']));
        expect(s.canRedo).toBe(true);
    });

    it('沒有寫入任何物件：不記一步', () => {
        const { s } = setup();
        s.tx(K, () => {});
        expect(s.canUndo).toBe(false);
    });

    it('寫入時才發現同物件的遠端版本：不記一步', () => {
        const { mem, s } = setup();
        mem.markConflict('b');
        s.tx(K, () => mem.write(K, [line('b', 2)], ['b']));
        expect(s.canUndo).toBe(false);
    });
});

describe('復原／重做', () => {
    it('套用中不重入；套用完才能再復原', () => {
        const { mem, s } = setup();
        s.tx(K, () => mem.write(K, [line('a', 1)], ['a']));
        s.tx(K, () => mem.write(K, [line('a', 1), line('b', 2)], ['b']));
        expect(s.undo(() => {})).toBe(true);
        expect(s.busy).toBe(true);
        expect(s.undo(() => {})).toBe(false);
        mem.runLock();
        expect(s.busy).toBe(false);
        expect(s.undo(() => {})).toBe(true);
        mem.runLock();
        expect(mem.get(K)).toEqual([]);
    });

    it('等鎖期間有新操作接手：這一步作廢、不套用，等待期間的新歷史保留', () => {
        const { mem, s } = setup();
        s.tx(K, () => mem.write(K, [line('a', 1)], ['a']));
        s.undo(() => {});
        s.newOperation();
        s.tx(K, () => mem.write(K, [line('a', 1), line('c', 3)], ['c']));
        mem.runLock();
        expect(mem.get(K).map((d) => d.id)).toEqual(['a', 'c']);
        // 作廢的那一步不在重做裡；新的一步仍可復原
        expect(s.canRedo).toBe(false);
        expect(s.canUndo).toBe(true);
    });

    it('套用失敗且沒有新操作接手：清掉該商品的歷史', () => {
        const { mem, s } = setup();
        s.tx(K, () => mem.write(K, [line('a', 1)], ['a']));
        s.tx(K, () => mem.write(K, [line('a', 2)], ['a']));
        s.undo(() => {});
        mem.failApply();
        mem.runLock();
        expect(s.canUndo).toBe(false);
        expect(s.canRedo).toBe(false);
    });
});

describe('遠端改動', () => {
    it('清掉該商品的歷史並通知；別的商品的歷史不受影響', () => {
        const { mem, s } = setup();
        s.tx('OTHER', () => mem.write('OTHER', [line('x', 1)], ['x']));
        s.tx(K, () => mem.write(K, [line('a', 1)], ['a']));
        mem.remote(K, [line('a', 1), line('r', 9)], ['r']);
        expect(mem.store.noteConflict).toHaveBeenCalledTimes(1);
        s.undo(() => {});
        mem.runLock();
        expect(mem.get('OTHER')).toEqual([]);
    });

    it('目前商品的遠端改動也讓等鎖中的復原作廢', () => {
        const { mem, s } = setup();
        s.tx(K, () => mem.write(K, [line('a', 1)], ['a']));
        s.undo(() => {});
        mem.remote(K, [line('a', 1), line('r', 9)], ['r']);
        mem.runLock();
        expect(mem.get(K).map((d) => d.id)).toEqual(['a', 'r']);
    });

    it('進行中的互動被遠端改到同物件：取消；文字編輯另外通知', () => {
        const { mem, s } = setup();
        const drag = vi.fn(), text = vi.fn();
        s.track({ key: K, ids: ['a'], cancel: drag });
        s.track({ key: K, ids: ['t'], cancel: text, noteConflict: true });
        mem.remote(K, [], ['a', 't']);
        expect(drag).toHaveBeenCalledWith(new Set(['a', 't']));
        expect(text).toHaveBeenCalledOnce();
        // 沒有歷史可清：只有文字編輯的通知
        expect(mem.store.noteConflict).toHaveBeenCalledTimes(1);
    });

    it('沒被改到的互動繼續，完成的一步以遠端改動後為起點，可以復原', () => {
        const { mem, s } = setup();
        const cancel = vi.fn();
        const before = [line('a', 1)];
        mem.write(K, before, []);
        const untrack = s.track({ key: K, ids: ['a'], cancel });
        s.startStep(K);
        mem.remote(K, [...before, line('r', 9)], ['r']);
        expect(cancel).not.toHaveBeenCalled();
        const moved = [line('a', 5), mem.get(K)[1]!];
        mem.write(K, moved, ['a']);
        s.record(K, before, moved, ['a']);
        untrack();
        s.undo(() => {});
        mem.runLock();
        expect(price(mem.get(K).find((d) => d.id === 'a'))).toBe(1);
        expect(mem.get(K).some((d) => d.id === 'r')).toBe(true);
    });

    it('別的商品的互動不受影響；結束登記後不再取消', () => {
        const { mem, s } = setup();
        const other = vi.fn(), ended = vi.fn();
        s.track({ key: 'OTHER', ids: ['a'], cancel: other });
        s.track({ key: K, ids: ['a'], cancel: ended })();
        mem.remote(K, [], ['a']);
        expect(other).not.toHaveBeenCalled();
        expect(ended).not.toHaveBeenCalled();
    });

    it('connect 回傳的函式停止接收', () => {
        const { mem, stop } = setup();
        expect(mem.connected()).toBe(true);
        stop();
        expect(mem.connected()).toBe(false);
    });
});

describe('revert：取消已寫入的改動', () => {
    it('還原物件，並把歷史接到還原後的版本（之後復原不會跳過）', () => {
        const { mem, s } = setup();
        s.tx(K, () => mem.write(K, [line('a', 1)], ['a']));
        const original = mem.get(K)[0]!;
        mem.write(K, [line('a', 7)], []);
        const restored = s.revert(K, [original]);
        expect(price(restored[0])).toBe(1);
        s.undo(() => {});
        mem.runLock();
        expect(mem.get(K)).toEqual([]);
    });

    it('遠端已改過的物件保留遠端版本', () => {
        const { mem, s } = setup();
        const original = line('a', 1);
        mem.write(K, [line('a', 9)], []);
        s.revert(K, [original], new Set(['a']));
        expect(price(mem.get(K)[0])).toBe(9);
    });
});
