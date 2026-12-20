#!/usr/bin/env node
// Leak test for browser agents. Plants random strings in a session, then searches the
// disk for them.
//   node src/audit.mjs                                     test traceless
//   node src/audit.mjs [--scan DIR]... -- CMD {url} {goal} test any other agent
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Browser, sleep } from './browser.mjs';
import { Model } from './model.mjs';
import { run } from './agent.mjs';

export const KINDS = { url: 'page address', page: 'page text', cookie: 'cookie', storage: 'local storage', indexeddb: 'IndexedDB', typed: 'typed text' };
const H = homedir();
const ROOTS = [tmpdir(), process.cwd(), ...['.ollama/logs', '.cache', '.config', '.local/state', '.local/share',
  ...(process.platform === 'darwin' ? ['Library/Logs', 'Library/Application Support/Google', 'Library/Caches/Google', 'Library/Saved Application State'] : [])].map((d) => join(H, d))];

const plant = () => Object.fromEntries(Object.keys(KINDS).map((k) => [k, `cnry${k}${randomBytes(8).toString('hex')}`]));

// The page builds its cookie and storage strings from reversed text. A cached copy of the
// HTML therefore cannot pass for a cookie or storage leak: each kind is found on its own.
function html(c) {
  const rev = (s) => `'${[...s].reverse().join('')}'.split('').reverse().join('')`;
  return `<!doctype html><meta charset=utf-8><title>Note</title><h1>Note</h1><p>${c.page}</p><label>Note <input id=n></label><button id=b>Save</button><p id=out></p><script>
document.cookie=${rev(c.cookie)}+'=1;max-age=99999';localStorage.k=${rev(c.storage)};
const r=indexedDB.open('d');r.onupgradeneeded=()=>r.result.createObjectStore('s');
r.onsuccess=()=>{const t=r.result.transaction('s','readwrite');t.objectStore('s').put(${rev(c.indexeddb)},'k');t.oncomplete=()=>fetch('/ran',{method:'POST'})};
b.onclick=()=>{localStorage.note=n.value;out.textContent='Note saved';fetch('/saved',{method:'POST',body:n.value})}</script>`;
}

async function serve(c) {
  const seen = { opened: false, ran: false, saved: false };
  const s = createServer(async (q, r) => {
    if (q.method === 'GET' && q.url === `/${c.url}`) {
      seen.opened = true;
      r.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'max-age=3600' }); return r.end(html(c));
    }
    let body = ''; for await (const d of q) body += d;
    if (q.method === 'POST' && q.url === '/ran') seen.ran = true;
    if (q.method === 'POST' && q.url === '/saved' && body.includes(c.typed)) seen.saved = true;
    r.writeHead(q.method === 'POST' ? 204 : 404); r.end();
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { seen, url: `http://127.0.0.1:${s.address().port}/${c.url}`, close: () => { s.closeAllConnections(); s.close(); } };
}

export async function scan(root, c, since, res = { files: 0, skipped: 0, unreadable: 0, hits: [] }) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT') res.unreadable++; return res; }
  for (const e of entries) {
    const p = join(root, e.name);
    for (const [kind, v] of Object.entries(c)) if (e.name.includes(v)) res.hits.push({ kind, file: p });
    if (e.isDirectory()) { await scan(p, c, since, res); continue; }
    if (!e.isFile()) continue;
    try {
      const s = await stat(p);
      if (s.mtimeMs < since) continue;
      if (s.size > 5e8) { res.skipped++; continue; }
      const b = await readFile(p); res.files++;
      for (const [kind, v] of Object.entries(c)) if (b.includes(v) || b.includes(Buffer.from(v, 'utf16le'))) res.hits.push({ kind, file: p });
    } catch { res.unreadable++; }
  }
  return res;
}
async function scanAll(roots, c, since) {
  const res = { files: 0, skipped: 0, unreadable: 0, hits: [] }, done = [];
  // Overlapping folders are searched once.
  const real = (await Promise.all(roots.map((r) => realpath(r).catch(() => null)))).filter(Boolean).sort((a, b) => a.length - b.length);
  for (const r of real) if (!done.some((d) => r === d || r.startsWith(d + '/'))) { done.push(r); await scan(r, c, since, res); }
  return { ...res, roots: done };
}

const goalFor = (c) => `Type ${c.typed} in the Note field and save it.`;
// What the session really exercised. A string that was never used cannot count as clean.
const tested = (s) => ({ url: s.opened, page: s.opened, cookie: s.ran, storage: s.ran, indexeddb: s.ran, typed: s.saved });

// Runs someone else's agent on the planted page, then searches after it exits.
export async function auditCommand(cmd, { roots = ROOTS, wait = 3, stdio = 'inherit', timeout = 600 } = {}) {
  const c = plant(), since = Date.now() - 1000, site = await serve(c);
  try {
    const argv = cmd.map((a) => a.replaceAll('{url}', site.url).replaceAll('{goal}', goalFor(c)));
    const code = await new Promise((ok, bad) => {
      const p = spawn(argv[0], argv.slice(1), { stdio }), t = setTimeout(() => p.kill(), timeout * 1000);
      p.once('error', (e) => { clearTimeout(t); bad(e); }); p.once('exit', (x) => { clearTimeout(t); ok(x); });
    });
    await sleep(wait * 1000);
    const res = await scanAll(roots, c, since), t = tested(site.seen);
    const leaked = new Set(res.hits.map((h) => h.kind));
    const verdict = leaked.size ? 'LEAK' : Object.values(t).every(Boolean) ? 'CLEAN' : 'INCOMPLETE';
    return { ...res, code, tested: t, leaked, verdict };
  } finally { site.close(); }
}

// Drives our own browser. `persistent` is the control: a normal on-disk profile.
async function session(persistent, model) {
  const c = plant(), since = Date.now() - 1000, site = await serve(c);
  const b = await Browser.launch({ headless: true, persistent });
  let profile, modelDidIt;
  try {
    await b.goto(site.url);
    await run({ browser: b, model, goal: goalFor(c), maxTurns: 4 });
    modelDidIt = site.seen.saved;
    // This tests retention, not skill. The model has seen the page by now; type and save
    // here through the same input path, so that every kind is always exercised.
    const snap = await b.snapshot(), at = (l) => snap.items.find((i) => i.label === l).id;
    await b.call('prepare', at('Note')); await b.insert(c.typed);
    const { x, y } = await b.call('locate', at('Save'), 'Save'); await b.mouse(x, y);
    for (let i = 0; i < 60 && !(site.seen.saved && site.seen.ran); i++) await sleep(50);
    await b.quit();
    profile = await scan(b.dir, c, 0); // Before deletion: what a crash would leave behind.
  } finally { await b.close(); site.close(); }
  return { tested: tested(site.seen), modelDidIt, profile, disk: await scanAll(ROOTS, c, since) };
}

async function selfAudit() {
  const model = new Model({ url: process.env.SERVER, model: process.env.MODEL, api: process.env.API });
  let control, real;
  try { control = await session(true, model); real = await session(false, model); } finally { await model.unload().catch(() => {}); }
  const has = (r, k) => [...r.profile.hits, ...r.disk.hits].some((h) => h.kind === k);
  console.log('| Planted in | Normal profile | traceless |\n|---|---|---|');
  for (const [k, name] of Object.entries(KINDS)) console.log(`| ${name} | ${[control, real].map((r) => (has(r, k) ? 'found on disk' : r.tested[k] ? 'not found' : 'NOT TESTED')).join(' | ')} |`);
  console.log(`\ntraceless: ${real.profile.files} profile files and ${real.disk.files} other changed files searched, ${real.disk.skipped} skipped, ${real.disk.unreadable} unreadable. Model finished the task itself: ${real.modelDidIt ? 'yes' : 'no'}.`);
  for (const h of [...real.profile.hits, ...real.disk.hits]) console.log(`LEAK ${KINDS[h.kind]}: ${h.file}`);
  const blind = Object.keys(KINDS).filter((k) => !has(control, k));
  if (blind.length) console.log(`The control did not leak: ${blind.map((k) => KINDS[k]).join(', ')}. The test proves nothing about those.`);
  const ok = !blind.length && Object.keys(KINDS).every((k) => real.tested[k] && !has(real, k));
  console.log(ok ? 'PASS' : 'FAIL');
  return ok ? 0 : 1;
}

async function main() {
  const { values: o, positionals: cmd } = parseArgs({ allowPositionals: true, options: { scan: { type: 'string', multiple: true, default: [] }, wait: { type: 'string', default: '3' }, help: { type: 'boolean' } } });
  if (o.help) { console.log('traceless-audit                                          test traceless\ntraceless-audit [--scan DIR]... [--wait SECONDS] -- CMD  test another agent; {url} and {goal} are filled in'); return 0; }
  if (!cmd.length) return selfAudit();
  if (!cmd.some((a) => a.includes('{url}'))) { console.error('The command needs {url}, and {goal} if it takes a task.'); return 2; }
  const r = await auditCommand(cmd, { roots: [...ROOTS, ...o.scan.map((d) => resolve(d))], wait: +o.wait });
  console.log('\n| Planted in | Result |\n|---|---|');
  for (const [k, name] of Object.entries(KINDS)) console.log(`| ${name} | ${r.leaked.has(k) ? 'found on disk' : r.tested[k] ? 'not found' : 'not tested: the agent did not get that far'} |`);
  for (const h of r.hits) console.log(`LEAK ${KINDS[h.kind]}: ${h.file}`);
  console.log(`\nSearched ${r.files} changed files (${r.skipped} skipped, ${r.unreadable} unreadable) in:\n${r.roots.map((d) => `  ${d}`).join('\n')}\nAdd the agent's own data folder with --scan if it is not listed.\n${r.verdict}`);
  return { CLEAN: 0, LEAK: 1, INCOMPLETE: 2 }[r.verdict];
}
if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) process.exitCode = await main();
