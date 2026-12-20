// Chrome over --remote-debugging-pipe. No TCP debugging port is opened, so other
// local processes cannot attach to the session.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pageScript } from './page.mjs';

const CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
];

const FLAGS = [
  '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--disable-breakpad', '--disable-crash-reporter', '--disable-domain-reliability',
  '--disable-default-apps', '--disable-extensions', '--metrics-recording-only',
  '--password-store=basic', '--use-mock-keychain', '--disk-cache-size=1',
  '--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication',
  '--window-size=1280,800',
];

class Pipe {
  #id = 0; #pending = new Map(); #buf = []; #listeners = new Set();
  constructor(proc) {
    this.out = proc.stdio[3];
    this.out.on('error', () => {});
    proc.stdio[4].on('data', (d) => this.#read(d));
    proc.on('exit', () => this.#fail(new Error('Chrome exited')));
    proc.on('error', (e) => this.#fail(e));
  }
  #fail(e) { for (const p of this.#pending.values()) p.reject(e); this.#pending.clear(); this.dead = e; }
  #read(chunk) {
    let i;
    while ((i = chunk.indexOf(0)) !== -1) {
      this.#buf.push(chunk.subarray(0, i));
      chunk = chunk.subarray(i + 1);
      const msg = JSON.parse(Buffer.concat(this.#buf).toString());
      this.#buf = [];
      if (msg.id) {
        const p = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        if (msg.error) p?.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p?.resolve(msg.result);
      } else for (const l of this.#listeners) l(msg);
    }
    if (chunk.length) this.#buf.push(chunk);
  }
  on(fn) { this.#listeners.add(fn); return () => this.#listeners.delete(fn); }
  send(method, params = {}, sessionId) {
    if (this.dead) return Promise.reject(this.dead);
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method });
      this.out.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };

// A killed process cannot clean up after itself, so the next launch does it.
// Its Chrome notices the closed pipe, then writes to the profile for a few seconds
// while exiting, so deletion has to wait for that process to end.
async function sweep(root) {
  for (const name of await readdir(root)) {
    const pid = +/^traceless-(\d+)-/.exec(name)?.[1];
    if (!pid || alive(pid)) continue;
    const chrome = +(await readFile(join(root, name, 'chrome.pid'), 'utf8').catch(() => 0));
    for (let i = 0; chrome && alive(chrome) && i < 200; i++) await sleep(50);
    if (chrome && alive(chrome)) continue;
    await rm(join(root, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  }
}

export class Browser {
  // `persistent` uses the normal on-disk profile. It exists only as the audit's
  // positive control: the leak scanner has to find something there.
  static async launch({ headless = false, persistent = false, profileRoot = tmpdir() } = {}) {
    const bin = CANDIDATES.find((p) => p && existsSync(p));
    if (!bin) throw new Error('Chrome not found. Set CHROME_PATH.');
    const b = new Browser();
    await sweep(profileRoot);
    b.dir = await mkdtemp(join(profileRoot, `traceless-${process.pid}-`));
    // The control keeps Chrome's disk cache on, as a normal profile would.
    const flags = persistent ? FLAGS.filter((f) => !f.startsWith('--disk-cache-size')) : FLAGS;
    const args = [...flags, `--user-data-dir=${b.dir}`, ...(headless ? ['--headless=new'] : []), 'about:blank'];
    b.proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    b.exited = new Promise((r) => { b.proc.once('exit', r); b.proc.once('error', r); });
    b.cdp = new Pipe(b.proc);
    try {
      if (b.proc.pid) await writeFile(join(b.dir, 'chrome.pid'), String(b.proc.pid));
      const opts = {};
      if (!persistent) {
        // Browser contexts made over CDP are off the record: cookies, cache and
        // storage live in memory.
        opts.browserContextId = (await b.cdp.send('Target.createBrowserContext')).browserContextId;
        await b.cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', ...opts });
      }
      const { targetId } = await b.cdp.send('Target.createTarget', { url: 'about:blank', newWindow: !persistent, ...opts });
      await b.#attach(targetId);
      // Follow links that open a new tab.
      b.cdp.on((m) => {
        if (m.method === 'Target.targetCreated' && m.params.targetInfo.type === 'page' && m.params.targetInfo.openerId === b.targetId)
          b.switching = b.#attach(m.params.targetInfo.targetId).catch(() => {});
      });
      await b.cdp.send('Target.setDiscoverTargets', { discover: true });
    } catch (e) { await b.close(); throw e; }
    return b;
  }

  async #attach(targetId) {
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    this.targetId = targetId; this.session = sessionId;
    await this.send('Page.enable');
  }
  send(method, params) { return this.cdp.send(method, params, this.session); }

  async call(fn, ...args) {
    await this.switching;
    for (let attempt = 0; ; attempt++) {
      try {
        // An isolated world: the page cannot see or tamper with our helpers.
        const { frameTree } = await this.send('Page.getFrameTree');
        const { executionContextId } = await this.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'traceless' });
        const r = await this.send('Runtime.evaluate', {
          contextId: executionContextId, returnByValue: true, awaitPromise: true,
          expression: `(${pageScript})();globalThis.__tl.${fn}(...${JSON.stringify(args)})`,
        });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      } catch (e) {
        // Navigation can destroy the context between these calls.
        if (attempt >= 20 || !/context|navigat|frame/i.test(e.message)) throw e;
        await sleep(50);
      }
    }
  }

  async goto(url) {
    if (!/^https?:\/\//i.test(url)) throw new Error('Only http and https URLs are allowed');
    const r = await this.send('Page.navigate', { url });
    if (r.errorText) throw new Error(`Could not open page: ${r.errorText}`);
    await this.settle();
  }
  // Returns once the DOM has been quiet for 60 ms, instead of a fixed sleep.
  async settle(max = 3000) { await this.call('settle', 60, max).catch(() => {}); }
  snapshot() { return this.call('snapshot'); }
  async screenshot() {
    return (await this.send('Page.captureScreenshot', { format: 'jpeg', quality: 70 })).data;
  }
  async mouse(x, y) {
    const p = { x, y, button: 'left', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { ...p, type: 'mouseMoved', button: 'none' });
    await this.send('Input.dispatchMouseEvent', { ...p, type: 'mousePressed' });
    await this.send('Input.dispatchMouseEvent', { ...p, type: 'mouseReleased' });
  }
  insert(text) { return this.send('Input.insertText', { text }); }
  async key(key) {
    const codes = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38 };
    if (!codes[key]) throw new Error(`Unsupported key ${key}`);
    const p = { key, code: key, windowsVirtualKeyCode: codes[key] };
    await this.send('Input.dispatchKeyEvent', { ...p, type: 'keyDown', ...(key === 'Enter' ? { text: '\r' } : {}) });
    await this.send('Input.dispatchKeyEvent', { ...p, type: 'keyUp' });
  }

  async quit() {
    this.cdp.send('Browser.close').catch(() => {});
    const timer = setTimeout(() => this.proc.kill('SIGKILL'), 5000);
    await this.exited;
    clearTimeout(timer);
  }
  async close() {
    await this.quit();
    await rm(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
