// The size of Cauldron's disk: programs, pulls and `df` all see it, and what somebody deletes makes room at once.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/disk-size.ts [--out FOLDER]       CAULDRON_CHROME chooses another browser
//   node tests/story/disk-size.ts --page FOLDER        another build of the page
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { type Engine, engineOf, run, start } from './containers.ts';
import { MAIN_KEY } from './views.ts';

const { values: options } = parseArgs({
  options: { out: { type: 'string', default: join(cacheFolder, 'story', 'disk-size') }, page: { type: 'string' } },
});
mkdirSync(options.out, { recursive: true });
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const MB = 1e6;
const GB = 1e9;
const inMb = (bytes: number) => `${Math.round(bytes / MB)} MB`;

const editor = await openPage({ address: '', folder: options.page });
const { page } = editor;
await page.setViewport({ width: 1385, height: 900 });
const engineIn = () => until('the engine', () => engineOf(page).catch(() => undefined), 60_000) as Promise<Engine>;
const spaceOf = (engine: Engine) => until('the space', async () => (await engine.cauldron.machine()).space ?? undefined, 30_000);
/** Writes so many MB, and says how it ended. */
const write = (engine: Engine, container: string, file: string, size: number) =>
  run(engine, container, `dd if=/dev/zero of=${file} bs=1M count=${size} 2>&1; echo "ended with $?"`);

let code = 0;
try {
  let engine = await engineIn();
  const first = await spaceOf(engine);
  say(`${inMb(first.used)} of ${inMb(first.size!)}, the browser would take ${inMb(first.most ?? 0)}`);
  assert.equal(first.configured, false);
  assert.equal(first.size, first.most);
  assert.equal(first.size, first.used + first.free);
  assert.equal(first.raisedFrom, null);

  await start(engine, 'one', { Image: 'alpine:3.20', Cmd: ['sleep', '100000'], HostConfig: { Binds: ['data:/data'] } });
  await start(engine, 'two', { Image: 'alpine:3.20', Cmd: ['sleep', '100000'] });
  const df = async (container: string) => (await run(engine, container, "df -m / | tail -1 | awk '{print $2, $3, $4}'")).trim().split(' ').map(Number) as [number, number, number];
  const host = await spaceOf(engine);
  const [total] = await df('one');
  assert.ok(Math.abs(total - host.size! / (1 << 20)) < 20, `df says ${total}`);

  await assert.rejects(engine.cauldron.resizeDisk(0.2 * GB), /at least 1 GB/);
  // More than the least size, so that the disk can be too small for it.
  await run(engine, 'one', 'head -c 1200000000 /dev/urandom > /data/large && sync');
  // The live numbers can be 10 seconds old, and this one is from now.
  const used = (await engine.cauldron.kept()).used!;
  const size = used + 250 * MB;
  const smaller = await engine.cauldron.resizeDisk(size);
  say(`now it has ${inMb(smaller.size!)}, and ${inMb(smaller.free!)} are free`);
  assert.equal(smaller.size, size);
  assert.equal(smaller.configured, true);
  assert.ok(Math.abs((await df('two'))[2] * 1.048576 - smaller.free! / MB) < 40);

  // The write itself fails, and the program hears it. The volume and both containers share the room.
  const tooMuch = await write(engine, 'two', '/large', 400);
  say(`a program writes 400 MB: ${tooMuch.trim().replace(/\s+/g, ' ')}`);
  assert.match(tooMuch, /No space left on device/);
  assert.match(await write(engine, 'one', '/data/more', 100), /No space left on device/);
  // Whatever else runs goes on, and reads.
  assert.match(await run(engine, 'one', 'ls -l /data; cat /etc/alpine-release'), /1200000000.*large[^]*3\.20/);

  const pull = async (image: string) => {
    try {
      for await (const { error } of await engine.docker.images.pull(image)) if (error) return error;
    } catch (error) {
      return (error as Error).message;
    }
    return null;
  };
  const refused = await pull('python:3.12-alpine');
  say(`a pull says: ${refused}`);
  assert.match(String(refused), /no space left on device/);
  await until('the page to say that the disk is full', () => page.$$eval('.statusbar-item, .notification-list-item', (all: Element[]) => all.some((item) => /Cauldron’s disk of .* is full|left on Cauldron’s disk/.test((item as HTMLElement).innerText))), 60_000);
  await page.screenshot({ path: join(options.out, '1-full.png') });

  // Somebody makes it a little larger, right from the message.
  await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.notification-list-item .monaco-button')].find((button) => button.innerText.startsWith('Resize'))!.click());
  await page.waitForSelector('.quick-input-widget input', { visible: true, timeout: 10_000 });
  await sleep(300);
  await page.keyboard.down(MAIN_KEY);
  await page.keyboard.press('a');
  await page.keyboard.up(MAIN_KEY);
  await page.keyboard.type('0.7');
  await until('the page to refuse 0.7 GB', () => page.$$eval('.quick-input-widget', (all: Element[]) => all.some((it) => (it as HTMLElement).innerText.includes('At least 1 GB'))), 5000);
  await page.screenshot({ path: join(options.out, '2-change.png') });
  for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace');
  const chosen = Math.ceil(size / 1e7) / 100;
  await page.keyboard.type(String(chosen));
  await page.keyboard.press('Enter');
  await until('the new size', async () => Math.abs((await spaceOf(engine)).size! - chosen * GB) < 1, 30_000);
  say(`somebody has typed ${chosen} GB, and it has that size`);

  // What is deleted makes room at once, for all of them.
  await run(engine, 'two', 'rm /large');
  assert.match(await write(engine, 'one', '/data/more', 100), /ended with 0/);
  await run(engine, 'one', 'rm /data/more');
  say('after rm, a program in another container writes 100 MB at once');

  // Smaller than what is in use: nothing happens. Larger: everything goes on.
  await assert.rejects(engine.cauldron.resizeDisk(used - 50 * MB), /cannot be smaller/);
  assert.equal((await spaceOf(engine)).size, chosen * GB);
  const larger = await engine.cauldron.resizeDisk(5 * GB);
  assert.equal(larger.size, 5 * GB);
  assert.match(await write(engine, 'two', '/large', 400), /ended with 0/);
  assert.equal(await pull('python:3.12-alpine'), null);
  const sum = (await run(engine, 'one', 'sync; sha256sum /data/large')).trim();

  /** All from one moment, unlike the live numbers. */
  const list = async (when: string) => {
    const { things, layers, used, total } = await engine.cauldron.kept();
    const sum = [...things, ...layers].reduce((sum, { size }) => sum + (size ?? 0), 0);
    const large = things.filter(({ size }) => (size ?? 0) > 5 * MB).map(({ kind, names, size }) => `${[kind, names[0]].filter(Boolean).join(' ')} ${inMb(size!)}`);
    say(`${when}: ${inMb(used!)} in use, ${inMb(total!)} in files, all things together have ${inMb(sum)}, layers ${inMb(layers.reduce((sum, { size }) => sum + size, 0))}, ${large.join(', ')}`);
    return { used: used!, sum };
  };
  const before = await list('before a reload');
  await page.reload();
  engine = await engineIn();
  const after = await until('the size of before', async () => {
    const space = await spaceOf(engine);
    return space.size === 5 * GB ? space : undefined;
  }, 30_000);
  say(`after a reload: ${inMb(after.used)} of ${inMb(after.size!)}`);
  const { used: later } = await list('after a reload');
  assert.ok(Math.abs(later - before.used) < 60 * MB, `${inMb(before.used)} before, ${inMb(later)} after`);
  assert.ok(Math.abs(before.sum - before.used) < 60 * MB, 'the parts do not fit to the sum');
  await engine.docker.containers.start('one').catch(() => {});
  assert.equal((await run(engine, 'one', 'sha256sum /data/large')).trim(), sum);
  say('the files are right');

  const reset = await engine.cauldron.resetDiskSize();
  assert.equal(reset.configured, false);
  assert.equal(reset.size, reset.most);
  assert.equal((await run(engine, 'one', 'sha256sum /data/large')).trim(), sum);

  // A disk with over 60 GB in use also follows the host. The file is sparse.
  await page.evaluate(async () => {
    const top = await navigator.storage.getDirectory();
    const file = await (await top.getFileHandle('large', { create: true })).createWritable();
    await file.truncate(70e9);
    await file.close();
  });
  await page.reload();
  engine = await engineIn();
  const automatic = await spaceOf(engine);
  say(`with 70 GB more, it has ${inMb(automatic.used)} of ${inMb(automatic.size!)}`);
  assert.ok(automatic.used >= 70 * GB);
  assert.equal(automatic.configured, false);
  assert.equal(automatic.raisedFrom, null);
  assert.equal(automatic.size, automatic.most);
  await engine.docker.containers.start('two').catch(() => {});
  assert.match(await write(engine, 'two', '/more', 100), /ended with 0/);
  assert.equal((await engine.cauldron.resizeDisk(100 * GB)).raisedFrom, null);
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  for (const line of editor.log.slice(-10)) say(line.slice(0, 300));
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);
