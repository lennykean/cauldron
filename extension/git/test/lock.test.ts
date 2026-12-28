// What happens to a lock that is left behind, with the `git` of this PC.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import { promisify } from 'node:util';
import { withoutOldLocks } from '../src/lock.ts';

const STARTED = Date.now();
let folder: string;
let asked: number;

const git = (...args: string[]) =>
  promisify(execFile)('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { cwd: folder, env: { HOME: folder, PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1' } });

const commit = (answer: boolean) =>
  withoutOldLocks(() => git('commit', '-q', '--allow-empty', '-m', 'one'), {
    changedAt: (path) => stat(path).then(({ mtimeMs }) => mtimeMs, () => undefined),
    startedAt: async () => STARTED,
    ask: async () => (asked++, answer),
    remove: (path) => rm(path),
  });

async function leave(name: string, secondsBefore: number): Promise<string> {
  const path = join(folder, '.git', name);
  await writeFile(path, '');
  const time = new Date(STARTED - secondsBefore * 1000);
  await utimes(path, time, time);
  return path;
}
const isThere = (path: string) => stat(path).then(() => true, () => false);

beforeEach(async () => {
  asked = 0;
  folder = await mkdtemp(join(tmpdir(), 'cauldron-git-lock-'));
  await git('init', '-q', '-b', 'main');
});
afterEach(() => rm(folder, { recursive: true, force: true }));

it('removes all locks from before the start with one answer, and goes on', async () => {
  const locks = [await leave('index.lock', 60), await leave('refs/heads/main.lock', 60)];
  await commit(true);
  assert.equal(asked, 1);
  assert.deepEqual(await Promise.all(locks.map(isThere)), [false, false]);
  assert.equal((await git('rev-list', '--count', 'HEAD')).stdout.trim(), '1');
});

it('leaves the lock if somebody says no', async () => {
  const lock = await leave('index.lock', 60);
  await assert.rejects(commit(false), /File exists/);
  assert.ok(await isThere(lock));
});

it('never asks about a lock that a program can hold now', async () => {
  const lock = await leave('index.lock', -5);
  await assert.rejects(commit(true), /File exists/);
  assert.equal(asked, 0);
  assert.ok(await isThere(lock));
});

it('does not touch other errors', async () => {
  await assert.rejects(withoutOldLocks(() => git('checkout', 'nowhere'), {} as never), /nowhere/);
});
