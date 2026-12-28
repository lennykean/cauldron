// Whether Git would miss a name, with the `git` of this PC.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { promisify } from 'node:util';
import { lacksPerson } from '../src/person.ts';

let home: string;
const ADA = ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com'];

/** Finds no settings of the person who runs the tests. */
async function git(...args: string[]): Promise<string> {
  const env = { HOME: home, XDG_CONFIG_HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' };
  return (await promisify(execFile)('git', args, { cwd: join(home, 'shop'), env })).stdout.trim();
}
const lacks = (...args: string[]) => lacksPerson(args, git);

before(async () => {
  home = await mkdtemp(join(tmpdir(), 'cauldron-git-person-'));
  await promisify(execFile)('git', ['init', '-q', '-b', 'main', join(home, 'shop')]);
  await git(...ADA, 'commit', '-q', '--allow-empty', '-m', 'one');
});
after(() => rm(home, { recursive: true, force: true }));

it('only counts for what makes a commit', async () => {
  assert.equal(await lacks('-c', 'user.useConfigOnly=true', 'commit', '--quiet', '-m', 'two'), true);
  for (const command of ['merge', 'rebase', 'cherry-pick', 'revert']) assert.equal(await lacks(command, 'other'), true, command);
  assert.equal(await lacks('tag', '-a', 'v1', '-m', 'First'), true);
  for (const line of ['status -z', 'tag v1', 'tag -d v1', 'merge --abort', 'rebase --abort', '--literal-pathspecs add .']) assert.equal(await lacks(...line.split(' ')), false, line);
});

it('counts for a pull if there are own commits', async () => {
  assert.equal(await lacks('pull', 'origin', 'main'), true, 'nobody knows what comes');
  await git('checkout', '-q', '-b', 'copy', '--track', 'main');
  assert.equal(await lacks('pull'), false);
  await git(...ADA, 'commit', '-q', '--allow-empty', '-m', 'mine');
  assert.equal(await lacks('pull'), true);
});

it('does not count if Git knows the name', async () => {
  await git('config', '--global', 'user.name', 'Ada');
  assert.equal(await lacks('commit', '-m', 'two'), true, 'the address is missing');
  await git('config', '--global', 'user.email', 'ada@example.com');
  assert.equal(await lacks('commit', '-m', 'two'), false);
});
