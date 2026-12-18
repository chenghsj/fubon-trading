// Real lightweight-charts + DrawingLayer acceptance for the fixed-range volume
// profile drawing. No app, auth, or API. Synthetic bars: downtrend →
// accumulation range → sweep below the range → rally → pullback to the POC.
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.env.CHART_RP_PORT || 6194), origin = `http://localhost:${port}`;
const temporary = await mkdtemp(path.join(tmpdir(), 'fubon-chart-range-profile-'));
const artifacts = process.env.CHART_RP_ARTIFACT_DIR || path.join(temporary, 'artifacts');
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
    const layerModule = '/@fs/' + path.join(root, 'src/lib/chart-drawing-layer.ts');
    await writeFile(path.join(temporary, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Fixed range volume profile QA</title>
<style>body{margin:0;padding:20px;background:#10131a;color:#c7ccd6;font:13px system-ui}#fixture{display:inline-block}h1{font-size:16px;font-weight:600;margin:0 0 8px}p{font-size:12px;margin:0 0 12px;color:#9299a5}</style>
<section id="fixture"><h1 id="caption"></h1><p>Synthetic 5-minute bars · no trading session · no API</p><div id="chart"></div></section>
<script type="module">
import { createChart, CandlestickSeries } from ${JSON.stringify(library)};
import { DrawingLayer } from ${JSON.stringify(layerModule)};
const themes={dark:{bg:'#10131a',text:'#c7ccd6',grid:'#1f2633',up:'#f23645',down:'#16b389',color:'#ff922b'},light:{bg:'#ffffff',text:'#273246',grid:'#e8ebf0',up:'#d72a39',down:'#008b69',color:'#e8590c'}};
// 下跌 30 根 → 盤整 60 根（量集中在 36000 附近）→ 掃低 3 根 → 拉升 30 根 → 回測 15 根 → 再漲 20 根
function makeBars(){
  const out=[];let p=36600,t=Date.UTC(2026,11,14,8,45)/1000;
  const push=(open,close,extra,volume)=>{const high=Math.max(open,close)+extra,low=Math.min(open,close)-extra;out.push({time:t,open,high,low,close,volume});t+=300;};
  for(let i=0;i<30;i++){const o=p;p-=20+(i%3)*4;push(o,p,6,300);}
  for(let i=0;i<60;i++){const o=p;p=36000+Math.sin(i/4)*35+((i%5)-2)*6;push(o,p,10,900+((i%9)===0?1500:0));}
  for(let i=0;i<3;i++){const o=p;p-=i===1?-60:70;push(o,p,i===1?40:8,1800);}
  for(let i=0;i<30;i++){const o=p;p+=14;push(o,p,7,500);}
  for(let i=0;i<15;i++){const o=p;p-=(p-36010)/6;push(o,p,6,300);}
  for(let i=0;i<20;i++){const o=p;p+=12;push(o,p,6,400);}
  return out;
}
let chart,series,layer,bars;
window.qa={
  mount({theme,width,height,selected,behind}){
    chart?.remove();bars=makeBars();
    const c=themes[theme];document.body.style.background=c.bg;document.body.style.color=c.text;
    const host=document.querySelector('#chart');host.style.width=width+'px';host.style.height=height+'px';
    document.querySelector('#caption').textContent='固定範圍分價量 · '+theme+' · '+width+'×'+height+(selected?' · 選取中':'')+(behind?' · K 棒後方':'');
    chart=createChart(host,{width,height,layout:{background:{type:'solid',color:c.bg},textColor:c.text,attributionLogo:false},grid:{vertLines:{visible:false},horzLines:{color:c.grid}},timeScale:{timeVisible:true}});
    series=chart.addSeries(CandlestickSeries,{upColor:c.up,downColor:c.down,borderUpColor:c.up,borderDownColor:c.down,wickUpColor:c.up,wickDownColor:c.down});
    series.setData(bars.map(({volume,...b})=>b));
    layer=new DrawingLayer(()=>bars.map(b=>b.time),()=>bars);
    layer.themeMode=theme;layer.background=c.bg;
    series.attachPrimitive(layer);
    const a={time:bars[30].time,price:36090},b={time:bars[89].time,price:35930};
    layer.setState({drawings:[{id:'vp',tool:'vprofile',anchors:[a,b],style:{color:c.color,width:1,dash:'solid',fillOpacity:0.06,opacity:1},locked:false,hidden:false,...(behind?{behind:true}:{}),createdAt:0,updatedAt:0}],draft:null,selectedIds:selected?['vp']:[],hoverId:null,measure:null,editingId:null});
    chart.timeScale().fitContent();
  },
  profile(){const d=layer.state.drawings[0];const p=layer.rangeProfile(d.anchors[0].time,d.anchors[1].time);if(!p)return null;const r=p.rows[p.poc];return{rows:p.rows.length,poc:(r.low+r.high)/2,low:p.rows[0].low,high:p.rows.at(-1).high,total:p.total};},
  sumVolume(from,to){return bars.slice(from,to+1).reduce((s,b)=>s+b.volume,0);},
};
window.ready=true;
</script>`);
    // 繪製層經由 chart-drawings 間接載入 react（CommonJS）：讓臨時根目錄
    // 解析得到專案的 node_modules，並預先打包 react
    await symlink(path.join(root, 'node_modules'), path.join(temporary, 'node_modules'), 'dir');
    const viteFile = path.join(temporary, 'vite.mjs');
    await writeFile(viteFile, `import { createServer } from ${JSON.stringify(path.join(root, 'node_modules/vite/dist/node/index.js'))};
globalThis.fetch=async()=>{throw new Error('QA forbids outbound fetch');};
const server=await createServer({configFile:false,root:process.cwd(),envDir:process.cwd(),cacheDir:${JSON.stringify(path.join(temporary, 'vite-cache'))},server:{host:'127.0.0.1',port:${port},strictPort:true,fs:{allow:[process.cwd(),${JSON.stringify(root)},${JSON.stringify(await realpath(path.join(root, 'node_modules')))}]}},optimizeDeps:{noDiscovery:true,include:['react']}});await server.listen();`);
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
        await qa('mount', { theme, width: 1000, height: 560, selected: false }); await settle();
        const p = await qa('profile');
        expect(p.rows).toBe(24);
        // 只統計框內 60 根盤整 K 棒的量，攤分不漏量
        expect(p.total).toBeCloseTo(await page.evaluate(() => window.qa.sumVolume(30, 89)), 3);
        // POC 落在盤整中樞附近，掃低那幾根不算進來
        expect(Math.abs(p.poc - 36000)).toBeLessThan(60);
        expect(p.low).toBeGreaterThan(35850);
        await shot(`range-profile-${theme}`);
        await qa('mount', { theme, width: 1000, height: 560, selected: true }); await settle();
        await shot(`range-profile-selected-${theme}`);
        await qa('mount', { theme, width: 1000, height: 560, selected: false, behind: true }); await settle();
        await shot(`range-profile-behind-${theme}`);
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
