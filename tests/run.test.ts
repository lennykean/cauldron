// node --test tests/run.test.ts
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import type { Result } from './src/types.ts';

function temporary(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), 'test-output-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** The same command writes synchronously to a file and asynchronously to a pipe. */
async function check(folder: string, options: string[], status: number) {
  const args = [join(import.meta.dirname, 'run.ts'), ...options];
  const limits = { timeout: 15_000, killSignal: 'SIGKILL' as const };
  const file = join(folder, 'expected');
  const output = openSync(file, 'w');
  try {
    const direct = spawnSync(process.execPath, args, { ...limits, stdio: ['ignore', output, 'inherit'] });
    assert.equal(direct.status, status);
  } finally {
    closeSync(output);
  }
  const expected = readFileSync(file);
  assert.ok(expected.length > 65_536);

  const child = spawn(process.execPath, args, { ...limits, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const chunks: Buffer[] = [];
  for await (const chunk of child.stdout) {
    chunks.push(chunk);
    await pause(20);
  }
  const [code] = await closed;
  assert.equal(code, status);
  const actual = Buffer.concat(chunks);
  assert.equal(actual.length, expected.length);
  assert.ok(actual.equals(expected), 'piped output differs from the file');
}

test('a slow reader gets every test name', (t) => check(temporary(t), ['--list', '--all', '/'], 0));

test('a slow reader gets every failed comparison and the failing status', async (t) => {
  const folder = temporary(t);
  const run = (verdict: string) => {
    const path = join(folder, verdict + '.json');
    const results = Array.from({ length: 10_000 }, (_, i) => ({
      id: 'guest/program/' + i, verdict, details: 'the expected line of output is missing',
    }));
    writeFileSync(path, JSON.stringify({ commit: 'example', target: 'node', results }));
    return path;
  };
  await check(folder, ['--compare', run('pass'), run('differs')], 1);
});

function compare(t: TestContext, before: Result[], after: Result[]) {
  const folder = temporary(t);
  const file = (name: string, results: Result[]) => {
    const path = join(folder, name + '.json');
    writeFileSync(path, JSON.stringify({ commit: name, target: 'node', results }));
    return path;
  };
  const args = [join(import.meta.dirname, 'run.ts'), '--compare', file('before', before), file('after', after)];
  const child = spawnSync(process.execPath, args, { timeout: 5000, killSignal: 'SIGKILL', encoding: 'utf8' });
  assert.ifError(child.error);
  return child;
}

const id = 'guest/arm64-static/signals';
const nested: Result = { id, verdict: 'pass', parts: [{ name: 'nested', verdict: 'pass' }] };
const broken: Result = { id, verdict: 'broken', details: 'machine failed before the first test' };

test('a program that breaks before its passing tests can run fails --compare', (t) => {
  const child = compare(t, [nested], [broken]);
  assert.equal(child.status, 1, child.stdout);
  assert.match(child.stdout, /Broke \(1\):\s+guest\/arm64-static\/signals: broken/);
  assert.match(child.stdout, /machine failed before the first test/);
});

test('a broken program with a mix of previous results counts once', (t) => {
  const parts: Result['parts'] = [
    { name: 'nested', verdict: 'pass' },
    { name: 'blocked_in_the_handler', verdict: 'pass' },
    { name: 'other', verdict: 'differs' },
  ];
  const child = compare(t, [{ id, verdict: 'differs', parts }], [broken]);
  assert.equal(child.status, 1, child.stdout);
  assert.match(child.stdout, /Broke \(1\)/);
});

test('a different selection of parts or a skipped program is not a regression', (t) => {
  const other: Result = { id, verdict: 'crash', parts: [{ name: 'other', verdict: 'crash' }] };
  assert.equal(compare(t, [nested], [other]).status, 0);
  assert.equal(compare(t, [nested], [{ id, verdict: 'skipped' }]).status, 0);
  assert.equal(compare(t, [other], [broken]).status, 0);
});

const hello = 'guest/amd64-static/hello';
const output: Result = { id: hello, verdict: 'pass', parts: [{ name: 'output', verdict: 'pass' }] };
const skipped: Result = { id: hello, verdict: 'skipped', details: 'QEMU does not do this like Linux.' };
const failed: Result = { ...broken, id: hello };

for (const order of ['first', 'last']) {
  const withSkip = (result: Result) => order === 'first' ? [skipped, result] : [result, skipped];

  test(`a sibling skipped ${order} cannot hide a passing part before a program breaks`, (t) => {
    const child = compare(t, withSkip(output), [failed]);
    assert.equal(child.status, 1, child.stdout);
    assert.match(child.stdout, /Broke \(1\)/);
  });

  test(`a sibling skipped ${order} cannot hide a program failure`, (t) => {
    const child = compare(t, [output], withSkip(failed));
    assert.equal(child.status, 1, child.stdout);
    assert.match(child.stdout, /After: .*1 broken/);
    assert.match(child.stdout, /machine failed before the first test/);
  });
}

test('a program with only skipped parts on either side does not count as broken', (t) => {
  assert.equal(compare(t, [skipped], [failed]).status, 0);
  assert.equal(compare(t, [output], [skipped]).status, 0);
});

test('a handle left open by a test cannot keep the runner alive', () => {
  const keepOpen = 'data:text/javascript,setInterval(() => {}, 60000)';
  const args = ['--import', keepOpen, join(import.meta.dirname, 'run.ts'), '--help'];
  const child = spawnSync(process.execPath, args, { timeout: 5000, killSignal: 'SIGKILL', encoding: 'utf8' });
  assert.match(child.stdout, /^Usage:/);
  assert.ifError(child.error);
  assert.equal(child.status, 0);
});
