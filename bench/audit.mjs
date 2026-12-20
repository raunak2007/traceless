// Plants random canaries everywhere a session holds private data, runs a real task,
// then searches the disk for them. The control run uses a normal on-disk profile and
// MUST leak; if it does not, the scanner is broken and the audit fails.
import { randomBytes } from 'node:crypto';
import { readdir, readFile, stat, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Browser } from '../src/browser.mjs';
import { Model } from '../src/model.mjs';
import { run } from '../src/agent.mjs';
import { serve, saved } from './site.mjs';

const H = homedir();
const ROOTS = [tmpdir(), process.cwd(), join(H, '.ollama', 'logs'), join(H, '.cache'),
  ...(process.platform === 'darwin' ? ['Library/Logs', 'Library/Application Support/Google', 'Library/Caches/Google', 'Library/Saved Application State'] : ['.config/google-chrome', '.config/chromium', '.local/state']).map((d) => join(H, d))];

async function scan(root, canaries, since, res) {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch { res.unreadable++; return; }
  for (const e of entries) {
    const p = join(root, e.name);
    if (e.isDirectory()) { await scan(p, canaries, since, res); continue; }
    if (!e.isFile()) continue;
    try {
      const s = await stat(p);
      if (s.mtimeMs < since) continue;
      if (s.size > 5e8) { res.skipped++; continue; }
      const b = await readFile(p); res.files++;
      for (const [name, c] of Object.entries(canaries))
        if (b.includes(c) || b.includes(Buffer.from(c, 'utf16le'))) res.hits.push({ canary: name, file: p });
    } catch { res.unreadable++; }
  }
}

async function session(persistent) {
  const c = Object.fromEntries(['page', 'cookie', 'storage', 'indexeddb', 'typed', 'url'].map((k) => [k, `cnry${k}${randomBytes(8).toString('hex')}`]));
  const since = Date.now() - 1000;
  const site = await serve({ [`/${c.url}`]: `<title>Note</title><h1>Note</h1><p>${c.page}</p><input aria-label=Note id=n><button onclick="window.saved=n.value;localStorage.typed=n.value;out.textContent='Note saved'">Save</button><p id=out></p>
    <script>document.cookie='k=${c.cookie};max-age=9999';localStorage.k='${c.storage}';const r=indexedDB.open('d');r.onupgradeneeded=()=>r.result.createObjectStore('s');r.onsuccess=()=>r.result.transaction('s','readwrite').objectStore('s').put('${c.indexeddb}','k')</script>` });
  const model = new Model({ url: process.env.SERVER, model: process.env.MODEL, api: process.env.API });
  const b = await Browser.launch({ headless: true, persistent });
  const profile = { files: 0, skipped: 0, unreadable: 0, hits: [] }, disk = { files: 0, skipped: 0, unreadable: 0, hits: [] };
  let completed, modelDidIt;
  try {
    await b.goto(`${site.base}/${c.url}`);
    await run({ browser: b, model, goal: `Type ${c.typed} in the Note field and save it.`, maxTurns: 4 });
    modelDidIt = (await saved(b)) === c.typed;
    // The audit tests retention, not skill. The model has now seen every canary that is
    // on the page; type and save here through the same input path, so coverage is certain.
    const seen = await b.snapshot(), at = (l) => seen.items.find((i) => i.label === l).id;
    await b.call('prepare', at('Note')); await b.insert(c.typed);
    const { x, y } = await b.call('locate', at('Save'), 'Save'); await b.mouse(x, y);
    await b.settle();
    completed = (await saved(b)) === c.typed;
    await b.quit();
    // Before deletion: what a crash or power cut would have left behind.
    await scan(b.dir, c, 0, profile);
  } finally { await b.close(); site.close(); }
  for (const r of ROOTS) await scan(r, c, since, disk);
  return { completed, modelDidIt, profile, disk };
}

const show = (n, r) => console.log(`${n}: text typed and saved: ${r.completed ? 'yes' : 'NO'} (by the model alone: ${r.modelDidIt ? 'yes' : 'no'})\n  profile before deletion: ${r.profile.hits.length} hits in ${r.profile.files} files (${[...new Set(r.profile.hits.map((h) => h.canary))].join(', ') || 'none'})\n  rest of disk: ${r.disk.hits.length} hits in ${r.disk.files} changed files, ${r.disk.skipped} skipped, ${r.disk.unreadable} unreadable${r.disk.hits.map((h) => `\n    ${h.canary}: ${h.file}`).join('')}`);
const control = await session(true); show('control (normal profile)', control);
const real = await session(false); show('traceless', real);
await new Model({ url: process.env.SERVER, model: process.env.MODEL, api: process.env.API }).unload().catch(() => {});
const ok = control.completed && control.profile.hits.some((h) => h.canary === 'typed') && real.completed && !real.profile.hits.length && !real.disk.hits.length;
console.log(ok ? 'PASS' : 'FAIL');
process.exitCode = ok ? 0 : 1;
