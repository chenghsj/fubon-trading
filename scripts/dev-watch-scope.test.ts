import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveConfig } from 'vite';
import { outsideFrontend } from './dev-watch-scope';

const ROOT = path.resolve('/work/fubon-trading');
const at = (...parts: string[]) => path.join(ROOT, ...parts);

describe('開發伺服器的監看範圍', () => {
    const ignored = outsideFrontend(ROOT);

    it('其他 session 的 worktree 不在監看範圍內', () => {
        expect(ignored(at('.claude'))).toBe(true);
        expect(ignored(at('.claude', 'worktrees', 'other', 'tsconfig.json'))).toBe(true);
        expect(ignored(at('.claude', 'worktrees', 'other', 'index.html'))).toBe(true);
        expect(ignored(at('.claude', 'worktrees', 'other', 'src', 'App.tsx'))).toBe(true);
    });

    it('Python 服務的虛擬環境、SDK 記錄與啟動狀態不在監看範圍內', () => {
        expect(ignored(at('server', '.venv', 'lib', 'python3.13', 'site.py'))).toBe(true);
        expect(ignored(at('server', 'log', 'program.log.20260102'))).toBe(true);
        expect(ignored(at('.fubon-dev', '5179-21323.json'))).toBe(true);
    });

    it('前端原始碼與專案自己的設定仍然監看', () => {
        for (const file of [
            at('src', 'App.tsx'), at('index.html'), at('tsconfig.json'), at('tsconfig.app.json'),
            at('vite.config.ts'), at('package.json'), at('docs', 'index.html'), at('server', 'fubon_bridge', 'app.py'),
        ]) {
            expect(ignored(file), file).toBe(false);
        }
    });

    it('只比對根目錄下的資料夾，名稱相近或位置不同的不受影響', () => {
        expect(ignored(at('.claude-notes.md'))).toBe(false);
        expect(ignored(at('src', '.claude', 'panel.tsx'))).toBe(false);
        expect(ignored(at('src', 'server', 'log', 'view.tsx'))).toBe(false);
        expect(ignored(at('server', 'logs.py'))).toBe(false);
        expect(ignored(path.resolve('/elsewhere/.claude/worktrees/x/tsconfig.json'))).toBe(false);
    });

    it('worktree 自己的開發伺服器照常監看自己的原始碼', () => {
        // Its root sits under the main checkout's `.claude/worktrees`.
        const worktree = at('.claude', 'worktrees', 'feature');
        const inWorktree = outsideFrontend(worktree);
        expect(inWorktree(path.join(worktree, 'src', 'App.tsx'))).toBe(false);
        expect(inWorktree(path.join(worktree, 'tsconfig.json'))).toBe(false);
        expect(inWorktree(path.join(worktree, '.claude', 'worktrees', 'nested', 'tsconfig.json'))).toBe(true);
        expect(inWorktree(path.join(worktree, 'server', 'log', 'client.log'))).toBe(true);
    });

    it('Windows 路徑：監看器回報正斜線，根目錄是反斜線', () => {
        const onWindows = outsideFrontend('C:\\work\\fubon-trading', path.win32);
        expect(onWindows('C:/work/fubon-trading/.claude/worktrees/other/tsconfig.json')).toBe(true);
        expect(onWindows('C:\\work\\fubon-trading\\server\\log\\program.log')).toBe(true);
        expect(onWindows('c:/work/fubon-trading/.fubon-dev/5179-21323.json')).toBe(true);
        expect(onWindows('C:/work/fubon-trading/src/App.tsx')).toBe(false);
        expect(onWindows('C:/work/fubon-trading/tsconfig.json')).toBe(false);
        expect(onWindows('D:/work/fubon-trading/.claude/worktrees/other/tsconfig.json')).toBe(false);
    });

    it('repo 的 vite.config 把這個範圍交給 dev 監看器', async () => {
        const configFile = path.resolve(__dirname, '../vite.config.ts');
        const root = path.dirname(configFile);
        const dev = await resolveConfig({ configFile, logLevel: 'silent' }, 'serve', 'development');
        const rules = [dev.server.watch?.ignored ?? []].flat();
        const skips = (file: string) => rules.some((rule) => typeof rule === 'function' && rule(file));
        expect(skips(path.join(root, '.claude', 'worktrees', 'other', 'tsconfig.json'))).toBe(true);
        expect(skips(path.join(root, 'server', 'log', 'program.log.20260102'))).toBe(true);
        expect(skips(path.join(root, 'tsconfig.json'))).toBe(false);
        expect(skips(path.join(root, 'src', 'App.tsx'))).toBe(false);
    }, 30_000);
});
