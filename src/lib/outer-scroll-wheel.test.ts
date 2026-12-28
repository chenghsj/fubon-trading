import { describe, expect, it, vi } from 'vitest';
import { attachOuterScrollWheel } from './outer-scroll-wheel';

function setup(inside = true, scrollHeight = 2000) {
    const listeners = new Map<string, (e: unknown) => void>();
    const target = {
        addEventListener: vi.fn((type: string, fn: (e: never) => void) => { listeners.set(type, fn as (e: unknown) => void); }),
        removeEventListener: vi.fn((type: string) => { listeners.delete(type); }),
    };
    const scroller = { scrollTop: 100, scrollHeight, clientHeight: 800, contains: () => inside };
    const detach = attachOuterScrollWheel(target as unknown as Window, () => scroller);
    const wheel = (init: Partial<WheelEvent>) => {
        const e = { ctrlKey: false, deltaY: 0, deltaMode: 0, target: {}, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...init };
        listeners.get('wheel')?.(e);
        return e;
    };
    const key = (type: 'keydown' | 'keyup', k = 'Control') => listeners.get(type)?.({ key: k });
    return { target, scroller, detach, wheel, key, listeners };
}

describe('attachOuterScrollWheel', () => {
    it('掛在 capture 階段且非 passive，才能搶在面板之前並擋掉頁面縮放', () => {
        const { target } = setup();
        expect(target.addEventListener).toHaveBeenCalledWith('wheel', expect.any(Function), { capture: true, passive: false });
    });

    it('按住 Ctrl 滾動時捲最外層，並攔下事件', () => {
        const { scroller, wheel, key } = setup();
        key('keydown');
        const e = wheel({ ctrlKey: true, deltaY: 40 });
        expect(scroller.scrollTop).toBe(140);
        expect(e.preventDefault).toHaveBeenCalled();
        expect(e.stopPropagation).toHaveBeenCalled();
        wheel({ ctrlKey: true, deltaY: -60 });
        expect(scroller.scrollTop).toBe(80);
    });

    it('以行為單位的滾輪換算成像素', () => {
        const { scroller, wheel, key } = setup();
        key('keydown');
        wheel({ ctrlKey: true, deltaY: 3, deltaMode: 1 });
        expect(scroller.scrollTop).toBe(148);
    });

    it('沒按 Ctrl 的滾輪不介入', () => {
        const { scroller, wheel } = setup();
        const e = wheel({ deltaY: 40 });
        expect(scroller.scrollTop).toBe(100);
        expect(e.preventDefault).not.toHaveBeenCalled();
    });

    it('觸控板縮放手勢（ctrlKey 為 true 但沒按鍵）交還給瀏覽器', () => {
        const { scroller, wheel } = setup();
        const e = wheel({ ctrlKey: true, deltaY: 40 });
        expect(scroller.scrollTop).toBe(100);
        expect(e.preventDefault).not.toHaveBeenCalled();
    });

    it('放開 Ctrl 或視窗失焦後不再介入', () => {
        const { scroller, wheel, key, listeners } = setup();
        key('keydown');
        key('keyup');
        wheel({ ctrlKey: true, deltaY: 40 });
        key('keydown');
        listeners.get('blur')?.({});
        wheel({ ctrlKey: true, deltaY: 40 });
        expect(scroller.scrollTop).toBe(100);
    });

    it('游標不在工作區內（對話框）時不介入', () => {
        const { scroller, wheel, key } = setup(false);
        key('keydown');
        const e = wheel({ ctrlKey: true, deltaY: 40 });
        expect(scroller.scrollTop).toBe(100);
        expect(e.preventDefault).not.toHaveBeenCalled();
    });

    it('版面沒有超出視窗時不介入，頁面縮放照舊', () => {
        const { scroller, wheel, key } = setup(true, 800);
        key('keydown');
        const e = wheel({ ctrlKey: true, deltaY: 40 });
        expect(scroller.scrollTop).toBe(100);
        expect(e.preventDefault).not.toHaveBeenCalled();
        expect(e.stopPropagation).not.toHaveBeenCalled();
    });

    it('卸載後移除所有監聽', () => {
        const { detach, listeners } = setup();
        detach();
        expect(listeners.size).toBe(0);
    });
});
