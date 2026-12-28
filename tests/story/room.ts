// Whether the browser gets its room back when somebody deletes files, and whether all others are still right.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/room.ts [--page FOLDER] [--out FOLDER]
//
// It uses Chromium, our machine and our kernel. The project is the small shop next to this file.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder, testsFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';
import { serveRepository } from './repository.ts';
import { inFront } from './story.ts';
import { viewOf } from './views.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'room') }, page: { type: 'string' } } });
mkdirSync(options.out, { recursive: true });
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const MB = 1 << 20;
/** The project of somebody: 30,000 small files and some large ones, 300 MB. */
const MODULES = `mkdir -p node_modules && cd node_modules && for d in $(seq 300); do mkdir p$d; for f in $(seq 100); do head -c 7000 /dev/urandom > p$d/$f.js; done; done; for f in $(seq 9); do head -c 10000000 /dev/urandom > large-$f; done`;
const repository = await serveRepository(join(testsFolder, 'story/shop'), 'shop');
const editor = await openPage({ address: '', ...(options.page && { folder: options.page }), server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
await page.setViewport({ width: 1385, height: 1400 });
let code = 0;
try {
  const list = await viewOf(page, 'containers');
  await list.waitForSelector('input[role=combobox]', { timeout: 30_000 });
  await page.keyboard.type(repository.address);
  await sleep(500);
  await page.keyboard.press('Enter');
  let project = await viewOf(page, 'project');
  const row = (name: string) => project.$$eval('[data-row]', (all, name) => all.map((row) => (row as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')).find((text) => text.startsWith(name)) ?? '', name);
  await until('everything to run', async () => /running|healthy/.test(await row('web')), 240_000);
  let engine = await engineOf(page);
  const volume = (command: string) => run(engine, 'shop-dev', `cd /workspaces/shop && ${command}`);
  const own = (command: string) => run(engine, 'shop-dev', `mkdir -p /root/work && cd /root/work && ${command}`);
  const size = async (what: string) => {
    const { usage, stores } = (await page.evaluate(sizes)) as Awaited<ReturnType<typeof sizes>>;
    say(`${what}: the browser counts ${Math.round(usage / MB)} MB, and ${stores.map(([name, size]) => `${name.slice(0, 24)} has ${Math.round(size / MB)}`).join(', ')}`);
    return usage / MB;
  };
  // Until it is less than this, or half a minute later.
  const smaller = async (what: string, most: number) => {
    const begin = performance.now();
    let usage = Infinity;
    while (performance.now() - begin < 30_000 && usage > most) {
      await sleep(1000);
      usage = (await page.evaluate(sizes)).usage / MB;
    }
    const took = Math.round((performance.now() - begin) / 1000);
    await size(what);
    say(usage > most ? `STILL too much after ${took} s` : `that took ${took} s`);
    return usage <= most;
  };

  const problems: string[] = [];
  const empty = await size('at the beginning');
  for (const [name, shell] of [['a volume', volume], ['a container', own]] as const) {
    await shell('head -c 5000000 /dev/urandom > before.bin');
    const before = await shell('sha256sum before.bin');
    say(`${name}: ${(await shell(`${MODULES}; du -sm . | cut -f1`)).trim()} MB written`);
    const full = await size('with node_modules');
    // What comes after it is behind it in the store.
    if (name === 'a volume') await shell('head -c 5000000 /dev/urandom > after.bin && git status > /dev/null');
    const after = await shell('ls; sha256sum before.bin');
    await shell('rm -rf node_modules');
    if (!(await smaller('without node_modules', full - 150))) problems.push(`${name} keeps the room`);
    if ((await shell('sha256sum before.bin')) !== before) problems.push(`${name}: a file is not right`);
    if (!after.includes(before)) problems.push(`${name}: a file was not right before`);
    // The room can be used again, and everything is right after a new start.
    await shell('head -c 60000000 /dev/zero | tr "\\0" x > again.bin && sync');
  }
  const sums = 'sha256sum before.bin again.bin';
  const [inVolume, inContainer] = [await volume(sums), await own(sums)];
  await page.reload();
  // The tab with the project comes back on its own.
  project = await viewOf(page, 'project');
  await until('everything to run again', async () => /running|healthy/.test(await row('shop-dev')), 120_000);
  engine = await engineOf(page);
  if ((await volume(sums)) !== inVolume || (await own(sums)) !== inContainer) problems.push('files are not right after a new start');
  await size('after a new start');
  say(`at the beginning it was ${Math.round(empty)} MB`);

  // What may go, and what somebody still needs although it does not run.
  const { docker } = engine;
  const pull = async (image: string) => {
    for await (const { error } of await docker.images.pull(image)) if (error) throw new Error(error);
  };
  const images = async () => (await docker.images.list({ all: true })).map(({ Id, RepoTags }) => RepoTags?.[0] ?? Id).sort();
  const inventory = async () => ({
    containers: (await docker.containers.list({ all: true })).map(({ Names, ImageID }) => `${Names?.[0]} ${ImageID}`).sort(),
    volumes: (await docker.volumes.list()).map(({ Name }) => Name).sort(),
  });
  for (const image of ['busybox:1.36', 'alpine:3.20']) await pull(image);
  await docker.containers.create({ name: 'resting', Image: 'alpine:3.20', Cmd: ['echo', 'still here'] });

  // The browser gives the page only a little more than it has.
  const free = async () => (await volume("df -m . | tail -1 | awk '{print $4}'")).trim();
  say(`df says that ${await free()} MB are free`);
  const session = await page.createCDPSession();
  const { usage } = (await page.evaluate(sizes)) as Awaited<ReturnType<typeof sizes>>;
  await session.send('Storage.overrideQuotaForOrigin', { origin: new URL(page.url()).origin, quotaSize: Math.round(usage + 1.4e9) });
  // The project has a window of its own, in a frame, and only that one says it.
  const { view: window } = await inFront(page);
  const texts = () => window.$$eval('.statusbar-item, .notification-list-item', (all: Element[]) => all.map((item: Element) => (item as HTMLElement).innerText.replace(/\s+/g, ' ').trim()).filter((text: string) => /left|only .* of space/.test(text)));
  const shown = await until('the page to say that there is little space', async () => ((await texts()).length > 1 ? await texts() : undefined), 90_000).catch(() => []);
  say(`the page says: ${JSON.stringify(shown)}`);
  say(`df says that ${await free()} MB are free`);
  await page.screenshot({ path: join(options.out, '1-little.png') });
  if (shown.length < 2) problems.push('nobody says that there is little space');
  else {
    await window.evaluate(() => [...document.querySelectorAll<HTMLElement>('.notification-list-item .monaco-button')].find((button) => button.innerText.startsWith('Free Space'))!.click());
    const space = await viewOf(page, 'space', 'Reclaimable');
    const tickedRows = () => space.$$eval('[role=row][aria-selected=true]', (all) => all.map((row) => (row as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')));
    const button = (await space.waitForSelector('::-p-xpath(//button[starts-with(., "Remove ")])', { timeout: 20_000 }))!;
    // This comes while somebody reads. So they have not seen it, and it has to stay.
    await pull('hello-world:latest');
    await until('the new image in the list', () => space.evaluate(() => document.body.innerText.includes('hello-world')), 30_000);
    const asked = (await tickedRows()).join('\n');
    const promised = await button.evaluate((it) => it.textContent!);
    say(`the button says ${promised}, and these are ticked:\n${asked}`);
    const [imagesBefore, before] = [await images(), await inventory()];
    const { usage: usageBefore } = (await page.evaluate(sizes)) as Awaited<ReturnType<typeof sizes>>;
    await page.screenshot({ path: join(options.out, '2-space.png') });
    await button.click();
    const answer = await until('the answer', () => space.$eval('header', (it) => (/freed/.test((it as HTMLElement).innerText) ? (it as HTMLElement).innerText : undefined)), 60_000).catch(() => 'nothing');
    say(`then it says: ${String(answer).replace(/\s+/g, ' ')}`);
    if (!/freed/.test(String(answer))) problems.push('nothing became free');
    if (!/running|healthy/.test(await row('db'))) problems.push('a container has stopped');
    const stayed = await images();
    const gone = imagesBefore.filter((image) => !stayed.includes(image));
    say(`gone: ${gone.join(', ')}; still there: ${stayed.join(', ')}`);
    for (const image of gone) if (!asked.includes(image)) problems.push(`${image} is gone, and was not ticked`);
    for (const image of imagesBefore.filter((name) => /^(cauldron|alpine)\//.test(name))) if (asked.includes(image)) problems.push(`it offers Cauldron's own ${image}`);
    for (const image of ['hello-world:latest', 'alpine:3.20']) if (!stayed.includes(image)) problems.push(`${image} is gone`);
    if (stayed.includes('busybox:1.36')) problems.push('busybox is still there');
    if (JSON.stringify(await inventory()) !== JSON.stringify(before)) problems.push('containers or volumes are not the same');
    const { usage: usageAfter } = (await page.evaluate(sizes)) as Awaited<ReturnType<typeof sizes>>;
    say(`the browser counts ${Math.round((usageBefore - usageAfter) / MB)} MB less`);
    // Everything that does not run can still start, also without the network.
    await docker.containers.start('resting');
    const { StatusCode } = await docker.containers.wait('resting');
    let words = '';
    for await (const { data } of await docker.containers.logs('resting')) words += new TextDecoder().decode(data);
    if (StatusCode !== 0 || words.trim() !== 'still here') problems.push(`the resting container says ${JSON.stringify(words)}`);
    for (const { Id, Names, State } of await docker.containers.list({ all: true })) {
      if (State === 'running' || Names?.[0] === '/resting') continue;
      await docker.containers.start(Id);
      say(`${Names?.[0]} did not run, and starts`);
    }
    // As in compose.yaml: each one needs those before it.
    for (const service of ['db', 'api', 'web']) {
      const { Id } = (await docker.containers.list({ all: true })).find(({ Labels }) => Labels?.['com.docker.compose.service'] === service)!;
      const { StartedAt: earlier } = (await docker.containers.inspect(Id)).State;
      await docker.containers.restart(Id);
      await until(`${service} to run after a restart`, async () => {
        const { StartedAt, Running, Health } = (await docker.containers.inspect(Id)).State;
        return StartedAt !== earlier && Running && (!Health || Health.Status === 'healthy');
      }, 90_000).catch(() => problems.push(`${service} does not start again`));
    }
    say('the project runs again');
  }
  if (problems.length) throw new Error(problems.join('; '));
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
repository.close();
process.exit(code);

/** Runs in the page: what the browser counts, and the largest stores. */
async function sizes(): Promise<{ usage: number; stores: [string, number][] }> {
  const stores: [string, number][] = [];
  const look = async (folder: FileSystemDirectoryHandle): Promise<void> => {
    for await (const entry of (folder as unknown as { values(): AsyncIterable<FileSystemDirectoryHandle | FileSystemFileHandle> }).values()) {
      if (entry.kind === 'directory') await look(entry as FileSystemDirectoryHandle);
      else if (/^(volume|container)-.*data$/.test(entry.name)) stores.push([entry.name, (await (entry as FileSystemFileHandle).getFile()).size]);
    }
  };
  await look(await navigator.storage.getDirectory());
  stores.sort(([, a], [, b]) => b - a);
  return { usage: (await navigator.storage.estimate()).usage ?? 0, stores: stores.slice(0, 3) };
}
