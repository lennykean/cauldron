// Containers in the extension reach every site through Scry, also those that do not let web pages read from them.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import { eventually, prefix } from '@cauldron/test-support';
import { startLocalServers, type LocalServers } from '../../../scry/test/local-sites.ts';
import { click, closeWithEngine, find, logs, openWithEngine, panel, rowWith, type } from './setup.ts';

/** For one test. Each step in it can wait for `PATIENCE`. */
const LIMIT = 10 * 60_000;

let sites: LocalServers;
before(async () => {
  sites = await startLocalServers();
  addNote(sites.bareRepoDir);
  await openWithEngine(sites);
});
after(async () => {
  await closeWithEngine();
  await sites?.close();
});

/** Puts a file into the repository, which is at https://a.test/repo.git. */
function addNote(repository: string): void {
  const git = (input: string, ...args: string[]) =>
    execFileSync('git', ['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { input, encoding: 'utf8' }).trim();
  const file = git('from the repository\n', 'hash-object', '-w', '--stdin');
  const folder = git(`100644 blob ${file}\tnote.txt\n`, 'mktree');
  git('', 'update-ref', 'refs/heads/main', git('', 'commit-tree', folder, '-m', 'A note'));
}

/** Runs a container to its end, and returns what it has printed. The last line has to be `done NAME`. */
async function run(name: string, image: string, command: string): Promise<string> {
  await eventually('the list', () => panel.$eval('.containers', () => true).catch(() => false));
  if (!(await panel.$('details[open]'))) await panel.click('summary');
  await type('Container name', prefix + name);
  await type('Command', command);
  await type('Image', image);
  await click('Run');
  await rowWith(name, /^exited/);
  await click(`Logs of ${prefix}${name}`);
  await find('log', `Logs of ${prefix}${name}`);
  // The log can still be that of the container before.
  await eventually('the last line', async () => (await logs()).at(-1) === `done ${name}`);
  return (await logs()).join('\n');
}

test('a program sees the whole answer of any site', { timeout: LIMIT }, async () => {
  const printed = await run('fetch', 'alpine:3.20.5', `sh -c 'wget -S -qO- http://scry/https/a.test/cookie-roundtrip 2>&1; echo; wget -qO- http://a.example/echo; echo; echo done fetch'`);
  // A web page never sees cookies, and this site does not let pages read from it.
  assert.match(printed, /Set-Cookie: tool_a=val1; Path=\/$/m);
  assert.match(printed, /"host":"a\.example"/);
});

test('git clones over HTTPS', { timeout: LIMIT }, async () => {
  const printed = await run('git', 'alpine/git:v2.47.1', `-c "alias.both=!git clone https://a.test/repo.git /copy && cat /copy/note.txt; echo done git" both`);
  assert.match(printed, /^from the repository$/m);
});
