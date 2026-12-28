import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, copyFile, readFile, writeFile, chmod, rm, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const fixtures: { root: string; children: ChildProcess[]; stop?: () => Promise<unknown> }[] = [];
const source = path.dirname(new URL(import.meta.url).pathname);
const supported = process.platform !== 'win32' && (() => {
    try { execFileSync('lsof', ['-v'], { stdio: 'ignore' }); execFileSync('python3', ['--version']); return true; }
    catch { return false; }
})();
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => server.close(() => resolve()));
    return port;
}

async function fixture(ports?: [number, number]) {
    const root = await mkdtemp(path.join(tmpdir(), 'fubon-controls-'));
    const children: ChildProcess[] = [];
    const cleanup = { root, children, stop: undefined as (() => Promise<unknown>) | undefined };
    fixtures.push(cleanup);
    for (const dir of ['scripts', 'bin', 'node_modules/vite/bin', 'server/.venv/bin']) await mkdir(path.join(root, dir), { recursive: true });
    for (const file of ['dev-fubon.mjs', 'dev-fubon-config.mjs', 'dev-fubon-processes.mjs']) {
        if (existsSync(path.join(source, file))) await copyFile(path.join(source, file), path.join(root, 'scripts', file));
    }
    await writeFile(path.join(root, 'package.json'), JSON.stringify({ private: true, scripts: Object.fromEntries(['start', 'status', 'stop', 'restart'].map(action => [action, `node scripts/dev-fubon.mjs ${action}`])) }));
    await writeFile(path.join(root, '.env'), 'FUBON_MODE=demo\n');
    await writeFile(path.join(root, 'node_modules/vite/bin/vite.js'), `const fs=require('node:fs'),root=require('node:path').resolve(__dirname,'../../..');fs.appendFileSync(root+'/vite-calls.log',JSON.stringify({args:process.argv.slice(2),stream:process.env.VITE_STREAM_BASE})+'\\n');if(process.argv[2]==='build')process.exit(fs.existsSync(root+'/build-fails')?1:0);require('node:http').createServer((q,s)=>{s.setHeader('Content-Type','application/json');s.end(JSON.stringify({pid:process.pid}));}).listen(Number(process.argv[process.argv.indexOf('--port')+1]),'127.0.0.1');`);
    const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
    await writeFile(path.join(root, 'server/.venv/bin/fubon-bridge'), `import os,signal,sys,json,time\nfrom http.server import HTTPServer,BaseHTTPRequestHandler\nclass Handler(BaseHTTPRequestHandler):\n def do_GET(self):\n  data={'enrolled':True,'origin':sys.argv[sys.argv.index('--ui-url')+1],'pid':os.getpid()}\n  if not os.environ.get('FUBON_LEGACY_TEST'):data['mode']=os.environ.get('FUBON_MODE','demo')\n  self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers();self.wfile.write(json.dumps(data).encode())\n def log_message(self,*args):pass\nserver=HTTPServer(('127.0.0.1',int(os.environ['FUBON_PORT'])),Handler)\ndef linger(*_):\n server.socket.close()\n if os.environ.get('FUBON_TEST_LSOF_FAILS'):open(os.environ['FUBON_TEST_LSOF_FAILS'],'w').close()\n time.sleep(float(os.environ['FUBON_TEST_STOP_SECONDS']));os._exit(0)\nif os.environ.get('FUBON_TEST_STOP_SECONDS'):signal.signal(signal.SIGTERM,linger)\nserver.serve_forever()\n`);
    await writeFile(path.join(root, 'bin/uv'), `#!${python}\nimport json,os,sys\nroot=os.path.dirname(os.path.dirname(os.path.realpath(__file__)))\nwith open(root+'/uv-args.json','w') as out: json.dump(sys.argv[1:],out)\nos.chdir(root+'/server')\nos.execv(sys.executable,[sys.executable,root+'/server/.venv/bin/fubon-bridge']+sys.argv[sys.argv.index('fubon-bridge')+1:])\n`);
    await chmod(path.join(root, 'bin/uv'), 0o700);
    const [uiPort, apiPort] = ports ?? [await freePort(), await freePort()];
    const args = ['--ui-port', String(uiPort), '--api-port', String(apiPort), '--no-browser'];
    const env = { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, FUBON_MODE: 'demo' };
    const command = (action: string, timeout = 12000, extra: NodeJS.ProcessEnv = {}, more: string[] = []) => exec(process.execPath, ['scripts/dev-fubon.mjs', ...(action === 'start' ? [] : [action]), ...args, ...more], { cwd: root, env: { ...env, ...extra }, timeout }).then(r => ({ ...r, code: 0 })).catch(e => ({ stdout: e.stdout as string, stderr: e.stderr as string, code: e.code as number }));
    cleanup.stop = () => command('stop');
    const packageCommand = (action: string) => exec('pnpm', [action, '--', ...args], { cwd: root, env, timeout: 12000 }).then(r => ({ ...r, code: 0 })).catch(e => ({ stdout: e.stdout as string, stderr: e.stderr as string, code: e.code as number }));
    const packageStart = (action: string) => {
        const child = spawn('pnpm', [action, '--', ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let logs = '';
        child.stdout.on('data', chunk => { logs += chunk; });
        child.stderr.on('data', chunk => { logs += chunk; });
        children.push(child);
        return Object.assign(child, { logs: () => logs });
    };
    const start = (action = 'start', extra: NodeJS.ProcessEnv = {}, more: string[] = []) => {
        const child = spawn(process.execPath, ['scripts/dev-fubon.mjs', ...(action === 'start' ? [] : [action]), ...args, ...more], { cwd: root, env: { ...env, ...extra }, stdio: 'ignore' });
        children.push(child);
        return child;
    };
    const ready = async () => {
        for (let i = 0; i < 150; i++) {
            try {
                await fetch(`http://127.0.0.1:${uiPort}`).then(r => r.json());
                return await fetch(`http://127.0.0.1:${apiPort}/api/v1/passkeys/status`).then(r => r.json()) as { pid: number };
            } catch { await delay(40); }
        }
        throw new Error('Fixture startup timed out');
    };
    return { root, children, uiPort, apiPort, command, start, ready, env, args, packageCommand, packageStart };
}

afterEach(async () => {
    for (const { root, children, stop } of fixtures.splice(0)) {
        await stop?.();
        for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        for (let i = 0; i < 100 && children.some(c => c.exitCode === null && c.signalCode === null); i++) await delay(30);
        await stop?.();
        await rm(root, { recursive: true, force: true });
    }
});

describe.skipIf(!supported)('dev service commands with real isolated processes', () => {
    it('reports the running pair and repeated start exits successfully without replacing either service', async () => {
        const f = await fixture();
        f.start();
        const before = await f.ready();
        // A demo launch can switch to Paper without running uv again.
        const args: string[] = JSON.parse(await readFile(path.join(f.root, 'uv-args.json'), 'utf8'));
        const extras = args.flatMap((arg, i) => arg === '--extra' ? [args[i + 1]] : []);
        expect(extras).toEqual(expect.arrayContaining(['learning', 'fubon']));
        const repeated = await f.command('start');
        expect(repeated.code, repeated.stderr).toBe(0);
        expect(repeated.stdout).toContain('已在執行');
        expect(repeated.stdout).toContain('pnpm stop');
        expect((await f.ready()).pid).toBe(before.pid);
        const status = await f.command('status');
        expect(status.code, status.stderr).toBe(0);
        expect(status.stdout).toContain(f.root);
        expect(status.stdout).not.toContain('--built');
        expect(status.stdout).toContain('demo');
        expect(status.stdout).toContain(String(before.pid));
        expect((await f.command('stop')).code).toBe(0);
        await expect(fetch(`http://127.0.0.1:${f.apiPort}`)).rejects.toThrow();
    }, 25000);

    it('with --built builds first, then serves that build on the same ports under the same controls', async () => {
        const f = await fixture();
        f.start('start', {}, ['--built']);
        await f.ready();
        const calls = (await readFile(path.join(f.root, 'vite-calls.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { args: string[]; stream: string });
        expect(calls.map(call => call.args[0])).toEqual(['build', 'preview']);
        // Both use this launch's own folder, which no other build writes to.
        const outDir = `.fubon-dev/built-${f.uiPort}`;
        expect(calls[0].args).toEqual(['build', '--outDir', outDir]);
        expect(calls[1].args).toEqual(['preview', '--outDir', outDir, '--host', '127.0.0.1', '--port', String(f.uiPort), '--strictPort']);
        // The build must not carry this launch's port.
        expect(calls[0].stream).toBe('');
        const status = await f.command('status', 12000, {}, ['--built']);
        expect(status.stdout).toContain('已在執行');
        expect(status.stdout).toMatch(/重啟：pnpm restart .* --built$/m);
        const stopped = await f.command('stop');
        expect(stopped.code, stopped.stderr).toBe(0);
        expect((await f.command('status')).stdout).toContain('未執行');
    });

    it('with --built starts nothing when the build fails', async () => {
        const f = await fixture();
        await writeFile(path.join(f.root, 'build-fails'), '');
        const failed = await f.command('start', 12000, {}, ['--built']);
        expect(failed.code).toBe(1);
        expect(failed.stderr).toContain('前端建置失敗');
        expect(await readFile(path.join(f.root, 'vite-calls.log'), 'utf8')).not.toContain('preview');
        expect(existsSync(path.join(f.root, 'uv-args.json'))).toBe(false);
        expect((await f.command('status')).stdout).toContain('未執行');
    });

    it('restart replaces only this checkout pair and stop also works after restart', async () => {
        const f = await fixture();
        f.start();
        const before = await f.ready();
        f.start('restart');
        let after = before;
        for (let i = 0; i < 150 && after.pid === before.pid; i++) { await delay(50); try { after = await f.ready(); } catch { /* restarting */ } }
        expect(after.pid).not.toBe(before.pid);
        const stopped = await f.command('stop');
        expect(stopped.code, stopped.stderr).toBe(0);
        expect((await f.command('status')).stdout).toContain('未執行');
    }, 25000);

    it('waits for a bridge that keeps shutting down after it stopped listening', async () => {
        const f = await fixture();
        // The real bridge closes its port at once, then finishes requests and broker connections.
        f.start('start', { FUBON_TEST_STOP_SECONDS: '9' });
        await f.ready();
        const began = Date.now();
        const stopped = await f.command('stop', 25000);
        expect(stopped.code, stopped.stderr).toBe(0);
        expect(Date.now() - began).toBeGreaterThan(8500);
        expect((await f.command('status')).stdout).toContain('未執行');
    }, 40000);

    it('keeps waiting when one look at the processes fails', async () => {
        const f = await fixture();
        // Stands in for an lsof that times out on a busy machine: the first call made while
        // the marker exists fails. The bridge creates the marker when the stop signal arrives.
        const marker = path.join(f.root, 'lsof-fails');
        await writeFile(path.join(f.root, 'bin/lsof'), `#!/bin/sh\nif [ -f "$FUBON_TEST_LSOF_FAILS" ]; then rm -f "$FUBON_TEST_LSOF_FAILS"; exit 2; fi\nPATH="\${PATH#*:}" exec lsof "$@"\n`);
        await chmod(path.join(f.root, 'bin/lsof'), 0o700);
        f.start('start', { FUBON_TEST_STOP_SECONDS: '2', FUBON_TEST_LSOF_FAILS: marker });
        await f.ready();
        const stopped = await f.command('stop', 20000, { FUBON_TEST_LSOF_FAILS: marker });
        expect(stopped.code, stopped.stderr).toBe(0);
        expect(existsSync(marker)).toBe(false);
        expect((await f.command('status')).stdout).toContain('未執行');
    }, 30000);

    it('says that it could not look, not that the services are still up, when the looks keep failing', async () => {
        const f = await fixture();
        // The real wait is 100 seconds; this copy of the script gives up after three.
        const script = path.join(f.root, 'scripts/dev-fubon-processes.mjs');
        const source = await readFile(script, 'utf8');
        expect(source).toContain('const STOP_WAIT_MS = 100000;');
        await writeFile(script, source.replace('const STOP_WAIT_MS = 100000;', 'const STOP_WAIT_MS = 3000;'));
        const marker = path.join(f.root, 'lsof-fails');
        await writeFile(path.join(f.root, 'bin/lsof'), `#!/bin/sh\nif [ -f "$FUBON_TEST_LSOF_FAILS" ]; then exit 2; fi\nPATH="\${PATH#*:}" exec lsof "$@"\n`);
        await chmod(path.join(f.root, 'bin/lsof'), 0o700);
        f.start('start', { FUBON_TEST_STOP_SECONDS: '1', FUBON_TEST_LSOF_FAILS: marker });
        await f.ready();
        const stopped = await f.command('stop', 20000, { FUBON_TEST_LSOF_FAILS: marker });
        expect(stopped.code).toBe(1);
        expect(stopped.stderr).toContain('無法確認服務是否已停止');
        await rm(marker);
        expect((await f.command('status')).stdout).toContain('未執行');
    }, 30000);

    it('still says the services have not stopped when an earlier look failed and later ones worked', async () => {
        const f = await fixture();
        const script = path.join(f.root, 'scripts/dev-fubon-processes.mjs');
        const source = await readFile(script, 'utf8');
        expect(source).toContain('const STOP_WAIT_MS = 100000;');
        await writeFile(script, source.replace('const STOP_WAIT_MS = 100000;', 'const STOP_WAIT_MS = 3000;'));
        const marker = path.join(f.root, 'lsof-fails');
        await writeFile(path.join(f.root, 'bin/lsof'), `#!/bin/sh\nif [ -f "$FUBON_TEST_LSOF_FAILS" ]; then rm -f "$FUBON_TEST_LSOF_FAILS"; exit 2; fi\nPATH="\${PATH#*:}" exec lsof "$@"\n`);
        await chmod(path.join(f.root, 'bin/lsof'), 0o700);
        // The bridge outlasts the shortened wait, so the last looks work and show it still there.
        f.start('start', { FUBON_TEST_STOP_SECONDS: '6', FUBON_TEST_LSOF_FAILS: marker });
        await f.ready();
        const stopped = await f.command('stop', 20000, { FUBON_TEST_LSOF_FAILS: marker });
        expect(stopped.code).toBe(1);
        expect(existsSync(marker)).toBe(false);
        expect(stopped.stderr).toContain('服務尚未完成停止');
        for (let i = 0; i < 100 && !(await f.command('status')).stdout.includes('未執行'); i++) await delay(100);
        expect((await f.command('status')).stdout).toContain('未執行');
    }, 40000);

    it('refuses to stop services from a different checkout even on explicitly selected ports', async () => {
        const first = await fixture();
        first.start();
        const before = await first.ready();
        const other = await fixture([first.uiPort, first.apiPort]);
        const stopped = await other.command('stop');
        expect(stopped.code).not.toBe(0);
        expect(stopped.stderr).toContain('其他');
        expect((await first.ready()).pid).toBe(before.pid);
    }, 25000);

    it('identifies and stops an older pair that has no launcher record', async () => {
        const f = await fixture();
        const ui = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(f.uiPort)], { cwd: f.root, env: f.env, stdio: 'ignore' });
        const api = spawn('uv', ['run', '--directory', 'server', 'fubon-bridge', '--ui-url', `http://localhost:${f.uiPort}`], { cwd: f.root, env: { ...f.env, FUBON_PORT: String(f.apiPort), FUBON_LEGACY_TEST: '1' }, stdio: 'ignore' });
        f.children.push(ui, api);
        await f.ready();
        expect((await f.command('status')).stdout).toContain('模式：未記錄');
        const stopped = await f.command('stop');
        expect(stopped.code, stopped.stderr).toBe(0);
        await expect(fetch(`http://127.0.0.1:${f.apiPort}`)).rejects.toThrow();
    }, 25000);

    it('keeps an unrelated listener alive and explains a partial startup instead of spawning another API', async () => {
        const f = await fixture();
        const foreign = spawn(process.execPath, ['-e', `require('node:http').createServer((q,s)=>s.end('foreign')).listen(${f.apiPort},'127.0.0.1')`], { cwd: f.root, stdio: 'ignore' });
        f.children.push(foreign);
        for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${f.apiPort}`); break; } catch { await delay(30); } }
        expect((await f.command('start')).code).not.toBe(0);
        expect((await f.command('stop')).code).not.toBe(0);
        expect(await fetch(`http://127.0.0.1:${f.apiPort}`).then(r => r.text())).toBe('foreign');
    }, 25000);

    it('does not start a replacement API for an older UI-only pair, but explicit stop can clean that UI', async () => {
        const f = await fixture();
        const ui = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(f.uiPort)], { cwd: f.root, env: f.env, stdio: 'ignore' });
        f.children.push(ui);
        for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${f.uiPort}`); break; } catch { await delay(30); } }
        const start = await f.command('start');
        expect(start.code).not.toBe(0);
        expect(start.stdout).toContain('僅部分服務');
        await expect(fetch(`http://127.0.0.1:${f.apiPort}`)).rejects.toThrow();
        expect((await f.command('stop')).code).toBe(0);
    }, 25000);

    it('rejects a stale launcher PID fingerprint and stops only the verified listeners', async () => {
        const f = await fixture();
        f.start();
        await f.ready();
        await writeFile(path.join(f.root, '.fubon-dev', `${f.uiPort}-${f.apiPort}.json`), JSON.stringify({
            id: 'stale', root: await realpath(f.root), pid: process.pid,
            fingerprint: 'a previous process with a reused PID', uiPort: f.uiPort, apiPort: f.apiPort, mode: 'live',
        }));
        const status = await f.command('status');
        expect(status.stdout).toContain('模式：demo');
        expect((await f.command('stop')).code).toBe(0);
        expect(process.kill(process.pid, 0)).toBe(true);
    }, 25000);

    it('concurrent starts leave just one managed pair and both callers avoid a duplicate-port failure', async () => {
        const f = await fixture();
        const first = f.start();
        const second = f.start();
        await f.ready();
        for (let i = 0; i < 100 && first.exitCode === null && second.exitCode === null; i++) await delay(30);
        const completed = [first, second].filter(c => c.exitCode !== null);
        expect(completed).toHaveLength(1);
        expect(completed[0]!.exitCode).toBe(0);
        expect((await f.command('stop')).code).toBe(0);
    }, 25000);

    it('package restart followed by one package stop stays stopped after pnpm finishes its lifecycle', async () => {
        const f = await fixture();
        f.packageStart('start');
        const before = await f.ready();
        const restart = f.packageStart('restart');
        let after = before;
        for (let i = 0; i < 150 && after.pid === before.pid; i++) { await delay(50); try { after = await f.ready(); } catch { /* restarting */ } }
        expect(after.pid, restart.logs()).not.toBe(before.pid);
        const stop = await f.packageCommand('stop');
        expect(stop.code, stop.stderr).toBe(0);
        for (let i = 0; i < 100 && restart.exitCode === null; i++) await delay(30);
        expect(restart.exitCode).toBe(0);
        await delay(500);
        expect((await f.packageCommand('status')).stdout).toContain('未執行');
        await expect(fetch(`http://127.0.0.1:${f.apiPort}`)).rejects.toThrow();
    }, 25000);

    it('does not treat inert Vite arguments on a foreign Node program as the executed script', async () => {
        const f = await fixture();
        const foreign = spawn(process.execPath, ['-e', `require('node:http').createServer((q,s)=>s.end('foreign')).listen(${f.uiPort},'127.0.0.1')`, 'node_modules/vite/bin/vite.js'], { cwd: f.root, stdio: 'ignore' });
        f.children.push(foreign);
        for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${f.uiPort}`); break; } catch { await delay(30); } }
        expect((await f.command('stop')).code).not.toBe(0);
        expect(await fetch(`http://127.0.0.1:${f.uiPort}`).then(r => r.text())).toBe('foreign');
    }, 25000);

    it('reports duplicate .env assignments as current configuration without claiming it is a running mode', async () => {
        const f = await fixture();
        await writeFile(path.join(f.root, '.env'), 'FUBON_MODE=demo\nFUBON_MODE=paper\n');
        const env = { ...f.env }; delete env.FUBON_MODE;
        const result = await exec(process.execPath, ['scripts/dev-fubon.mjs', 'status', ...f.args], { cwd: f.root, env });
        expect(result.stdout).toContain('模式：未記錄（目前設定：paper）');
    }, 25000);

    it('reports paper when neither .env nor FUBON_MODE selects a mode', async () => {
        const f = await fixture();
        await rm(path.join(f.root, '.env'));
        const env = { ...f.env }; delete env.FUBON_MODE;
        const result = await exec(process.execPath, ['scripts/dev-fubon.mjs', 'status', ...f.args], { cwd: f.root, env });
        expect(result.stdout).toContain('模式：未記錄（目前設定：paper）');
    }, 25000);

    it('reports saved UI mode before environment and refuses invalid saved selections', async () => {
        const f = await fixture();
        const file = path.join(f.root, 'server/.mode-settings.json');
        for (const [contents, expected] of [
            [JSON.stringify({ mode: 'paper', live_enabled: false }), 'paper'],
            [JSON.stringify({ mode: 'live', live_enabled: true }), 'live'],
            [JSON.stringify({ mode: 'demo' }), 'demo'],
            [JSON.stringify({ mode: 'live', live_enabled: false }), 'unknown'],
            [JSON.stringify({ mode: 'paper', live_enabled: 'false' }), 'unknown'],
            [JSON.stringify({ mode: 'paper', extra: true }), 'unknown'],
            ['{broken', 'unknown'],
        ]) {
            await writeFile(file, contents!);
            expect((await f.command('status')).stdout).toContain(`目前設定：${expected}`);
        }
        await rm(file);
        await mkdir(file);
        expect((await f.command('status')).stdout).toContain('目前設定：unknown');
    }, 25000);

    it('recognizes absolute executable arguments when ps comm returns only the executable name', async () => {
        const f = await fixture();
        const python = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
        const ps = execFileSync('which', ['ps'], { encoding: 'utf8' }).trim();
        await writeFile(path.join(f.root, 'bin/ps'), `#!${python}\nimport os,subprocess,sys\nr=subprocess.run([${JSON.stringify(ps)}]+sys.argv[1:],capture_output=True,text=True)\nsys.stdout.write(os.path.basename(r.stdout.strip())+'\\n' if sys.argv[-1]=='comm=' and r.stdout.strip() else r.stdout)\nsys.stderr.write(r.stderr)\nsys.exit(r.returncode)\n`);
        await chmod(path.join(f.root, 'bin/ps'), 0o700);
        f.start();
        const before = await f.ready();
        const repeated = await f.command('start');
        expect(repeated.code, repeated.stderr).toBe(0);
        expect(repeated.stdout).toContain('已在執行');
        expect((await f.ready()).pid).toBe(before.pid);
        expect((await f.command('stop')).code).toBe(0);
    }, 25000);

    it('serializes stale-record recovery so a paused remover cannot delete a new reservation', async () => {
        const f = await fixture();
        const root = await realpath(f.root);
        const file = path.join(root, '.fubon-dev', `${f.uiPort}-${f.apiPort}.json`);
        await mkdir(path.dirname(file));
        await writeFile(file, JSON.stringify({ id: 'stale', root, uiPort: f.uiPort, apiPort: f.apiPort, pid: 2147483647, fingerprint: 'gone' }));
        const worker = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';\nconst root=${JSON.stringify(root)},file=${JSON.stringify(file)};\nif(process.argv[2]==='B'){const unlink=fs.unlinkSync;fs.unlinkSync=(p)=>{if(p===file){fs.writeFileSync(root+'/waiting','');while(!fs.existsSync(root+'/release'))Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);}return unlink(p);};syncBuiltinESMExports();}\nconst {claimServices}=await import('./dev-fubon-processes.mjs');const release=await claimServices(root,{uiPort:${f.uiPort},apiPort:${f.apiPort}});fs.writeFileSync(root+'/'+process.argv[2]+'-result',String(!!release));setInterval(()=>{},1000);process.on('SIGTERM',()=>{release?.();process.exit();});`;
        await writeFile(path.join(root, 'scripts/dev-fubon.mjs'), worker);
        // This fixture temporarily replaces the CLI with claim workers.
        fixtures.find(item => item.root === f.root)!.stop = undefined;
        const run = (name: string) => { const p = spawn(process.execPath, ['scripts/dev-fubon.mjs', name], { cwd: root, env: f.env, stdio: 'ignore' }); f.children.push(p); return p; };
        run('B');
        for (let i = 0; i < 200 && !existsSync(path.join(root, 'waiting')); i++) await delay(20);
        expect(existsSync(path.join(root, 'waiting'))).toBe(true);
        run('A');
        await delay(150);
        await writeFile(path.join(root, 'release'), '');
        for (let i = 0; i < 200 && (!existsSync(path.join(root, 'A-result')) || !existsSync(path.join(root, 'B-result'))); i++) await delay(20);
        const results = await Promise.all(['A', 'B'].map(name => import('node:fs/promises').then(fs => fs.readFile(path.join(root, name + '-result'), 'utf8'))));
        expect(results.sort()).toEqual(['false', 'true']);
    }, 25000);
});
