// Same model, server, pages and settle rule for each mode. Only the loop differs.
import { randomBytes } from 'node:crypto';
import { Browser } from '../src/browser.mjs';
import { Model } from '../src/model.mjs';
import { run } from '../src/agent.mjs';
import { serve, saved, TASKS } from './site.mjs';

const REPS = +(process.env.REPS ?? 3), TURNS = 10, LIMIT = 60_000;
// The screenshot loop is slow on a laptop, so it gets fewer repeats.
const SHOT_REPS = +(process.env.SHOT_REPS ?? 1);
const base = new Model({ url: process.env.SERVER, model: process.env.MODEL, api: process.env.API });
// A fresh first line per run stops one mode reusing another's prompt cache. Reuse within a run still works.
let nonce = '';
const model = { unload: () => base.unload(), stream: (msgs, o) => base.stream(msgs.map((m, i) => (i ? m : { ...m, content: `Session ${nonce}\n${m.content}` })), o) };

const VISION = `You operate a web browser from screenshots. Reply with exactly one JSON action and nothing else:
{"action":"click","x":0-1000,"y":0-1000} | {"action":"type","text":"..."} (types in the focused field) | {"action":"key","key":"Enter"|"Tab"|"ArrowDown"|"ArrowUp"} | {"action":"scroll","dir":"down"|"up"} | {"action":"done","answer":"..."}
x and y are relative to the image, from 0 to 1000. Use done only when the screenshot shows the goal is finished.`;
// The baseline's output is constrained as well, so no mode loses turns to bad syntax.
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const pos = { type: 'integer', minimum: 0, maximum: 1000 }, str = { type: 'string', minLength: 1 };
const VISION_SCHEMA = { anyOf: [obj({ action: { enum: ['click'] }, x: pos, y: pos }), obj({ action: { enum: ['type'] }, text: str }),
  obj({ action: { enum: ['key'] }, key: { enum: ['Enter', 'Tab', 'ArrowDown', 'ArrowUp'] } }), obj({ action: { enum: ['scroll'] }, dir: { enum: ['down', 'up'] } }), obj({ action: { enum: ['done'] }, answer: str })] };
async function screenshotLoop({ browser, goal, stats, signal }) {
  const history = [], t0 = performance.now();
  Object.assign(stats, { turns: 0, actions: 0, firstActionMs: null });
  const { w, h } = (await browser.send('Runtime.evaluate', { expression: '({w:innerWidth,h:innerHeight})', returnByValue: true })).result.value;
  const end = (ok, answer) => { stats.ms = performance.now() - t0; return { ok, answer }; };
  for (let i = 0; i < TURNS; i++) {
    stats.turns++;
    let out = '';
    for await (const t of model.stream([{ role: 'system', content: VISION }, { role: 'user', content: `Goal: ${goal}\nDone so far:\n${history.join('\n') || 'nothing'}\nNext action:` }], { signal, schema: VISION_SCHEMA, image: await browser.screenshot() })) out += t;
    let a; try { a = JSON.parse(/\{.*\}/s.exec(out)[0]); } catch { history.push('invalid reply'); continue; }
    if (a.action === 'done') return end(true, String(a.answer));
    if (a.action === 'click') await browser.mouse(a.x / 1000 * w, a.y / 1000 * h);
    else if (a.action === 'type') await browser.insert(String(a.text));
    else if (a.action === 'key') await browser.key(a.key).catch(() => {});
    else if (a.action === 'scroll') await browser.call('scroll', a.dir);
    stats.firstActionMs ??= performance.now() - t0; stats.actions++;
    history.push(JSON.stringify(a)); await browser.settle();
  }
  return end(false, '');
}
const approve = async () => true;
const MODES = {
  traceless: (x) => run({ ...x, model, approve, maxTurns: TURNS }),
  'one action per turn': (x) => run({ ...x, model, approve, maxTurns: TURNS, single: true }),
  'screenshot loop': screenshotLoop,
};
const rotate = (a, n) => a.map((_, i) => a[(i + n) % a.length]);
const site = await serve(), rows = [];
try {
  for await (const _ of model.stream([{ role: 'user', content: 'Reply: ok' }], { maxTokens: 5 })); // load weights first
  for (let rep = 0; rep < REPS; rep++) for (const [ti, t] of TASKS.entries()) for (const [mode, fn] of rotate(Object.entries(MODES), rep + ti)) {
    if (mode === 'screenshot loop' && rep >= SHOT_REPS) continue;
    nonce = randomBytes(8).toString('hex');
    const b = await Browser.launch({ headless: true }), stats = {};
    try {
      await b.goto(site.base + t.path);
      const t0 = performance.now();
      const r = await fn({ browser: b, goal: t.goal, stats, signal: AbortSignal.timeout(LIMIT) })
        .catch((e) => { if (e.name !== 'TimeoutError') throw e; stats.ms = performance.now() - t0; return { ok: false, answer: 'time limit' }; });
      rows.push({ mode, task: t.name, heldOut: !!t.heldOut, ok: r.ok && !!t.check(await saved(b), r.answer), ...stats });
    } finally { await b.close(); }
    const x = rows.at(-1);
    console.log(`${x.mode} | ${x.task} | ${x.ok ? 'pass' : 'FAIL'} | ${(x.ms / 1000).toFixed(1)}s | first action ${x.firstActionMs ? (x.firstActionMs / 1000).toFixed(1) + 's' : '-'} | ${x.turns} turns | ${x.actions} actions`);
  }
} finally { site.close(); await model.unload().catch(() => {}); }
const med = (a) => { a = a.filter((v) => v != null).sort((x, y) => x - y); const m = a.length >> 1; return a.length ? (a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2) / 1000 : NaN; };
console.log('\n| Loop | Solved | Held-out solved | Median time | Median first action |\n|---|---|---|---|---|');
for (const mode of Object.keys(MODES)) {
  const r = rows.filter((x) => x.mode === mode);
  console.log(`| ${mode} | ${r.filter((x) => x.ok).length}/${r.length} | ${r.filter((x) => x.heldOut && x.ok).length}/${r.filter((x) => x.heldOut).length} | ${med(r.map((x) => x.ms)).toFixed(1)} s | ${med(r.map((x) => x.firstActionMs)).toFixed(1)} s |`);
}
