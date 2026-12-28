// The disk of the PC gets full while somebody works. The page has to say so in time, and when the browser then deletes
// everything on its own, what is open must not get lost. This waits for the browser itself, which looks 5 minutes after its
// start. On a Mac only.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/low-disk.ts [--page FOLDER] [--out FOLDER]        CAULDRON_CHROME chooses another browser
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { docker, keep } from '../losses/cauldron.ts';
import { inPage } from '../losses/page.ts';
import { PowerDisk } from '../losses/power.ts';
import { cacheFolder } from '../src/paths.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'low-disk') }, page: { type: 'string' } } });
mkdirSync(options.out, { recursive: true });
/** On a disk of this size, Chrome wants 644 MB to be free. */
const SIZE = 6 * 2 ** 30;
const own = mkdtempSync(join(tmpdir(), 'low-disk-'));
const disk = new PowerDisk(own, SIZE);
const page = await inPage({ profile: join(disk.folder, 'profile'), socket: join(own, 'socket'), folder: options.page, on: disk.folder, ...(process.env.CAULDRON_CHROME && { browser: process.env.CAULDRON_CHROME }) });
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const words = () => page.page.evaluate(() => document.body.innerText);
const picture = (name: string) => page.page.screenshot({ path: join(options.out, `${name}.png`) as `${string}.png` });
const digest = async () => (await docker(page, ['exec', 'worker', 'sha256sum', '/data/large'])).slice(0, 64);

async function wait(what: RegExp, seconds: number): Promise<void> {
  const end = performance.now() + seconds * 1000;
  while (!what.test(await words())) {
    if (performance.now() > end) throw new Error(`The page does not say ${what}, but: ${await words()}`);
    await sleep(500);
  }
}

try {
  await page.start();
  assert.equal(await page.page.evaluate(() => navigator.storage.persisted()), false);
  await keep(page, 'worker', ['-v', 'Mine:/data'], 'alpine:3.22', ['sh', '-c', 'while :; do date >> /data/dates; sleep 0.1; done']);
  await docker(page, ['exec', 'worker', 'dd', 'if=/dev/urandom', 'of=/data/large', 'bs=1M', 'count=250', 'conv=fsync']);
  const large = await digest();
  await sleep(20_000);
  assert.doesNotMatch(await words(), /Disk almost full/);

  say(`${Math.round((await disk.settle(850e6)) / 1e6)} MB of the disk are free`);
  await wait(/Less than \d+ MB free on this computer: below \d+ MB, the browser can delete everything/, 100);
  assert.match(await words(), /Disk almost full: your work could be deleted/);
  say('the page has said it in time');
  await picture('warning');

  say(`${Math.round((await disk.settle(450e6)) / 1e6)} MB of the disk are free`);
  await wait(/deleted everything in Cauldron except the volume Mine and 1 container/, 420);
  say('the browser has deleted everything, and the page has saved what was open');
  await picture('saved-again');
  assert.equal(await digest(), large);
  await page.end('left');
  await page.start();
  await docker(page, ['start', 'worker']);
  assert.equal(await digest(), large);
  say('it is there after a new start');
} catch (error) {
  await picture('failed').catch(() => {});
  throw error;
} finally {
  await page.end('killed');
  await page.close();
  disk.close();
  rmSync(own, { recursive: true, force: true });
}
process.exit(0);
