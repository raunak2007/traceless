#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { Browser } from './browser.mjs';
import { Model } from './model.mjs';
import { run } from './agent.mjs';

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: {
  url: { type: 'string' }, server: { type: 'string' }, model: { type: 'string' }, api: { type: 'string' },
  'allow-remote': { type: 'boolean' }, headless: { type: 'boolean' }, help: { type: 'boolean' },
} });
const goal = positionals.join(' ');
if (o.help || !goal || !o.url) {
  console.log('traceless --url https://example.com "your goal" [--model qwen3.5:4b] [--server URL] [--api ollama|openai] [--allow-remote] [--headless]');
  process.exit(o.help ? 0 : 1);
}
const model = new Model({ url: o.server, model: o.model, api: o.api, allowRemote: o['allow-remote'] });
const browser = await Browser.launch({ headless: o.headless });
const stop = new AbortController();
process.on('SIGINT', () => stop.abort(new Error('Stopped')));
process.on('SIGTERM', () => stop.abort(new Error('Stopped')));
const rl = createInterface({ input: process.stdin, output: process.stderr });
rl.on('SIGINT', () => stop.abort(new Error('Stopped')));
const approve = async (what) => /^y(es)?$/i.test((await rl.question(`Allow: ${what}? [y/N] `, { signal: stop.signal })).trim());
try {
  await browser.goto(o.url);
  const r = await run({ browser, model, goal, approve, signal: stop.signal, log: (a) => console.error(`· ${a}`) });
  console.log(r.answer);
  process.exitCode = r.ok ? 0 : 1;
} catch (e) { console.error(e.message); process.exitCode = 1; }
finally { rl.close(); await browser.close(); await model.unload().catch(() => {}); }
