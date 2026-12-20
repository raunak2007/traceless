import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditCommand } from '../src/audit.mjs';

const agent = (code, dir) => [process.execPath, '--input-type=module', '-e', code, '{url}', '{goal}', dir];
const USE = `const [url, goal, dir] = process.argv.slice(1); const o = new URL(url).origin; const fs = await import('node:fs');
const page = await (await fetch(url)).text(); const typed = /cnrytyped\\w+/.exec(goal)[0];`;
const FULL = `${USE} await fetch(o + '/ran', { method: 'POST' }); await fetch(o + '/saved', { method: 'POST', body: typed });`;
async function audit(code) {
  const dir = await mkdtemp(join(tmpdir(), 'audit-test-'));
  try { return await auditCommand(agent(code, dir), { roots: [dir], wait: 0, stdio: 'ignore' }); } finally { await rm(dir, { recursive: true }); }
}

test('an agent that keeps nothing is clean', async () => assert.equal((await audit(FULL)).verdict, 'CLEAN'));
test('a saved page and a logged goal are both reported', async () => {
  const r = await audit(`${FULL} fs.mkdirSync(dir + '/a'); fs.writeFileSync(dir + '/a/page.html', page); fs.writeFileSync(dir + '/log', Buffer.from(goal, 'utf16le'));`);
  assert.equal(r.verdict, 'LEAK'); assert.deepEqual([...r.leaked].sort(), ['page', 'typed']);
});
test('a leak in a file name is reported', async () => {
  const r = await audit(`${FULL} fs.writeFileSync(dir + '/' + typed + '.txt', '');`);
  assert.deepEqual([...r.leaked], ['typed']);
});
test('an agent that never did the task is not called clean', async () => {
  assert.equal((await audit('')).verdict, 'INCOMPLETE');
  const r = await audit(USE); assert.equal(r.verdict, 'INCOMPLETE'); assert.equal(r.tested.page, true); assert.equal(r.tested.typed, false);
});
