// Isolated browser acceptance of「條件單管理 › 我的條件單」against a fake sandbox broker.
// Never uses the user's service, ports, credentials or accounts; every SDK method is a fixture.
// Usage: pnpm build && FUBON_QA_PYTHON=/path/to/server/.venv/bin/python node scripts/verify-condition-panel.mjs
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const root = fileURLToPath(new URL('../', import.meta.url));
const port = Number(process.env.CONDITION_QA_PORT || 22987), origin = `http://localhost:${port}`;
const temporary = await mkdtemp(path.join(tmpdir(), 'fubon-condition-panel-'));
const artifacts = process.env.CONDITION_QA_ARTIFACTS || path.join(temporary, 'artifacts');
const launch = randomBytes(32).toString('base64url');
await mkdir(artifacts, { recursive: true });
await symlink(path.join(root, 'dist'), path.join(temporary, 'dist'));

const backend = path.join(temporary, 'backend.py');
await writeFile(backend, `import os,socket,sys,threading,time
from pathlib import Path
from types import SimpleNamespace as NS
import fubon_bridge.__main__ as entry
import fubon_bridge.app as app_module
from fubon_bridge.app import create_app as real_create_app
from fubon_bridge.config import Config
from fubon_bridge.keychain import Keychain
from fubon_bridge.mapping import now
from fubon_bridge.passkeys import PasskeyStore
from fubon_bridge.research import ResearchStore
root=Path(os.environ['QA_TEMP']);(root/'server').mkdir()
def forbidden(*a,**k):raise AssertionError('QA forbids external access')
Keychain.read=forbidden;socket.socket.connect=forbidden;socket.socket.connect_ex=forbidden
reads=[];cancels=[];control={}
day=now().strftime('%Y/%m/%d');year=now().year
def row(guid,name,symbol,text,side='賣',volume='1口',status='條件比對中(Y)',action='下單(平倉) ',**extra):
    return NS(**{**dict(guid=guid,symbol=symbol,condition_type='多條件',condition_symbol=name+' '+side,condition_content=f'當自{day}至{year}/12/31內{text} 全部成交為止',
        action=action,condition_buy_sell=side,condition_price='市價(IOC)',condition_volume=volume,condition_filled_volume='0'+volume[-1],create_time=f'{year}-01-02 09:00:0{len(guid)%10}',
        start_date=day,status=status,error_message=None,detail_records=[],TPSLRecord=[]),**extra})
exits=[row('QA-TPSL','台積電','2330','台積電成交價大於等於1100元','現股賣','1張','未生效(W)','下單 '),row('QA-TPSL','台積電','2330','台積電成交價小於等於900元','現股賣','1張','未生效(W)','下單 ')]
data={('F','day'):[row('QA-DAY','微型臺指202701','TMF202701','微型臺指202701成交價小於等於20000點'),row('QA-GONE','微型臺指202701','TMF202701','微型臺指202701成交價大於等於21000點',status='條件單已刪除(C)')],
 ('F','night'):[row('QA-NIGHT','台指期202701','FITX202701','台指期202701成交價大於等於21000點',volume='2口')],
 ('S','day'):[row('QA-STOCK','台積電','2330','台積電成交價大於等於1000元，且 台積電成交總量大於等於1001張，且 台積電時間大於等於10:30:00','現股買','1張','未生效(W)','下單 ',TPSLRecord=exits)]}
trails={('S','day'):[row('QA-TRAIL','國票金 (2889)','2889','','現股賣','5張','條件單中止(I)','下單 ',condition_type=None,condition_content=f'從{day}到{year}/12/31內當國票金從10(原始基準價)，下跌達10%，持續至預定張數全部成交或期限到達為止')]}
def ok(value):return NS(is_success=True,data=value,message=None)
class Client:
    def __init__(self,kind):self.kind=kind
    def where(self,params):return (self.kind,'night' if 'Night' in str(params.get('market_type')) else 'day')
    def get_condition_order(self,account,**params):
        reads.append(time.monotonic());key=self.where(params)
        if control.get('fail')==key[1] and self.kind=='F':return NS(is_success=False,data=None,message='QA 查詢失敗')
        return ok(data.get(key,[]))
    def get_trail_order(self,account,**params):reads.append(time.monotonic());return ok(trails.get(self.where(params),[]))
    def get_condition_order_by_id(self,account,guid,**params):
        reads.append(time.monotonic());return ok([r for r in data.get(self.where(params),[]) if r.guid==guid])
    def get_condition_history(self,account,start,end,**params):return ok(data.get(self.where(params),[]))
    get_trail_history=get_condition_history
    def cancel_condition_orders(self,account,guid,**params):
        cancels.append([self.kind,guid,str(params.get('market_type',''))])
        if control.get('refuse'):return ok(NS(advisory='成功筆數:0,失敗筆數:1!'))
        for r in data[self.where(params)]:
            if r.guid==guid:r.status='條件單已刪除(C)'
        return ok(NS(advisory='成功筆數:1,失敗筆數:0!'))
    def get_order_results(self,*a,**k):return ok([])
    def __getattr__(self,name):
        if name in {'place_order','multi_condition','trail_profit','batch_place_order'}:return forbidden
        raise AttributeError(name)
class Socket:
    def on(self,*a):pass
    def connect(self):pass
    def subscribe(self,*a):pass
    def unsubscribe(self,*a):pass
    def disconnect(self):pass
class Market:
    def __getattr__(self,name):return lambda **k:dict(date=day,data=[]) if name!='intraday' else None
entry.ROOT=root;app_module.ROOT=root
Config.from_env=classmethod(lambda cls:Config(mode='sandbox',port=int(os.environ['QA_PORT'])))
def create_app(config,**kwargs):
    kwargs['launch_token']=os.environ['QA_LAUNCH']
    app=real_create_app(config,sdk_factory=forbidden,passkey_store=PasskeyStore(root/'passkeys.sqlite3'),research_store=ResearchStore(root/'research.sqlite3'),credential_store=NS(available=lambda:False),**kwargs)
    broker=app.state.broker;app.state.native_panels.dto_loader=lambda kind,group,value:group+'.'+value
    def connect():
        market=Market();market.__dict__['intraday']=market
        empty=lambda *a,**k:ok([])
        broker.sdk=NS(stock=Client('S'),futopt=Client('F'),marketdata=NS(rest_client=NS(stock=market,futopt=market),websocket_client=NS(stock=Socket(),futopt=Socket())),
            accounting=NS(unrealized_gains_and_loses=empty,inventories=empty,bank_remain=empty,maintenance=empty),futopt_accounting=NS(query_single_position=empty,query_margin_equity=empty,query_hybrid_position=empty))
        broker.error=None
        broker.accounts_raw={('S','QA1','STOCK-01'):NS(name='QA'),('F','QA2','FUTURE-01'):NS(name='QA')}
    broker.connect=connect
    @app.post('/api/v1/qa/conditions')
    def qa(body:dict):
        control.update(body);return dict(reads=reads,cancels=cancels)
    app.router.routes.insert(0,app.router.routes.pop());return app
entry.create_app=create_app;sys.argv=['fixture','--ui-url',os.environ['QA_ORIGIN'],'--no-browser'];entry.main()
`);

let logs = '', browser, page;
const env = Object.fromEntries(['PATH', 'TMPDIR', 'LANG'].filter(key => process.env[key]).map(key => [key, process.env[key]]));
const child = spawn(process.env.FUBON_QA_PYTHON || path.join(root, 'server/.venv/bin/python'), [backend], { cwd: temporary, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, PYTHONPATH: path.join(root, 'server'), QA_TEMP: temporary, QA_PORT: String(port), QA_ORIGIN: origin, QA_LAUNCH: launch } });
for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { logs = (logs + chunk).slice(-40000); });
const qa = (body = {}) => page.evaluate(async value => (await fetch('/api/v1/qa/conditions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) })).json(), body);
const checks = [], errors = [];
try {
    await expect.poll(async () => { try { return (await fetch(`${origin}/api/v1/passkeys/status`)).status; } catch { return child.exitCode ?? 0; } }, { timeout: 30000 }).toBe(200);
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'chrome', headless: true });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
    await context.route(url => url.origin !== origin, route => route.abort('blockedbyclient'));
    page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
    const cdp = await context.newCDPSession(page); await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await page.goto(`${origin}/#fubon-launch=${launch}`);
    await page.getByRole('button', { name: '建立 Passkey 並解鎖', exact: true }).click();
    await page.getByRole('button', { name: /新增面板/ }).click({ timeout: 30000 });
    const library = page.getByRole('dialog', { name: '新增面板', exact: true });
    await library.getByPlaceholder('搜尋面板（名稱或用途）', { exact: true }).fill('條件單管理');
    await library.getByRole('button', { name: /^條件單管理/ }).click();
    const panel = page.locator('[data-api-panel="fuboncondition"]'), items = panel.getByRole('list', { name: '條件單清單' }).locator(':scope > li');
    const shot = name => panel.screenshot({ path: path.join(artifacts, `${name}.png`), animations: 'disabled' });

    await expect(items).toHaveCount(4, { timeout: 20000 });
    await panel.scrollIntoViewIfNeeded();
    for (const text of ['期貨日盤', '期貨夜盤', '股票', '移動鎖利', '成交價 ≤ 20,000', '成交總量大於等於1001張', '下跌達10%', '條件單中止（待確認）', '附掛：賣出']) await expect(panel).toContainText(text);
    await expect(panel).not.toContainText('QA-GONE');
    await shot('list'); checks.push('opens-with-both-sessions-and-stocks');

    await panel.getByRole('button', { name: /^全部/ }).click(); await expect(items).toHaveCount(5); await shot('all');
    await panel.getByRole('button', { name: /^仍可能觸發/ }).click(); checks.push('filter');

    await panel.getByRole('button', { name: /^取消 台指期202701/ }).click();
    await expect(panel.getByRole('region', { name: '取消條件單前核對' })).toContainText('期貨夜盤 · 台指期202701 · 賣出 平倉 2 口');
    expect((await qa()).cancels).toEqual([]); await shot('review');
    await panel.getByRole('button', { name: '確認取消條件單' }).click();
    await expect(panel).toContainText('富邦回覆取消成功'); await expect(items).toHaveCount(3, { timeout: 10000 });
    expect((await qa()).cancels).toEqual([['F', 'QA-NIGHT', 'FutOptConditionMarketType.FutureNight']]); checks.push('night-cancel-names-the-night-session');

    await qa({ refuse: true });
    await panel.getByRole('button', { name: /^取消 微型臺指202701/ }).click(); await panel.getByRole('button', { name: '確認取消條件單' }).click();
    await expect(panel.getByRole('alert')).toContainText('沒有成功'); await shot('refused'); await expect(items).toHaveCount(3); checks.push('refused-cancel-is-not-shown-as-done');

    await qa({ fail: 'night' }); await page.waitForTimeout(6500);
    await panel.getByRole('button', { name: /重查/ }).click();
    await expect(panel).toContainText('期貨夜盤條件單查詢失敗，以下沒有列出這部分，不代表沒有條件單。'); await shot('night-failed'); checks.push('one-failed-session-is-named');

    await panel.getByText('進階查詢：依單號、建立日期歷史').click();
    await panel.getByLabel('條件單號').fill('QA-DAY'); await panel.getByRole('button', { name: '依單號查詢' }).click();
    await expect(panel.getByRole('region', { name: '富邦查詢結果' })).toContainText('QA-DAY'); await shot('lookup'); checks.push('lookup');

    await page.setViewportSize({ width: 390, height: 844 }); await panel.scrollIntoViewIfNeeded(); await panel.getByText('進階查詢：依單號、建立日期歷史').click();
    const size = await panel.evaluate(node => ({ client: node.clientWidth, scroll: node.scrollWidth }));
    expect(size.scroll).toBeLessThanOrEqual(size.client + 1); await panel.evaluate(node => { node.scrollTop = 0; }); await shot('narrow'); checks.push('narrow-layout-does-not-overflow');

    // 建立頁預設期貨、可改選股票，沒有重複的期貨分頁
    await page.setViewportSize({ width: 1600, height: 1100 });
    const tabs = panel.getByRole('navigation', { name: '條件單管理功能' });
    await expect(tabs.getByRole('button')).toHaveText(['我的條件單', '單一／多條件', '停損停利', '移動鎖利']);
    await tabs.getByRole('button', { name: '單一／多條件' }).click();
    await expect(panel.getByLabel('條件商品')).toHaveValue('F'); await expect(panel.getByLabel('券商查詢帳戶').locator('option:checked')).toContainText('期權'); await shot('create-futures');
    await panel.getByLabel('條件商品').selectOption('S');
    await expect(panel.getByLabel('股票代號')).toBeVisible(); await expect(panel.getByLabel('券商查詢帳戶').locator('option:checked')).toContainText('證券'); await shot('create-stock');
    await tabs.getByRole('button', { name: '我的條件單' }).click(); await expect(items).toHaveCount(3, { timeout: 20000 }); checks.push('create-tabs-default-to-futures');

    // 只有一個入口；舊版面的 fuboncondition 原地換掉；兩個版面範本都開富邦清單
    await page.setViewportSize({ width: 1600, height: 1100 }); await qa({ fail: '', refuse: false });
    await page.getByRole('button', { name: /新增面板/ }).click();
    await library.getByPlaceholder('搜尋面板（名稱或用途）', { exact: true }).fill('條件單');
    await expect(library.getByRole('button', { name: /^條件單管理/ })).toHaveCount(1); await expect(library).toContainText('已在版面中'); await expect(library).not.toContainText('未支援');
    await library.screenshot({ path: path.join(artifacts, 'library.png'), animations: 'disabled' });
    await page.keyboard.press('Escape'); await expect(library).toBeHidden(); checks.push('single-library-entry');

    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('sj-pro-workspace-v3')));
    await page.evaluate(() => {
        const cell = (i, x) => ({ i, x, y: 0, w: 108, h: 16 }), saved = { blocks: [{ id: 'dead', type: 'conditional', pin: null }, { id: 'old', type: 'fuboncondition', pin: null }], layout: [cell('dead', 0), cell('old', 120)] };
        localStorage.setItem('sj-pro-workspace-v3', JSON.stringify(saved));
    });
    await page.reload();
    await expect(page.locator('[data-block-id="old"] [data-api-panel="fuboncondition"]')).toBeVisible({ timeout: 30000 });
    await expect(page.locator('[data-block-id="dead"]')).toHaveCount(0); await expect(items).toHaveCount(3, { timeout: 20000 });
    await page.screenshot({ path: path.join(artifacts, 'migrated.png') }); checks.push('saved-layout-migrates-in-place');

    for (const name of ['期貨當沖', '條件單監控']) {
        await page.getByTitle(/^版面庫（/).click();
        await page.getByTitle(`套用預設版面「${name}」`).click();
        await expect.poll(async () => (await stored()).blocks.filter(block => block.type === 'conditional').length).toBe(1);
        await page.keyboard.press('Escape');
        await expect(items).toHaveCount(3, { timeout: 20000 }); await panel.scrollIntoViewIfNeeded(); await page.waitForTimeout(500);
        await page.screenshot({ path: path.join(artifacts, `preset-${name}.png`) });
    }
    checks.push('presets-open-the-broker-list');

    const { reads } = await qa();
    const busiest = Math.max(...reads.map(at => reads.filter(other => other >= at && other < at + 1).length));
    expect(busiest).toBeLessThanOrEqual(5); checks.push(`at-most-${busiest}-reads-in-a-second-of-${reads.length}`);
    expect(errors).toEqual([]);
    console.log(JSON.stringify({ passed: true, checks, artifacts }, null, 2));
} catch (error) {
    await page?.screenshot({ path: path.join(artifacts, 'failure.png') }).catch(() => {});
    console.error(logs.slice(-3000)); console.error(JSON.stringify({ passed: false, checks, errors, artifacts })); throw error;
} finally {
    await browser?.close().catch(() => {});
    child.kill('SIGTERM');
}
