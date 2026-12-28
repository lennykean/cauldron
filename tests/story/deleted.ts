// The browser deletes everything while the page is open and a container works, or somebody does it in the settings. What is
// open must not get lost, nobody may hear that something is safe while it is not, and people have to hear what is gone.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/deleted.ts [--page FOLDER] [--out FOLDER]
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { until } from '../../editor/tests/harness.mjs';
import { docker, keep } from '../losses/cauldron.ts';
import { inPage } from '../losses/page.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf } from './containers.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'deleted') }, page: { type: 'string' } } });
mkdirSync(options.out, { recursive: true });
const own = mkdtempSync(join(tmpdir(), 'deleted-'));
const page = await inPage({ profile: join(own, 'profile'), socket: join(own, 'socket'), folder: options.page, ...(process.env.CAULDRON_CHROME && { browser: process.env.CAULDRON_CHROME }) });
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const words = () => page.page.evaluate(() => document.body.innerText);
const picture = (name: string) => page.page.screenshot({ path: join(options.out, `${name}.png`) as `${string}.png` });

async function wait(what: RegExp, seconds: number): Promise<void> {
  const end = performance.now() + seconds * 1000;
  while (!what.test(await words())) {
    if (performance.now() > end) throw new Error(`The page does not say ${what}, but: ${await words()}`);
    await sleep(200);
  }
}

const ON_ITS_OWN = 'file_systems,indexeddb,cache_storage,service_workers';

/** Chrome leaves localStorage alone when it deletes a site to make room. If somebody deletes the data in the settings, all of it is gone. */
async function deleteFiles(what: typeof ON_ITS_OWN | 'all', tab = page.page): Promise<void> {
  const session = await tab.createCDPSession();
  await session.send('Storage.clearDataForOrigin', { origin, storageTypes: what });
  await session.detach();
}

const exec = (container: string, ...command: string[]) => docker(page, ['exec', container, ...command]);
const digest = async (container: string, file: string) => (await exec(container, 'sha256sum', file)).slice(0, 64);
const inVolume = (volume: string, command: string) => docker(page, ['run', '--rm', '-v', `${volume}:/data`, 'alpine:3.22', 'sh', '-c', command]);
const writeSafely = (container: string, file: string) => exec(container, 'dd', 'if=/dev/zero', `of=${file}`, 'bs=1k', 'count=1', 'conv=fsync');

/** As the person has them. */
const logins = async () => (await engineOf(page.page as unknown as Parameters<typeof engineOf>[0], true)).cauldron.logins;

async function makeWork(): Promise<string> {
  await inVolume('Unused', 'echo unused > /data/file; sync');
  await (await logins()).add({ kind: 'git', site: 'git.acme.test', name: 'ada', secret: 'not-a-password' });
  await keep(page, 'worker', ['-v', 'Mine:/data', '-v', '/root/.aws:/root/.aws'], 'alpine:3.22', ['sh', '-c', 'trap exit TERM; echo in the container > /root/note; echo mine > /root/.aws/config; while :; do sleep 0.1; done']);
  await exec('worker', 'dd', 'if=/dev/urandom', 'of=/data/large', 'bs=1M', 'count=30', 'conv=fsync');
  return digest('worker', '/data/large');
}

/** After a new start, everything that was open has to be there. */
async function check(large: string, files: string[]): Promise<void> {
  await page.end('left');
  await page.start();
  await docker(page, ['start', 'worker']);
  assert.equal(await digest('worker', '/data/large'), large);
  for (const file of files) await exec('worker', 'test', '-e', file);
  assert.equal((await exec('worker', 'cat', '/root/note')).trim(), 'in the container');
  assert.equal((await exec('worker', 'cat', '/root/.aws/config')).trim(), 'mine');
  // Without the browser's key, they would be lost.
  const { logins: known, lock } = await (await logins()).list();
  assert.deepEqual([lock, ...known.map(({ name }) => name)], ['none', 'ada']);
}

let origin = '';
try {
  await page.start();
  origin = new URL(page.page.url()).origin;
  assert.doesNotMatch(await words(), /deleted|is gone/);

  say('--- the browser deletes everything on its own');
  let large = await makeWork();
  await deleteFiles(ON_ITS_OWN);
  say('deleted');
  await wait(/deleted everything in Cauldron except the volume Mine and 1 container/, 60);
  say('the page says what is saved again');
  await picture('saved-again');
  await writeSafely('worker', '/data/after');
  assert.equal(await digest('worker', '/data/large'), large);
  // The image is there again, and so are Cauldron's own. New volumes work as well.
  await inVolume('New', 'echo new > /data/file; sync');
  await check(large, ['/data/after']);
  assert.equal((await inVolume('New', 'cat /data/file')).trim(), 'new');
  assert.equal((await inVolume('Unused', 'ls /data')).trim(), '');
  say('all of it is there after a new start');
  await docker(page, ['rm', '-f', '-v', 'worker']);
  await docker(page, ['volume', 'rm', 'Mine', 'New', 'Unused']);

  say('--- somebody deletes everything in the settings');
  large = await makeWork();
  await keep(page, 'short', [], 'alpine:3.22', ['sh', '-c', 'trap exit TERM; while :; do sleep 0.1; done']);
  await deleteFiles('all');
  // Nobody has noticed it yet. Closing a deleted file would stop the disk for ever.
  await docker(page, ['stop', '-t', '1', 'short']);
  await wait(/Save Again/, 60);
  await picture('question');
  assert.match(await words(), /Deleted by the browser: do not close this page/);
  assert.doesNotMatch(await words(), /Disk full/);
  await assert.rejects(writeSafely('worker', '/data/unsafe'), /I\/O error/);
  await docker(page, ['stop', '-t', '1', 'worker']);
  assert.ok((await docker(page, ['cp', 'worker:/data/large', '-'])).length > 0, 'The volume cannot be read after its container has stopped');
  say('fsync fails, and everything that was open can be read, also after its container has stopped');
  await page.page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.notifications-toasts .monaco-button')].find((button) => button.innerText === 'Save Again')!.click());
  await wait(/deleted everything in Cauldron except the volume Mine and 2 containers/, 30);
  await check(large, []);
  say('after a click, it is saved again');

  say('--- somebody deletes everything in the settings, and loads the page again');
  await deleteFiles('all');
  // The page looks every second. Without that, nobody could open these files again until the browser ends.
  await sleep(3000);
  await page.end('reloaded');
  await page.start();
  assert.equal((await docker(page, ['ps', '-aq'])).trim(), '');
  await makeWork();
  await check(await digest('worker', '/data/large'), []);
  // They know that they have deleted it.
  assert.doesNotMatch(await words(), /has deleted|Deleted by/);
  say('Cauldron is empty, and works');

  say('--- the browser deletes everything while the page is closed');
  await docker(page, ['rm', '-f', 'worker']);
  // Whoever only goes to another address can come back to the same page, with all of its files still open.
  const other = await page.page.browser().newPage();
  const workers = page.page.browser().targets().filter((target) => /worker/.test(target.type()));
  await page.end('closed');
  await until('the workers to end', () => !other.browser().targets().some((target) => workers.includes(target)), 30_000);
  await sleep(1000);
  await deleteFiles(ON_ITS_OWN, other);
  await page.start();
  await wait(/deleted everything in Cauldron: containers/, 30);
  await picture('next-start');
  assert.equal((await docker(page, ['ps', '-aq'])).trim(), '');
  await inVolume('Mine', 'echo again > /data/file; sync');
  await page.end('left');
  await page.start();
  assert.equal((await inVolume('Mine', 'cat /data/file')).trim(), 'again');
  assert.doesNotMatch(await words(), /has deleted/);
  say('the next start says why it is empty, and the one after that does not');
} catch (error) {
  await picture('last').catch(() => {});
  console.log(page.log.filter((line) => /^(error|uncaught)|storage|store|delet/i.test(line) && !/INFO/.test(line)).slice(-15).join('\n').slice(0, 3000));
  throw error;
} finally {
  await page.end('killed');
  await page.close();
  rmSync(own, { recursive: true, force: true });
}
process.exit(0);
