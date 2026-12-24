// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachAxisDragBlock } from './price-bar-lock';

describe('attachAxisDragBlock', () => {
    let host: HTMLDivElement;
    let detach: () => void;
    let locked: boolean;
    let seen: string[]; // 圖表（document 監聽）收到的事件
    const onDocument = (e: Event) => { seen.push(e.type); };
    const types = ['mousedown', 'mousemove', 'mouseup', 'dblclick', 'touchmove'];
    const fire = (type: string, x: number, init: MouseEventInit = {}) =>
        host.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, button: 0, buttons: type === 'mouseup' ? 0 : 1, ...init }));
    const touch = (type: string, xs: number[]) => {
        const e = new Event(type, { bubbles: true });
        Object.assign(e, { touches: xs.map((clientX) => ({ clientX, clientY: 0 })) });
        host.dispatchEvent(e);
    };

    beforeEach(() => {
        host = document.createElement('div');
        document.body.appendChild(host);
        locked = true;
        seen = [];
        detach = attachAxisDragBlock(host, window, (p) => locked && p.clientX >= 100);
        for (const type of types) document.addEventListener(type, onDocument);
    });
    afterEach(() => {
        detach();
        for (const type of types) document.removeEventListener(type, onDocument);
        host.remove();
    });

    it('鎖定時拖曳價格軸：移動不會傳到圖表，按下、放開與雙擊照常', () => {
        fire('mousedown', 120); fire('mousemove', 120); fire('mouseup', 120); fire('dblclick', 120);
        expect(seen).toEqual(['mousedown', 'mouseup', 'dblclick']);
        fire('mousemove', 120); // 放開後恢復
        expect(seen.at(-1)).toBe('mousemove');
    });

    it('未鎖定、或從主圖開始的拖曳不擋', () => {
        fire('mousedown', 20); fire('mousemove', 120); fire('mouseup', 120);
        expect(seen).toEqual(['mousedown', 'mousemove', 'mouseup']);
        locked = false;
        fire('mousedown', 120); fire('mousemove', 120);
        expect(seen.at(-1)).toBe('mousemove');
    });

    it('放開事件遺失：下一次沒按著的移動就恢復', () => {
        fire('mousedown', 120); fire('mousemove', 120, { buttons: 0 });
        expect(seen).toEqual(['mousedown', 'mousemove']);
    });

    it('畫圖物件或委託線接手的按下不擋', () => {
        const take = (e: Event) => e.stopPropagation();
        host.addEventListener('mousedown', take, true);
        const child = host.appendChild(document.createElement('span'));
        child.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 120, button: 0, buttons: 1 }));
        fire('mousemove', 120);
        expect(seen).toEqual(['mousemove']);
    });

    it('觸控單指拖曳價格軸會擋，雙指縮放不擋', () => {
        touch('touchstart', [120]); touch('touchmove', [120]);
        expect(seen).toEqual([]);
        touch('touchstart', [120, 40]); touch('touchmove', [120, 40]);
        expect(seen).toEqual(['touchmove']);
    });
});
