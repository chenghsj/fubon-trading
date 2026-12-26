import { expect, it } from 'vitest';
import { BLOCK_META, LAYOUT_PRESETS, sanitizeWorkspace, type Workspace } from './workspace';

const ws = (...types: string[]) => ({
    blocks: types.map(type => ({ id: type, type, pin: null })),
    layout: types.map((type, x) => ({ i: type, x, y: 0, w: 1, h: 1 })),
}) as unknown as Workspace;
const types = (w: Workspace) => w.blocks.map(b => b.type);

it('已有帳務面板時，移除被併入的損益分析與券商交割面板及其格子', () => {
    const out = sanitizeWorkspace(ws('chart', 'dock', 'pnl', 'fubonaccount'));
    expect(types(out)).toEqual(['chart', 'dock']);
    expect(out.layout.map(l => l.i)).toEqual(['chart', 'dock']);
});

it.each(['pnl', 'fubonaccount'])('沒有帳務面板時，%s 原地換成帳務面板', (type) => {
    const out = sanitizeWorkspace(ws('chart', type));
    expect(out.blocks).toEqual([expect.objectContaining({ type: 'chart' }), expect.objectContaining({ id: type, type: 'dock' })]);
    expect(out.layout.find(l => l.i === type)?.x).toBe(1);
});

it('兩個都有但沒有帳務面板時只留一個', () => {
    expect(types(sanitizeWorkspace(ws('pnl', 'fubonaccount')))).toEqual(['dock']);
});

it('富邦智慧條件單原地換成條件單管理，多的不留', () => {
    const out = sanitizeWorkspace(ws('chart', 'conditional', 'fuboncondition', 'dock'));
    expect(out.blocks).toEqual([
        expect.objectContaining({ type: 'chart' }), expect.objectContaining({ id: 'fuboncondition', type: 'conditional' }), expect.objectContaining({ type: 'dock' }),
    ]);
    expect(out.layout.map(l => [l.i, l.x])).toEqual([['chart', 0], ['fuboncondition', 2], ['dock', 3]]);
    expect(sanitizeWorkspace(out)).toBe(out);
    const two = ws('fuboncondition', 'chart');
    two.blocks.push({ id: 'second', type: 'fuboncondition', pin: null });
    expect(types(sanitizeWorkspace(two))).toEqual(['conditional', 'chart']);
});

it('只有條件單管理的版面不動', () => {
    const w = ws('chart', 'conditional');
    expect(sanitizeWorkspace(w)).toBe(w);
});

it('沒有舊面板的版面原物件不動', () => {
    const w = ws('chart', 'dock');
    expect(sanitizeWorkspace(w)).toBe(w);
});

it('內建版面不再放已併入的面板', () => {
    for (const preset of LAYOUT_PRESETS) {
        expect(preset.workspace.blocks.filter(b => BLOCK_META[b.type].retired), preset.name).toEqual([]);
    }
});

it('選單只有一個條件單入口，搜尋「移動鎖利」也找得到', () => {
    const listed = Object.values(BLOCK_META).filter(m => !m.retired && m.label.includes('條件單'));
    expect(listed.map(m => m.label)).toEqual(['條件單管理']);
    expect(listed[0]!.description).toContain('移動鎖利');
});
