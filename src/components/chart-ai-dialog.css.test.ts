import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { build } from 'vite';
import { vanillaExtractPlugin } from '@vanilla-extract/vite-plugin';

let css: string;
let classes: typeof import('./chart-ai-dialog.css');

function declarations(className: string) {
    const body = new RegExp(`\\.${className.split(' ')[0]}\\s*\\{([^}]*)\\}`).exec(css)?.[1];
    if (body === undefined) throw new Error(`找不到 ${className} 的編譯結果`);
    return Object.fromEntries(body.split(';').flatMap(part => {
        const colon = part.indexOf(':');
        return colon < 0 ? [] : [[part.slice(0, colon).trim(), part.slice(colon + 1).trim()]];
    }));
}

beforeAll(async () => {
    const built = await build({
        configFile: false,
        logLevel: 'silent',
        plugins: [vanillaExtractPlugin({ identifiers: 'debug' })],
        build: { write: false, minify: false, cssCodeSplit: false, lib: {
            entry: path.resolve('src/components/chart-ai-dialog.css.ts'), formats: ['es'],
        } },
    });
    const output = (Array.isArray(built) ? built : [built]).flatMap(bundle => 'output' in bundle ? bundle.output : []);
    const asset = output.find(item => item.type === 'asset' && item.fileName.endsWith('.css'));
    if (!asset || asset.type !== 'asset') throw new Error('AI 分析面板 CSS 編譯沒有產出樣式');
    css = String(asset.source);
    classes = await import('./chart-ai-dialog.css');
}, 30_000);

// jsdom 不做 flex 排版；真實幾何在瀏覽器量，這裡鎖住造成回歸的宣告。
describe('chart AI screenshot sizing', () => {
    it('does not let the scrolling result column squeeze the screenshot away', () => {
        // overflow:hidden makes the flex min-height 0, so it must opt out of shrinking.
        const rule = declarations(classes.screenshotWrap);
        expect(rule.overflow).toBe('hidden');
        expect(rule['flex-shrink']).toBe('0');
    });
});
