// Browser acceptance of dragging a broker 條件單 line on the real CandleChart + lightweight-charts.
// Every API answer is a fixture in this script: no backend, no broker, no user account or port.
// Usage: node scripts/verify-condition-line-drag.mjs   (needs Chrome; artifacts path is printed)
import { chromium, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp('/private/tmp/fubon-condition-line-drag-');
const artifacts = process.env.CONDITION_DRAG_ARTIFACTS || temporary;
const port = Number(process.env.CONDITION_DRAG_PORT || 6193), origin = `http://localhost:${port}`;
const checks = [], errors = [], blocked = [];
let browser, vite, page, logs = '';

const day = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const LAST = 20000;
const history = { datetime: [], Open: [], High: [], Low: [], Close: [], Volume: [] };
for (let i = 0; i < 240; i++) {
    const price = 20150 + Math.sin(i / 11) * 420;
    history.datetime.push(new Date(Date.UTC(2026, 10, 17, 1, i)).toISOString().slice(0, 19));
    history.Open.push(price - 15); history.High.push(price + 40); history.Low.push(price - 40);
    history.Close.push(i === 239 ? LAST : price + 10); history.Volume.push(100 + i % 17 * 30);
}
const contract = { security_type: 'FUT', exchange: 'TAIFEX', code: 'TMFA7', target_code: null, region: 'TW', name: '微型臺指01', root: 'TMF',
    reference: LAST, limit_up: 22000, limit_down: 18000, delivery_date: day(20), multiplier: 10, tick: 1, tick_rule: 'index' };
const account = { account_type: 'F', broker_id: 'QA2', account_id: 'FUTURE-01', signed: true, person_id: '', username: 'QA' };

// ---- the fake broker ----
const broker = { conditions: [], actions: [], created: 0, lineReads: 0, newState: 'comparing', refuseCancel: false };
const condition = (guid, price, extra = {}) => ({
    id: `${guid}:0`, guid, kind: 'take', basis: '成交價', comparison: '>=', price, combined: false, side: 'Sell', quantity: 2, unit: '口',
    session: 'regular', state: 'comparing', status: '洗價中(Y)', end: day(5), adjustable: true, ...extra,
});
function reset(...conditions) {
    Object.assign(broker, { conditions, actions: [], newState: 'comparing', refuseCancel: false });
}
function act(body) {
    broker.actions.push(body.operation === 'condition_cancel' ? `cancel ${body.guid} ${body.session}` : `create ${body.triggers[0].value}`);
    if (body.operation === 'condition_cancel') {
        if (broker.refuseCancel) return { rows: [{ advisory: '成功筆數:0,失敗筆數:1!' }] };
        broker.conditions = broker.conditions.filter(c => c.guid !== body.guid);
        return { rows: [{ advisory: '成功筆數:1,失敗筆數:0!' }] };
    }
    const guid = `NEW-${++broker.created}`, state = broker.newState;
    if (state !== 'missing') {
        broker.conditions = [...broker.conditions, condition(guid, body.triggers[0].value, {
            end: body.end, quantity: body.quantity, session: body.session, state, adjustable: state === 'comparing',
            status: state === 'comparing' ? '洗價中(Y)' : '未生效(W)',
        })];
    }
    return { rows: [{ guid }] };
}
function answer(pathname, body) {
    if (pathname.endsWith('/kbars')) return history;
    if (pathname.endsWith('/info')) return { broker: 'fubon', mode: 'sandbox', connected: true, market_connected: true, native_panel_api: 1, native_condition_exit: 1, instance_id: 'drag-qa', session: 'regular', max_order_quantity: 10 };
    if (pathname.endsWith('/health')) return { status: 'ok', mode: 'sandbox' };
    if (pathname.endsWith('/native/accounts')) return [{ ...account, label: 'QA 期權', environment: 'sandbox' }];
    if (pathname.endsWith('/auth/accounts')) return [account];
    if (pathname.endsWith('/condition_lines')) { broker.lineReads++; return { conditions: broker.conditions, unreadable: 0, failed: [], fetched_at: new Date().toISOString() }; }
    if (pathname.endsWith('/native/draft/validate')) return { message: 'ok', submitted: false, valid: true };
    if (pathname.endsWith('/native/action')) return { operation: body.operation, source: 'fubon', submitted: true, ...act(body) };
    if (/\/(order\/trades|portfolio\/position_unit|native\/attempts)$/.test(pathname)) return [];
    if (pathname.endsWith('/tick-bands/index')) return { region: 'TW', security_type: 'FUT', rule: 'index', basis: 'price', bands: [{ min: 0, max: null, tick: 1 }] };
    if (/\/stream\/(?:un)?subscribe(?:\/|$)/.test(pathname)) return { subscribed: true };
    return undefined;
}

// ---- the page ----
const frames = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const series = `window.__qaCharts.at(-1).panes()[0].getSeries().find(s => s.seriesType() === 'Candlestick')`;
/** Titles and prices of the 條件單 lines the chart draws now. */
const drawn = page => page.evaluate(new Function(`return ${series}.priceLines().map(l => l.options()).filter(o => String(o.title).startsWith('富邦')).map(o => [o.title, o.price]);`));
async function point(page, price) {
    const at = await page.evaluate(new Function('price', `
        const pane = window.__qaCharts.at(-1).panes()[0].getHTMLElement().getBoundingClientRect();
        const y = Math.round(pane.top + ${series}.priceToCoordinate(price));
        // 一個像素不只一點：放開的價位以圖表從這個像素讀回來的為準
        return { x: Math.round(pane.left + pane.width / 2), y, top: pane.top, bottom: pane.bottom, price: Math.round(${series}.coordinateToPrice(y - pane.top)) };`), price);
    expect(at.y, `price ${price} must be inside the pane`).toBeGreaterThan(at.top + 4);
    expect(at.y).toBeLessThan(at.bottom - 4);
    return at;
}
const cursor = page => page.evaluate(new Function(`return window.__qaCharts.at(-1).chartElement().parentElement.style.cursor;`));
async function drag(page, from, to, { release = true, before } = {}) {
    const a = await point(page, from), b = await point(page, to);
    await page.mouse.move(a.x, a.y); await frames(page);
    const shown = await cursor(page);
    await page.mouse.down();
    for (let step = 1; step <= 8; step++) await page.mouse.move(a.x, a.y + (b.y - a.y) * step / 8);
    await frames(page);
    await before?.();
    if (release) { await page.mouse.up(); await frames(page); }
    return { cursor: shown, price: b.price };
}
const money = price => price.toLocaleString('en-US');
const dialog = page => page.getByRole('dialog');
const shot = (page, name) => page.screenshot({ path: path.join(artifacts, `${name}.png`), animations: 'disabled' });
const confirm = page => dialog(page).getByRole('button', { name: /確認調整，送出至 Sandbox/ });

async function run() {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' });
    await context.addInitScript(() => {
        window.__qaCharts = []; window.__qaStreams = [];
        window.EventSource = class extends EventTarget {
            static CONNECTING = 0; static OPEN = 1; static CLOSED = 2; readyState = 1;
            constructor(url) { super(); this.url = String(url); window.__qaStreams.push(this); setTimeout(() => this.onopen?.(new Event('open')), 0); }
            close() { this.readyState = 2; }
        };
    });
    await context.route('**/*', async route => {
        const req = route.request(), u = new URL(req.url());
        if (/^\/api(?:\/|$)/.test(u.pathname)) {
            const body = answer(u.pathname, req.method() === 'POST' ? req.postDataJSON() : null);
            if (body === undefined) { blocked.push(`${req.method()} ${u.pathname}`); return route.abort('blockedbyclient'); }
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        }
        if (u.origin === origin && u.pathname === '/__qa_condition_drag') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><meta charset="utf-8"><script type="module">import R from "/@react-refresh";R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;window.__qaReady=true;</script></head><body><div id="root" style="position:fixed;inset:8px;display:flex;flex-direction:column"></div></body></html>' });
        if (u.origin === origin && req.method() === 'GET' && /^\/(?:src\/|node_modules\/|@|favicon)/.test(u.pathname)) return route.continue();
        blocked.push(`${req.method()} ${req.url()}`); return route.abort('blockedbyclient');
    });
    page = await context.newPage(); page.on('pageerror', error => errors.push(String(error)));
    reset(condition('OLD', 20300));
    await page.goto(origin + '/__qa_condition_drag'); await page.waitForFunction(() => window.__qaReady);
    await page.evaluate(async ({ contract }) => {
        await import('/src/index.css');
        const { React, createRoot } = await import('/src/__qa_chart_runtime.ts');
        const theme = await import('/src/lib/theme-store.ts'); theme.setThemeSettings({ mode: 'dark', fontScale: 1 }); theme.initTheme();
        const { primeContract } = await import('/src/lib/contracts-cache.ts'); primeContract(contract);
        // App 外殼平常會做的事：讀服務資訊（模式決定能不能送券商條件單）；串流重連會清掉它，清掉就再讀
        const api = await import('/src/lib/shioaji.ts'), known = await import('/src/lib/server-info-store.ts');
        known.subscribeServerInfo(() => { if (!known.knownServerInfo()) void api.fetchInfo().catch(() => {}); });
        await api.fetchInfo();
        // 通知沒有畫面（只掛圖表）：留在頁面上給腳本讀
        const trade = await import('/src/lib/trade.ts'); window.__qaNotices = []; trade.onNotice(n => window.__qaNotices.push(n));
        const { CandleChart } = await import('/src/components/candle-chart.tsx');
        createRoot(document.getElementById('root')).render(React.createElement(CandleChart, { contract, interval: '1m', showHighLow: false }));
    }, { contract });
    await expect.poll(() => page.evaluate(new Function(`return ${series}?.data().length;`)), { timeout: 30000 }).toBe(240);
    // 一筆成交：圖表要有現價才能判斷新觸發價會不會立刻觸發
    await expect.poll(() => page.evaluate(() => window.__qaStreams.length)).toBeGreaterThan(0);
    await page.evaluate(({ code, last }) => {
        const data = JSON.stringify({ code, date: '2026/11/17', time: '09:00:00.000000', close: String(last), open: String(last), high: String(last), low: String(last),
            avg_price: String(last), volume: 1, total_volume: 1, tick_type: 0, price_chg: '0', pct_chg: '0', simtrade: false });
        for (const stream of window.__qaStreams) stream.dispatchEvent(new MessageEvent('tick_fop', { data }));
    }, { code: contract.code, last: LAST });
    await expect.poll(() => drawn(page), { timeout: 15000 }).toEqual([['富邦停利 ≥ 賣2口 日盤 ' + `至${Number(day(5).slice(5, 7))}/${Number(day(5).slice(8, 10))} ⠿`, 20300]]);
    await frames(page); await shot(page, '1-line-with-grip'); checks.push('adjustable-line-is-marked');

    // 1. 拖到新價位 → 確認 → 先建立、看到比對中、才取消舊的
    const first = await drag(page, 20300, 20420);
    expect(first.cursor).toBe('ns-resize'); expect(Math.abs(first.price - 20420)).toBeLessThan(5);
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole('heading')).toHaveText('調整停利條件單 · TMFA7 微型臺指01');
    await expect(dialog(page)).toContainText(`觸發價由 ≥ 20,300 改為 ≥ ${money(first.price)}`);
    await expect(dialog(page).getByLabel('有效至')).toHaveValue(day(5));
    await expect(dialog(page).getByLabel('券商帳戶')).toBeDisabled(); await expect(dialog(page).getByLabel('盤別')).toBeDisabled();
    expect(broker.actions).toEqual([]); expect(await drawn(page)).toEqual([[expect.stringContaining('⠿'), 20300]]);
    await shot(page, '2-confirm-dialog'); checks.push('drop-opens-confirm-and-sends-nothing');
    await confirm(page).click();
    await expect(dialog(page)).toBeHidden({ timeout: 20000 });
    expect(broker.actions).toEqual([`create ${first.price}`, 'cancel OLD regular']);
    await expect.poll(() => drawn(page), { timeout: 15000 }).toEqual([[expect.stringContaining('⠿'), first.price]]);
    expect(await page.evaluate(() => window.__qaNotices.at(-1))).toMatchObject({ kind: 'ok', title: '停利條件單已調整' });
    await frames(page); await shot(page, '3-adjusted'); checks.push('new-first-then-cancel-old');

    // 2. 新的還沒生效：舊的留著，視窗說明有兩張
    const relist = async (...conditions) => {
        reset(...conditions);
        await page.getByRole('button', { name: '重新查詢富邦條件單' }).click();
        await expect.poll(() => drawn(page), { timeout: 15000 }).toEqual(conditions.map(c => [c.adjustable ? expect.stringContaining('⠿') : expect.not.stringContaining('⠿'), c.price]));
    };
    await relist(condition('A', 20420)); broker.newState = 'pending';
    const second = await drag(page, 20420, 20500); await confirm(page).click();
    await expect(dialog(page).getByRole('alert')).toContainText('富邦顯示它尚未生效', { timeout: 20000 });
    await expect(dialog(page).getByRole('alert')).toContainText('原條件單（≥ 20,420）沒有取消，現在可能有兩張');
    expect(broker.actions).toEqual([`create ${second.price}`]);
    await expect(confirm(page)).toHaveCount(0); await shot(page, '4-new-not-in-effect');
    await dialog(page).getByRole('button', { name: '知道了' }).click(); await expect(dialog(page)).toBeHidden();
    await expect.poll(() => drawn(page), { timeout: 15000 }).toEqual([[expect.stringContaining('⠿'), 20420], [expect.stringMatching(/未生效$/), second.price]]);
    expect(await page.evaluate(() => window.__qaNotices.at(-1))).toMatchObject({ kind: 'err', title: '停利條件單調整未完成' });
    checks.push('unconfirmed-new-keeps-the-old');

    // 3. 取消舊的被拒：兩張都在，說明要取消舊的
    await relist(condition('A', 20420)); broker.refuseCancel = true;
    const third = await drag(page, 20420, 20350); await confirm(page).click();
    await expect(dialog(page).getByRole('alert')).toContainText('原條件單（≥ 20,420）沒有確認取消', { timeout: 20000 });
    expect(broker.actions).toEqual([`create ${third.price}`, 'cancel A regular']);
    await shot(page, '5-cancel-refused');
    await dialog(page).getByRole('button', { name: '知道了' }).click();
    await expect.poll(() => drawn(page).then(lines => lines.map(l => l[1]).sort()), { timeout: 15000 }).toEqual([third.price, 20420]);
    checks.push('refused-cancel-is-reported');

    // 4. 新價位已被現價穿過、Esc：不開視窗、不送出
    await relist(condition('A', 20420));
    await drag(page, 20420, 19900);
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => window.__qaNotices.at(-1))).toMatchObject({ kind: 'err', title: '沒有調整條件單' });
    await drag(page, 20420, 20500, { release: false }); await page.keyboard.press('Escape'); await page.mouse.up(); await frames(page);
    await expect(dialog(page)).toHaveCount(0);
    expect(broker.actions).toEqual([]); expect(await drawn(page)).toEqual([[expect.stringContaining('⠿'), 20420]]);
    checks.push('crossed-price-and-escape-send-nothing');

    // 5. 放開時原條件單已不在清單上（已觸發或被取消）：視窗擋下
    broker.conditions = [];
    await drag(page, 20420, 20500);
    await expect(dialog(page).getByRole('alert')).toContainText('已不在富邦的清單上', { timeout: 15000 });
    await expect(confirm(page)).toBeDisabled(); await shot(page, '6-old-gone');
    await dialog(page).getByRole('button', { name: '取消', exact: true }).click(); await expect(dialog(page)).toBeHidden();
    expect(broker.actions).toEqual([]); checks.push('vanished-old-blocks-the-send');

    // 6. 不能照原樣重建的、以及防拖：線不能拖
    await relist(condition('LIMIT', 20420, { adjustable: false }));
    expect((await drag(page, 20420, 20500)).cursor).not.toBe('ns-resize'); await expect(dialog(page)).toHaveCount(0);
    await relist(condition('A', 20420));
    await page.getByRole('button', { name: '委託線鎖定' }).click();
    await expect.poll(() => drawn(page)).toEqual([[expect.not.stringContaining('⠿'), 20420]]);
    expect((await drag(page, 20420, 20500)).cursor).not.toBe('ns-resize'); await expect(dialog(page)).toHaveCount(0);
    expect(broker.actions).toEqual([]); await shot(page, '7-locked'); checks.push('fixed-and-locked-lines-do-not-drag');

    expect(errors).toEqual([]); expect(blocked).toEqual([]);
    await context.close();
}

try {
    await new Promise((resolve, reject) => { const probe = net.createServer(); probe.once('error', reject); probe.listen(port, '127.0.0.1', () => probe.close(resolve)); });
    const runner = path.join(temporary, 'vite.mjs');
    await writeFile(runner, `import{createServer,loadConfigFromFile}from ${JSON.stringify(path.join(root, 'node_modules/vite/dist/node/index.js'))};
globalThis.fetch=async()=>{throw new Error('QA forbids upstream fetch');};
const loaded=await loadConfigFromFile({command:'serve',mode:'development'},${JSON.stringify(path.join(root, 'vite.config.ts'))},process.cwd());
const observer={name:'qa-chart-observer',enforce:'pre',resolveId(id){if(id==='/src/__qa_chart_runtime.ts')return '\\0qa-chart-runtime';},load(id){if(id==='\\0qa-chart-runtime')return 'export{default as React}from "react";export{createRoot}from "react-dom/client";';},transform(code,id){if(id.endsWith('/src/components/candle-chart.tsx')){if(!code.includes('createChart,'))throw Error('Chart observer seam changed');return code.replace('createChart,','createChart as qaNativeCreateChart,')+'\\nfunction createChart(...args){const chart=qaNativeCreateChart(...args);globalThis.__qaCharts.push(chart);return chart;}';}},configureServer(server){server.middlewares.use((req,res,next)=>{if(req.url.startsWith('/api/')){res.statusCode=503;res.end('QA forbids backend access');}else next();});}};
process.chdir(${JSON.stringify(root)});
const server=await createServer({...loaded.config,plugins:[observer,...loaded.config.plugins],configFile:false,root:${JSON.stringify(root)},envDir:${JSON.stringify(temporary)},cacheDir:${JSON.stringify(path.join(temporary, 'vite-cache'))},server:{...loaded.config.server,proxy:{},host:'127.0.0.1',port:${port},strictPort:true,fs:{...loaded.config.server.fs,allow:[...loaded.config.server.fs.allow,${JSON.stringify(root)},${JSON.stringify(await realpath(path.join(root, 'node_modules')))}]}}});await server.listen();`);
    const env = Object.fromEntries(['PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
    vite = spawn(process.execPath, [runner], { cwd: temporary, detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [vite.stdout, vite.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-20000); });
    await expect.poll(async () => { try { return (await fetch(origin + '/@vite/client')).status; } catch { return 0; } }, { timeout: 30000 }).toBe(200);
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome', headless: true });
    await run();
    console.log(JSON.stringify({ passed: true, checks, artifacts }, null, 2));
} catch (error) {
    await writeFile(path.join(artifacts, 'failure.log'), logs).catch(() => {});
    await page?.screenshot({ path: path.join(artifacts, 'failure.png') }).catch(() => {});
    // 線沒出現時最常見的原因：服務資訊、帳號或串流狀態不對
    const status = await page?.evaluate(async () => {
        const info = (await import('/src/lib/server-info-store.ts')).knownServerInfo();
        const accounts = (await import('/src/lib/account-store.ts')).getAccountState();
        return { mode: info?.mode ?? null, accounts: accounts.accounts.length, stream: (await import('/src/lib/stream.ts')).getStreamStatus(),
            chip: document.querySelector('button[aria-label="重新查詢富邦條件單"]')?.getAttribute('title') ?? null };
    }).catch(e => String(e));
    console.error(JSON.stringify({ passed: false, error: String(error), checks, errors, blocked, actions: broker.actions, lineReads: broker.lineReads, status, artifacts })); throw error;
} finally {
    await browser?.close().catch(() => {});
    if (vite && vite.exitCode === null && !vite.signalCode) {
        const ended = new Promise(resolve => vite.once('exit', resolve));
        try { process.kill(-vite.pid, 'SIGTERM'); } catch { /* already stopped */ }
        let timeout; await Promise.race([ended, new Promise(resolve => { timeout = setTimeout(resolve, 5000); })]); clearTimeout(timeout);
        if (vite.exitCode === null && !vite.signalCode) { try { process.kill(-vite.pid, 'SIGKILL'); } catch { /* already stopped */ } await ended; }
    }
}
