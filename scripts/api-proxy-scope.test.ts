import { expect, it } from 'vitest';
import config from '../vite.config';

// Vite reads a proxy key that starts with ^ as a pattern and any other key as a prefix.
function forwarded(url: string, keys: string[]) {
    return keys.some(key => key.startsWith('^') ? new RegExp(key).test(url) : url.startsWith(key));
}

it('forwards API calls but not a built file whose name starts with api', async () => {
    const resolved = await (config as (env: { mode: string; command: 'serve' }) => unknown)({ mode: 'test', command: 'serve' });
    const keys = Object.keys((resolved as { server: { proxy: Record<string, unknown> } }).server.proxy);
    expect(forwarded('/api/v1/passkeys/status', keys)).toBe(true);
    expect(forwarded('/api/health', keys)).toBe(true);
    // The build is flat, so chunks sit next to index.html; one of them is api-<hash>.js.
    expect(forwarded('/api-Bmqt8FZE.js', keys)).toBe(false);
    expect(forwarded('/apiary.css', keys)).toBe(false);
});
