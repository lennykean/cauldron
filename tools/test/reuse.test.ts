import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';

// Inside the repository, because the tool asks Git which files there are.
const root = join(import.meta.dirname, '../..');
mkdirSync(join(root, '.work'), { recursive: true });
const cache = mkdtempSync(join(tmpdir(), 'reuse-'));
const work = mkdtempSync(join(root, 'tools/test/reuse-'));
after(() => [cache, work].forEach((path) => rmSync(path, { recursive: true, force: true })));
const at = (name: string) => join(work, name);
const inRepository = (name: string) => relative(root, at(name));

/** A build that counts how often it runs, and takes `seconds`. */
writeFileSync(at('build.mjs'), `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const [source, result, seconds, status] = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(cache, 'runs'))}, 'x');
await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
mkdirSync(result, { recursive: true });
writeFileSync(result + '/built', 'built from ' + readFileSync(source, 'utf8'));
process.exit(Number(status));
`);

function reuse(result: string, { seconds = 0, status = 0, env = {} } = {}) {
  const command = [process.execPath, at('build.mjs'), at('source'), at(result), String(seconds), String(status)];
  // The places of results are a part of the key, so that every test uses the same one.
  const child = spawn(process.execPath, ['tools/reuse.ts', 'test', '--from', inRepository('source'), '--to', inRepository(result), '--', ...command], {
    cwd: root, stdio: 'ignore', env: { ...process.env, CAULDRON_MAIN: cache, ...env },
  });
  return once(child, 'exit').then(([code]) => code as number);
}
const runs = () => (existsSync(join(cache, 'runs')) ? readFileSync(join(cache, 'runs'), 'utf8').length : 0);
const built = (result: string) => readFileSync(join(at(result), 'built'), 'utf8');

test('builds once, and again after a change', async () => {
  writeFileSync(at('source'), 'one');
  assert.equal(await reuse('result'), 0);
  rmSync(at('result'), { recursive: true });
  assert.equal(await reuse('result'), 0);
  assert.deepEqual([built('result'), runs()], ['built from one', 1]);
  writeFileSync(at('source'), 'two');
  await reuse('result');
  assert.deepEqual([built('result'), runs()], ['built from two', 2]);
  writeFileSync(at('source'), 'one');
  await reuse('result');
  assert.deepEqual([built('result'), runs()], ['built from one', 2]);
});

test('two at the same time build once', async () => {
  writeFileSync(at('source'), 'three');
  const before = runs();
  assert.deepEqual(await Promise.all([reuse('result', { seconds: 1 }), reuse('result', { seconds: 1 })]), [0, 0]);
  assert.equal(runs() - before, 1);
});

test('a build that fails is not kept, and nobody waits for it', async () => {
  writeFileSync(at('source'), 'four');
  const before = runs();
  assert.equal(await reuse('result', { status: 3 }), 3);
  assert.equal(await reuse('result'), 0);
  assert.equal(runs() - before, 2);
  assert.equal(readdirSync(join(cache, '.cache/built/test')).filter((name) => name.includes('.')).length, 0);
});

test('a result from sources that changed during the build is not kept', async () => {
  writeFileSync(at('source'), 'five');
  const building = reuse('result', { seconds: 1 });
  while (!existsSync(join(cache, '.cache/built/test')) || !readdirSync(join(cache, '.cache/built/test')).some((name) => name.endsWith('.lock'))) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  writeFileSync(at('source'), 'six');
  await building;
  const before = runs();
  writeFileSync(at('source'), 'five');
  await reuse('result');
  assert.equal(runs() - before, 1);
});

test('REUSE=no builds in any case', async () => {
  writeFileSync(at('source'), 'one');
  const before = runs();
  await reuse('result', { env: { REUSE: 'no' } });
  assert.equal(runs() - before, 1);
});

test('a copy without Git builds in any case', async () => {
  const before = runs();
  await reuse('result', { env: { GIT_DIR: join(cache, 'nothing') } });
  assert.equal(runs() - before, 1);
  assert.throws(() => execFileSync('git', ['status'], { env: { ...process.env, GIT_DIR: join(cache, 'nothing') }, stdio: 'ignore' }));
});
