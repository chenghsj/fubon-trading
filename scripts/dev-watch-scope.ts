import path from 'node:path';

// Folders inside a checkout that hold no frontend source, relative to its root.
// Other agent sessions keep whole copies of this repository under
// `.claude/worktrees`; the Python service keeps its virtualenv and the broker
// SDK's logs under `server`; `pnpm start` keeps its own state in `.fubon-dev`.
export const NON_FRONTEND_DIRS = ['.claude', '.fubon-dev', 'server/.venv', 'server/log'] as const;

// Predicate for Vite's `server.watch.ignored`: true for files the dev server
// has no reason to watch.
//
// Vite reloads every open page when any watched `tsconfig.json` changes, so a
// worktree created by another session reloaded the terminal that was in use.
//
// The match is anchored at the checkout root on purpose. A worktree's own dev
// server has its root under the main checkout's `.claude/worktrees/<name>`, so
// a glob such as `**/.claude/**` would match every one of its source files.
export function outsideFrontend(root: string): (file: string) => boolean {
    const base = path.resolve(root);
    return (file) => {
        const relative = path.relative(base, path.resolve(file)).split(path.sep).join('/');
        return NON_FRONTEND_DIRS.some((dir) => relative === dir || relative.startsWith(`${dir}/`));
    };
}
