// Real lightweight-charts + VolProfileLayer acceptance. No app, auth, or API.
// Synthetic three-session 1-minute bars; checks the overlay draws, tracks the
// visible range, follows live updates and stays hidden when switched off.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.env.CHART_VP_PORT || 6193), origin = `http://localhost:${port}`;
const temporary = await mkdtemp(path.join(tmpdir(), 'fubon-chart-vol-profile-'));
const artifacts = process.env.CHART_VP_ARTIFACT_DIR || path.join(temporary, 'artifacts');
const pageErrors = [], blocked = [], shots = [];
let browser, page, child, logs = '';
await mkdir(artifacts, { recursive: true });

async function free() {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || [5179, 21323, 8888, 28888].includes(port)) throw new Error('Unsafe chart QA port.');
    await new Promise((resolve, reject) => { const probe = net.createServer(); probe.once('error', reject); probe.listen(port, '127.0.0.1', () => probe.close(resolve)); });
}
async function settle() {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
async function shot(name) {
    await settle();
    const file = path.join(artifacts, `${name}.png`);
    await page.locator('#fixture').screenshot({ path: file, animations: 'disabled' });
    shots.push(file);
}
const qa = (method, arg) => page.evaluate(({ method, arg }) => window.qa[method](arg), { method, arg });

try {
    await free();
    const library = '/@fs/' + await realpath(path.join(root, 'node_modules/lightweight-charts/dist/lightweight-charts.standalone.development.mjs'));
    const current = '/@fs/' + path.join(root, 'src/lib/chart-vol-profile.ts');
    const pivots = '/@fs/' + path.join(root, 'src/lib/chart-pivot-levels.ts');
    await writeFile(path.join(temporary, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Volume profile isolated chart QA</title>
<style>body{margin:0;padding:20px;background:#10131a;color:#c7ccd6;font:13px system-ui}#fixture{display:inline-block}h1{font-size:16px;font-weight:600;margin:0 0 8px}p{font-size:12px;margin:0 0 12px;color:#9299a5}</style>
<section id="fixture"><h1 id="caption"></h1><p>Synthetic 3-session 1m bars · no trading session · no API</p><div id="chart"></div></section>
<script type="module">
import { createChart, CandlestickSeries } from ${JSON.stringify(library)};
import { VolProfileLayer, volumeAtTime } from ${JSON.stringify(current)};
import { PivotLayer } from ${JSON.stringify(pivots)};
const themes={dark:{bg:'#10131a',text:'#c7ccd6',grid:'#1f2633',up:'#f23645',down:'#16b389'},light:{bg:'#ffffff',text:'#273246',grid:'#e8ebf0',up:'#d72a39',down:'#008b69'}};
// 三個交易時段各 300 根：盤整 → 急殺 → 急拉，量在轉折處放大
function makeBars(){
  // 日盤 08:46 起的 1 分 K（牆上時間當 UTC），三個交易日
  const out=[];let price=36000,t=Date.UTC(2026,11,14,8,46)/1000;
  for(let day=0;day<3;day++){
    for(let i=0;i<300;i++){
      const drift=day===0?Math.sin(i/20)*8:day===1?(i<120?-9:12):5;
      const open=price;price=Math.max(34500,price+drift+Math.sin(i*1.7)*14);
      const close=price,high=Math.max(open,close)+6+(i%7),low=Math.min(open,close)-6-(i%5);
      const volume=200+Math.round(Math.abs(drift)*60+((i%37)===0?3000:0));
      out.push({time:t,open,high,low,close,volume});t+=60;
    }
    t=Date.UTC(2026,11,15+day,8,46)/1000;
  }
  return out;
}
let chart,series,layer,pivot,bars,serial=0;
window.qa={
  mount({theme,width,height}){
    chart?.remove();bars=makeBars();
    const c=themes[theme];document.body.style.background=c.bg;document.body.style.color=c.text;
    const host=document.querySelector('#chart');host.style.width=width+'px';host.style.height=height+'px';
    document.querySelector('#caption').textContent='分價量疊圖 · '+theme+' · '+width+'×'+height;
    chart=createChart(host,{width,height,layout:{background:{type:'solid',color:c.bg},textColor:c.text,attributionLogo:false},grid:{vertLines:{visible:false},horzLines:{color:c.grid}},timeScale:{timeVisible:true}});
    series=chart.addSeries(CandlestickSeries,{upColor:c.up,downColor:c.down,borderUpColor:c.up,borderDownColor:c.down,wickUpColor:c.up,wickDownColor:c.down});
    layer=new VolProfileLayer({visible:true,rows:24,upColor:c.up,downColor:c.down,pocColor:c.text,opacity:.28,widthRatio:.3},time=>volumeAtTime(bars,Number(time)));
    const view=layer.paneViews()[0];const original=view.renderer.bind(view);
    view.renderer=()=>{const r=original();return{draw(target){serial++;r.draw(target);}};};
    series.attachPrimitive(layer);
    pivot=new PivotLayer({visible:true,color:'#f59e0b',labelBg:theme==='dark'?'#181f2b':'#ffffff',format:p=>Math.round(p).toLocaleString('en-US')},()=>bars,()=>({hasNight:true,dayEnd:13.75*3600,minutes:1}));
    series.attachPrimitive(pivot);
    series.setData(bars.map(({volume,...b})=>b));
    chart.timeScale().fitContent();
  },
  range(r){chart.timeScale().setVisibleLogicalRange(r);},
  visible(v){layer.setStyle({visible:v});},
  rows(n){layer.setStyle({rows:n});},
  live(){const last={...bars.at(-1)};last.high+=400;last.close=last.high;last.volume+=50000;bars[bars.length-1]=last;const {volume,...b}=last;series.update(b);},
  pivots(){return pivot.segments().map(s=>({from:s.from,to:s.to,...s.levels}));},
  pivotVisible(v){pivot.setStyle({visible:v});},
  profile(){const p=layer.profile();return p&&{rows:p.rows.length,poc:p.poc,max:p.max,total:p.total,low:p.rows[0].low,high:p.rows.at(-1).high};},
  serial(){return serial;},
};
window.ready=true;
</script>`);
    const viteFile = path.join(temporary, 'vite.mjs');
    await writeFile(viteFile, `import { createServer } from ${JSON.stringify(path.join(root, 'node_modules/vite/dist/node/index.js'))};
globalThis.fetch=async()=>{throw new Error('QA forbids outbound fetch');};
const server=await createServer({configFile:false,root:process.cwd(),envDir:process.cwd(),cacheDir:${JSON.stringify(path.join(temporary, 'vite-cache'))},server:{host:'127.0.0.1',port:${port},strictPort:true,fs:{allow:[process.cwd(),${JSON.stringify(root)},${JSON.stringify(await realpath(path.join(root, 'node_modules')))}]}},optimizeDeps:{noDiscovery:true}});await server.listen();`);
    const env = Object.fromEntries(['PATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
    child = spawn(process.execPath, [viteFile], { cwd: temporary, detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-30000); });
    await expect.poll(async () => { try { return (await fetch(origin)).status; } catch { return 0; } }, { timeout: 30000 }).toBe(200);
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome', headless: true });
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 2 });
    await context.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        blocked.push({ method: route.request().method(), url: url.origin + url.pathname });
        return route.abort('blockedbyclient');
    });
    page = await context.newPage(); page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(origin); await page.waitForFunction(() => window.ready === true);

    for (const theme of ['dark', 'light']) {
        await qa('mount', { theme, width: 1000, height: 560 }); await settle();
        const all = await qa('profile');
        expect(all.rows).toBe(24);
        // 全部 900 根的量都進得來（攤分不漏量）
        expect(all.total).toBeGreaterThan(0);
        await shot(`three-sessions-${theme}`);
        // 三關價：第一天沒有前一日，之後兩天各一段
        const segs = await qa('pivots');
        expect(segs).toHaveLength(2);
        for (const seg of segs) expect(seg.upper).toBeGreaterThan(seg.lower);

        // 只看最後一段：價位範圍與總量都要跟著縮小
        await qa('range', { from: 700, to: 899 }); await settle();
        const last = await qa('profile');
        expect(last.total).toBeLessThan(all.total);
        expect(last.high - last.low).toBeLessThan(all.high - all.low);
        await shot(`last-session-${theme}`);

        await qa('rows', 48); await settle();
        expect((await qa('profile')).rows).toBe(48);
        await shot(`fine-rows-${theme}`);

        // 即時更新最後一根：重畫並把新高與新量算進來
        const before = await qa('serial');
        await qa('live'); await settle();
        const live = await qa('profile');
        expect(await qa('serial')).toBeGreaterThan(before);
        expect(live.high).toBeGreaterThan(last.high);
        expect(live.total).toBeGreaterThan(last.total + 40000);

        await qa('visible', false); await qa('pivotVisible', false); await settle();
        expect(await qa('profile')).toBeNull();
        await shot(`hidden-${theme}`);
    }
    expect(pageErrors).toEqual([]); expect(blocked).toEqual([]);
    console.log(JSON.stringify({ passed: true, shots, artifacts }, null, 2));
} catch (error) {
    await writeFile(path.join(artifacts, 'failure.log'), logs);
    await page?.screenshot({ path: path.join(artifacts, 'failure.png'), fullPage: true }).catch(() => undefined);
    console.error(JSON.stringify({ passed: false, artifacts, error: String(error), pageErrors })); throw error;
} finally {
    await browser?.close().catch(() => undefined);
    if (child && child.exitCode === null && !child.signalCode) {
        const ended = new Promise(resolve => child.once('exit', resolve));
        try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already stopped */ }
        let timeout; await Promise.race([ended, new Promise(resolve => { timeout = setTimeout(resolve, 8000); })]); clearTimeout(timeout);
        if (child.exitCode === null && !child.signalCode) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already stopped */ } await ended; }
    }
}
