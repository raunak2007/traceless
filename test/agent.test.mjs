import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Browser } from '../src/browser.mjs';
import { Model } from '../src/model.mjs';
import { parse, isRisky, run, objects, schemaFor, grounded } from '../src/agent.mjs';
import { serve, saved, TASKS } from '../bench/site.mjs';

// Replays fixed replies; '@Label' becomes the id shown for that label.
// Plans are written one action per line for readability and sent as JSON.
const toJson = (plan) => JSON.stringify(plan.split('\n').map((l) => {
  let m;
  if ((m = /^(\d+) (\S+) ?(.*)$/.exec(l))) return { id: +m[1], do: m[2], ...(m[2] === 'type' ? { text: m[3] } : m[2] === 'pick' ? { option: m[3] } : {}) };
  if ((m = /^done (.*)$/.exec(l))) return { do: 'done', answer: m[1] };
  if ((m = /^key (.*)$/.exec(l))) return { do: 'key', key: m[1] };
  if ((m = /^open (.*)$/.exec(l))) return { do: 'open', url: m[1] };
  throw new Error(`bad test plan: ${l}`);
}));
const scripted = (...turns) => ({ prompts: [], async *stream(msgs) {
  const p = msgs.at(-1).content; this.prompts.push(p);
  yield toJson((turns.shift() ?? 'done end').replace(/@"([^"]+)"/g, (_, l) => p.split('\n').find((x) => x.includes(` "${l}"`) && /^\d/.test(x))?.split(' ')[0] ?? '999'));
} });
async function withPage(html, fn) {
  const site = await serve({ '/t': html }); let b;
  try { b = await Browser.launch({ headless: true }); await b.goto(site.base + '/t'); await fn(b, site); }
  finally { await b?.close(); site.close(); }
  assert.equal(existsSync(b.dir), false);
}

test('parse accepts valid actions and nothing else', () => {
  assert.deepEqual(parse({ id: 4, do: 'type', text: 'hello world' }), { op: 'type', id: 4, text: 'hello world' });
  assert.deepEqual(parse({ id: 12, do: 'click' }), { op: 'click', id: 12 });
  for (const bad of [null, 'x', { do: 'open', url: 'javascript:alert(1)' }, { do: 'open', url: 'file:///etc/passwd' }, { do: 'click' }, { id: 1, do: 'eval' }, { id: 1, do: 'type' }])
    assert.equal(parse(bad), null);
});
test('objects are yielded as they complete, whatever the chunking', async () => {
  const src = '[ {"do":"done","answer":"a } \\" { b"}, {"id":2,"do":"click"}, {"id":3,';
  for (const size of [1, 3, 100]) {
    const out = []; for await (const o of objects((async function* () { for (let i = 0; i < src.length; i += size) yield src.slice(i, i + size); })())) out.push(o);
    assert.deepEqual(out, [{ do: 'done', answer: 'a } " { b' }, { id: 2, do: 'click' }]);
  }
});
test('the schema offers only ids and actions on the page', () => {
  const s = JSON.stringify(schemaFor({ items: [{ id: 5, kind: 'button' }, { id: 6, kind: 'radio' }] }));
  assert(s.includes('"enum":[5]') && s.includes('"enum":[6]')); assert(!s.includes('"type"]') && !s.includes('"off"') && !s.includes('scroll'));
});
test('remote model servers are refused by default', () => {
  assert.throws(() => new Model({ url: 'https://api.example.com' }), /not this machine/);
  assert.throws(() => new Model({ url: 'http://api.example.com', allowRemote: true }), /https/);
  assert.throws(() => new Model({ url: 'http://localhost.evil.com' }), /not this machine/);
});
test('risky labels', () => { assert(isRisky('Pay now')); assert(isRisky('Delete account')); assert(!isRisky('Next page')); });

test('runs a multi-action plan in one turn, then verifies', () => withPage(
  `<input aria-label=Name id=n><button onclick="window.saved=n.value">Save</button>`, async (b) => {
    const m = scripted('@"Name" type Ada\n@"Save" click\ndone too early', 'done ok');
    const r = await run({ browser: b, model: m, goal: 'x' });
    assert.deepEqual(r, { ok: true, answer: 'ok' });
    assert.equal(await saved(b), 'Ada'); assert.equal(m.prompts.length, 2);
  }));
test('risky clicks and Enter submits need approval', () => withPage(
  `<form onsubmit="window.saved='sent';return false"><input aria-label=Msg><button>Send</button></form>`, async (b) => {
    for (const plan of ['@"Send" click', '@"Msg" type hi\nkey Enter']) {
      const r = await run({ browser: b, model: scripted(plan), goal: 'x' });
      assert.equal(r.ok, false); assert.equal(await saved(b), undefined);
    }
    await run({ browser: b, model: scripted('@"Msg" type hi\nkey Enter'), goal: 'x', approve: async () => true });
    assert.equal(await saved(b), 'sent');
  }));
test('secret fields are neither read nor typed into', () => withPage(
  `<input type=password aria-label=Pass value=hunter2secret>`, async (b) => {
    const m = scripted('@"Pass" type abc', 'done ok');
    await run({ browser: b, model: m, goal: 'x' });
    assert(!m.prompts.join().includes('hunter2secret'));
  }));
test('a plan stops when an element was relabelled or covered', () => withPage(
  `<button onclick="b2.textContent='Other'">One</button><button id=b2 onclick="window.saved=1">Two</button><button id=b3 style="position:fixed;top:300px;left:0" onclick="window.saved=1">Three</button><div style="position:fixed;top:250px;left:0;width:400px;height:200px;background:red"></div>`, async (b) => {
    await run({ browser: b, model: scripted('@"One" click\n@"Two" click', '@"Three" click', 'done ok'), goal: 'x' });
    assert.equal(await saved(b), undefined);
    // The first click must have landed, or this test proves nothing.
    const v = await b.send('Runtime.evaluate', { expression: 'b2.textContent', returnByValue: true });
    assert.equal(v.result.value, 'Other');
  }));
test('leaving the site needs approval', () => withPage('<p>hi', async (b) => {
  const r = await run({ browser: b, model: scripted('open https://evil.example/?q=secret'), goal: 'x' });
  assert.match(r.answer, /refused/);
}));
test('toggles are idempotent and mismatched verbs are refused', () => withPage(
  `<label><input type=checkbox id=a> A</label><label>Lang <select id=l><option>One<option>Two</select></label>`, async (b) => {
    const m = scripted('@"A" on\n@"A" on\n@"Lang" pick Two', '@"A" type off', '@"A" click extra', 'done ok');
    const r = await run({ browser: b, model: m, goal: 'x' });
    assert.equal(r.ok, true);
    const v = await b.send('Runtime.evaluate', { expression: 'a.checked+l.value', returnByValue: true });
    assert.equal(v.result.value, 'trueTwo');
  }));
test('every benchmark page can be solved, and its check accepts the solution', async () => {
  const plans = {
    settings: ['@"Dark mode" on\n@"Email updates" off\n@"Language" pick French\n@"Save" click', 'done ok'],
    form: ['@"Full name" type Ada Park\n@"City" type Lisbon\n@"Phone" type 5550142\n@"Save details" click', 'done ok'],
    shop: ['@"Add Birch lamp to cart" click', 'done ok'],
    lookup: ['@"Limits" click', 'done 37 MB'], tabs: ['@"Yearly" click', 'done $115'],
    filter: ['@"Filter" type Ravi', 'done Quito'],
    delivery: ['@"Express, 2 days, $6" on\n@"Note for the driver" type Ring twice\n@"Save choice" click', 'done ok'],
    todo: ['@"Call bank" on\n@"New task" type Buy stamps\n@"Add task" click', 'done ok'],
    trains: ['@"Destination" pick Malmo\n@"Show trains" click', 'done platform 8'],
    'two links': ['@"Support" click', '@"Opening hours" click', 'done 16:45'],
  };
  const site = await serve();
  try {
    for (const t of TASKS) {
      const b = await Browser.launch({ headless: true });
      try {
        await b.goto(site.base + t.path);
        const turns = plans[t.name].length, stats = {};
        const r = await run({ browser: b, model: scripted(...plans[t.name]), goal: t.goal, approve: async () => true, stats });
        assert(t.check(await saved(b), r.answer), t.name); assert.equal(stats.turns, turns, t.name);
      } finally { await b.close(); }
    }
  } finally { site.close(); }
});
test('an invalid line stops the rest of the plan', () => withPage(
  `<label><input type=radio> Express</label><button onclick="window.saved=1">Keep</button>`, async (b) => {
    const m = scripted('@"Express" pick\n@"Keep" click', 'done ok');
    await run({ browser: b, model: m, goal: 'x' });
    assert.equal(await saved(b), undefined);
    assert.match(m.prompts[1], /invalid action/);
  }));
test('an invented number is never returned as a success', () => withPage('<p>Open from 08:30 to 16:45', async (b) => {
  assert(grounded('16:45', 'to 16:45.')); assert(!grounded('6:45', 'to 16:45'));
  const bad = await run({ browser: b, model: scripted('done 17:00', 'done 17:00'), goal: 'x' });
  assert.equal(bad.ok, false);
  assert.equal((await run({ browser: b, model: scripted('done 17:00', 'done 16:45'), goal: 'x' })).answer, '16:45');
}));
test('an action that changed nothing is not repeated', () => withPage(
  `<button onclick="window.saved=(window.saved??0)+1">Ping</button>`, async (b) => {
    await run({ browser: b, model: scripted('@"Ping" click', '@"Ping" click', 'done ok'), goal: 'x' });
    assert.equal(await saved(b), 1);
  }));
test('a killed session is cleaned up by the next launch', async () => {
  const src = new URL('../src/browser.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `const { Browser } = await import('${src}'); const b = await Browser.launch({ headless: true }); console.log(b.dir); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  const dir = String((await once(child.stdout, 'data'))[0]).trim();
  assert(existsSync(dir));
  child.kill('SIGKILL'); await once(child, 'exit');
  assert(existsSync(dir));
  await (await Browser.launch({ headless: true })).close();
  assert.equal(existsSync(dir), false);
});
