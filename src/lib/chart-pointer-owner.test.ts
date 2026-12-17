import { describe, expect, it } from 'vitest';
import { onPriceAxis, pointerOwner, pointerOwnerMayClickChart, type PointerFacts, type PointerOwner } from './chart-pointer-owner';

const base: PointerFacts = {
    onOverlay: false,
    drawingToolArmed: false,
    tradeArmed: false,
    drawingBusy: false,
    orderLineNear: null,
    onPriceAxis: false,
    drawingLabelAtPointer: false,
    drawingHit: () => false,
};
const line = { draggable: true };
const fixedLine = { draggable: false };

describe('指標擁有者優先順序：浮動 UI → 畫圖工具 → 點價武裝 → 畫圖忙碌 → 委託線 → 畫圖物件 → 圖表', () => {
    const cases: [string, Partial<PointerFacts>, PointerOwner][] = [
        ['空白圖表', {}, 'chart'],
        ['浮動 UI 蓋在委託線與畫圖上', { onOverlay: true, drawingToolArmed: true, tradeArmed: true, orderLineNear: line }, 'overlay'],
        ['武裝畫圖工具時按在委託線上 → 畫線，不改價', { drawingToolArmed: true, orderLineNear: line }, 'drawing'],
        ['武裝畫圖工具時在價格軸標籤上 → 仍屬畫圖', { drawingToolArmed: true, orderLineNear: line, onPriceAxis: true }, 'drawing'],
        ['點價武裝、空白處 → 下單', { tradeArmed: true }, 'trade'],
        ['點價武裝、按在畫圖物件上 → 畫圖讓出，下單', { tradeArmed: true, drawingHit: () => true }, 'trade'],
        ['點價武裝、按在委託線上 → 吃掉', { tradeArmed: true, orderLineNear: line }, 'blocked'],
        ['點價武裝、按在不能拖的委託線（防拖／零股）上 → 吃掉', { tradeArmed: true, orderLineNear: fixedLine }, 'blocked'],
        ['點價武裝、畫圖忙碌 → 武裝優先', { tradeArmed: true, drawingBusy: true }, 'trade'],
        ['畫圖忙碌、繪圖區的委託線 → 畫圖', { drawingBusy: true, orderLineNear: line }, 'drawing'],
        ['畫圖忙碌、價格軸上的委託線標籤 → 委託線', { drawingBusy: true, orderLineNear: line, onPriceAxis: true }, 'orderLine'],
        ['畫圖忙碌、委託線標籤壓在畫圖標籤上 → 畫圖', { drawingBusy: true, orderLineNear: line, onPriceAxis: true, drawingLabelAtPointer: true }, 'drawing'],
        ['畫圖忙碌、空白處 → 畫圖（取消選取）', { drawingBusy: true }, 'drawing'],
        ['委託線壓在未選取的畫圖物件上 → 委託線', { orderLineNear: line, drawingHit: () => true }, 'orderLine'],
        ['價格軸上的委託線標籤 → 委託線', { orderLineNear: line, onPriceAxis: true }, 'orderLine'],
        ['價格軸上委託線標籤壓在畫圖標籤上 → 不歸委託線', { orderLineNear: line, onPriceAxis: true, drawingLabelAtPointer: true }, 'chart'],
        ['防拖／零股委託線上、未武裝 → 穿透給下面的畫圖物件', { orderLineNear: fixedLine, drawingHit: () => true }, 'drawing'],
        ['防拖／零股委託線上、未武裝 → 穿透給圖表', { orderLineNear: fixedLine }, 'chart'],
        ['未選取的畫圖物件 → 畫圖', { drawingHit: () => true }, 'drawing'],
    ];
    it.each(cases)('%s', (_name, facts, owner) => {
        expect(pointerOwner({ ...base, ...facts })).toBe(owner);
    });

    it('有更高優先的擁有者時不做畫圖物件命中測試（滑過時不必 pick）', () => {
        let picked = 0;
        const drawingHit = () => (picked++, true);
        pointerOwner({ ...base, orderLineNear: line, drawingHit });
        pointerOwner({ ...base, tradeArmed: true, drawingHit });
        pointerOwner({ ...base, drawingBusy: true, drawingHit });
        expect(picked).toBe(0);
    });
});

describe('擁有者與圖表點擊', () => {
    it.each([
        ['trade', true], ['chart', true],
        ['drawing', false], ['blocked', false], ['orderLine', false], ['overlay', false],
    ] as const)('%s → 點擊可下單／帶入價格=%s', (owner, may) => {
        expect(pointerOwnerMayClickChart(owner)).toBe(may);
    });
});

describe('價格軸區', () => {
    it('只有價格軸本身，不含繪圖區', () => {
        expect(onPriceAxis(739, 800, 60)).toBe(false);
        expect(onPriceAxis(740, 800, 60)).toBe(true);
        expect(onPriceAxis(799, 800, 0)).toBe(false);
    });
});
