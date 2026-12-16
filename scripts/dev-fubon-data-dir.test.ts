// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without declarations
import { modeSettingsPath } from './dev-fubon-processes.mjs';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
function fixture(git: 'dir' | 'file') {
    const base = mkdtempSync(path.join(tmpdir(), 'fubon-data-dir-'));
    roots.push(base);
    const root = path.join(base, 'repo'), home = path.join(base, 'home');
    mkdirSync(root);
    if (git === 'dir') mkdirSync(path.join(root, '.git'));
    else writeFileSync(path.join(root, '.git'), 'gitdir: /elsewhere');
    const shared = path.join(home, 'Library/Application Support/Fubon Trading');
    mkdirSync(shared, { recursive: true });
    return { root, home, shared };
}

describe('modeSettingsPath', () => {
    it('keeps a linked worktree on its own file', () => {
        const { root, home, shared } = fixture('file');
        writeFileSync(path.join(shared, '.checkout-data-migrated'), '');
        expect(modeSettingsPath(root, {}, 'darwin', home)).toBe(path.join(root, 'server/.mode-settings.json'));
    });
    it('uses the checkout file until the main checkout has migrated', () => {
        const { root, home, shared } = fixture('dir');
        mkdirSync(path.join(root, 'server'));
        writeFileSync(path.join(root, 'server/.mode-settings.json'), '{}');
        expect(modeSettingsPath(root, {}, 'darwin', home)).toBe(path.join(root, 'server/.mode-settings.json'));
        writeFileSync(path.join(shared, '.checkout-data-migrated'), '');
        expect(modeSettingsPath(root, {}, 'darwin', home)).toBe(path.join(shared, 'mode-settings.json'));
    });
    it('uses the shared file for a main checkout that never had its own', () => {
        const { root, home, shared } = fixture('dir');
        writeFileSync(path.join(shared, 'mode-settings.json'), '{}');
        expect(modeSettingsPath(root, {}, 'darwin', home)).toBe(path.join(shared, 'mode-settings.json'));
    });
    it('uses LOCALAPPDATA on Windows, like the backend', () => {
        const { root, home } = fixture('dir');
        expect(modeSettingsPath(root, { LOCALAPPDATA: '/local' }, 'win32', home)).toBe(path.join('/local', 'Fubon Trading', 'mode-settings.json'));
    });
    it('prefers FUBON_DATA_DIR', () => {
        const { root, home } = fixture('file');
        expect(modeSettingsPath(root, { FUBON_DATA_DIR: '/custom' }, 'darwin', home)).toBe('/custom/mode-settings.json');
    });
});
