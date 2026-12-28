// The disk does one thing after the other. When something there takes long, do the others say what they wait for? Eight new
// volumes get the 1 GB of /usr from an image. In the meantime, somebody removes a container with `docker rm`.
//
//   . tools/env.sh && tools/build.sh
//   node tools/limit.ts --memory=8000 --time=600 node tests/story/busy-disk.ts [--page FOLDER] [--out FOLDER]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { begin, engineOf, ignoreClosed, start } from './containers.ts';
import { viewOf } from './views.ts';

const { values: options } = parseArgs({
  options: { page: { type: 'string' }, out: { type: 'string', default: join(cacheFolder, 'story', 'busy-disk') } },
});
mkdirSync(options.out, { recursive: true });
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '', ...(options.page && { folder: options.page }), server: { bridge: builtBridge() } });
const { page } = editor;
const problems: string[] = [];
try {
  const list = await viewOf(page, 'containers');
  const engine = await engineOf(page);
  const { docker, cauldron } = engine;
  await start(engine, 'terminal', { Image: 'cauldron/terminal:latest', Cmd: ['sleep', 'infinity'], HostConfig: { Binds: ['/var/run/docker.sock:/var/run/docker.sock'] } });
  for (const image of ['node:24', 'alpine:3.20.5']) for await (const { error } of await docker.images.pull(image)) if (error) throw new Error(error);
  await docker.containers.create({ name: 'old', Image: 'alpine:3.20.5', Cmd: ['true'] });
  await docker.containers.start('old');
  await docker.containers.wait('old');
  say('has everything');

  const since = performance.now();
  const seconds = () => `${((performance.now() - since) / 1000).toFixed(1)} s`;
  let isFull = false;
  const fill = async (name: string) => {
    const { Id } = await docker.containers.create({ name, Image: 'node:24', Cmd: ['true'], HostConfig: { Binds: [`${name}:/usr`] } });
    await docker.containers.start(Id);
  };
  const filled = Promise.all(['usr1', 'usr2', 'usr3', 'usr4', 'usr5', 'usr6', 'usr7', 'usr8'].map(fill)).then(() => say(`the volumes have everything after ${seconds()}`)).finally(() => (isFull = true));
  filled.catch(() => {});
  await until('the disk to be busy', async () => (await cauldron.machine()).waitsFor === 'copying files of an image to a volume', 60_000);
  const rm = await begin(engine, 'terminal', 'docker rm old 2>&1');
  const row = () => list.$$eval('[role=row]', (all) => all.map((it) => (it as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')).find((text) => text.startsWith('old')));
  /** People have to see all of it. */
  const isCut = () => list.$$eval('[role=gridcell]', (all) => all.some((it) => (it as HTMLElement).innerText.startsWith('the disk is') && it.scrollWidth > it.clientWidth));
  let hasPicture = false;
  const seen = new Set<string>();
  void rm.ended.then(() => say(`docker rm is back after ${seconds()}`), ignoreClosed);
  for (let isOver = false; !isOver; ) {
    isOver = isFull && (await Promise.race([rm.ended.then(() => true), sleep(1).then(() => false)]));
    const words = `${(await cauldron.machine()).waitsFor ?? '-'}; the row: ${await row()}; docker rm: ${JSON.stringify(rm.output)}`;
    if (!seen.has(words)) say(`${seconds()}: ${words}`);
    seen.add(words);
    if (/the disk is/.test(words) && !hasPicture) {
      hasPicture = true;
      await page.screenshot({ path: join(options.out, 'busy.png') });
      if (await isCut()) problems.push('the row has no room for what it waits for');
    }
    await sleep(250);
  }
  await filled;
  await until('the row to go', async () => !(await row()), 10_000);
  // Measuring needs a short turn there as well, so its numbers were old until now.
  const used = async () => (await cauldron.machine()).space?.used ?? 0;
  await until('the used space to be right', async () => (await used()) > 5e9, 40_000).catch(() => problems.push('the used space is wrong'));
  say(`${((await used()) / 1e9).toFixed(1)} GB are in use`);
  const all = [...seen].join('\n');
  if (!/Waiting for the disk, which is copying files of an image to a volume/.test(all)) problems.push('docker rm does not say what it waits for');
  if (!/the disk is copying files of an image to a volume \| removing/.test(all)) problems.push('the row does not say what it waits for');
} catch (error) {
  problems.push(`${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
} finally {
  writeFileSync(join(options.out, 'page.log'), editor.log.join('\n'));
  await editor.close();
}
say(problems.length ? `FAILED: ${problems.join('\n')}` : 'both say what they wait for');
process.exit(problems.length ? 1 : 0);
