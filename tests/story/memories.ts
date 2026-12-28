// Somebody goes from project to project, and loads the page again in between. A browser gives one tab only about 120 wasm
// memories. Does it have as many left after ten times as after the first? When a page only woke its workers if the
// browser said that it does not keep the page, none of 86 was left after the seventh time, and no project opened any more.
//
// reloads.ts looks at what starts and at what is saved. It has only containers, and never showed this.
//
//   . tools/env.sh && tools/build.sh
//   node tools/limit.ts --memory=8000 --time=300 node tests/story/memories.ts [--loads 10] [--page FOLDER] [--out FOLDER] [--count no]
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, finished } from './containers.ts';
import { memoryOf, partsOf, standstill, watch } from './standstill.ts';

const { values: options } = parseArgs({ options: { loads: { type: 'string', default: '10' }, page: { type: 'string' }, count: { type: 'string' }, out: { type: 'string', default: join(cacheFolder, 'story', 'memories') } } });
mkdirSync(options.out, { recursive: true });
/** The count takes everything for a moment, and somebody can want to see the page without that. */
const COUNTS = options.count !== 'no';
/** Programs come and go while this counts, and a page that starts has not everything yet. */
const SPARE = 20;
/** Until most of what ran before runs again, in ms. */
const REST = 4000;
/** One of them is for x86-64: its programs have an emulator. */
const PROJECTS = {
  one: { image: 'alpine:3.20.5' },
  two: { image: 'alpine:3.20.5' },
  three: { image: 'debian:stable-slim' },
  other: { image: 'amd64/alpine:3.21', runArgs: ['--platform=linux/amd64'] },
};

const started = performance.now();
const say = (text: unknown) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '', ...(options.page && { folder: options.page }) });
const { page } = editor;
const watched = await watch(page);
let code = 0;
page.on('dialog', (dialog) => say(`a dialog: ${dialog.type()} ${dialog.message()}`));
page.on('error', (error) => say(`the page has crashed: ${error.message}`));
page.on('framenavigated', (frame) => frame === page.mainFrame() && say(`the page is at ${frame.url()}`));
try {
  await prepare();
  say(`the programs: ${JSON.stringify((await (await engineOf(page)).cauldron.machine()).programs)}`);
  const first = await count('at first');
  for (const line of partsOf(page.browser())) say(line);
  const places = [...Object.keys(PROJECTS), undefined];
  let least = first;
  for (let load = 0; load < Number(options.loads); load++) {
    const place = places[load % places.length];
    await go(place);
    // Somebody leaves as soon as the engine answers, in the middle of its start.
    if (load % 3 === 2) {
      await soon('the engine right after a load', engineOf(page).then(({ docker }) => docker.containers.list()));
      await go(place);
    }
    least = Math.min(least, await count(`load ${load + 1}, ${place ?? 'Cauldron'}`));
  }
  if (least < first - SPARE) throw new Error(`only ${least} of ${first} memories were left`);
  say(COUNTS ? 'the browser has as many memories left as at first' : `the page is still there after ${options.loads} loads`);
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await soon('why', standstill(page.browser(), watched).then(console.log)).catch(say);
  await soon('a picture', page.screenshot({ path: join(options.out, 'failed.png') })).catch(() => {});
  console.log(editor.log.slice(-30).join('\n'));
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

/** Four projects, and a database that is always on. */
async function prepare(): Promise<void> {
  const { docker, cauldron } = await engineOf(page);
  for (const [name, file] of Object.entries(PROJECTS)) {
    await docker.volumes.create({ Name: name });
    await cauldron.files.createFolder({ volume: name }, '/.devcontainer');
    await cauldron.files.write({ volume: name }, '/.devcontainer/devcontainer.json', new TextEncoder().encode(JSON.stringify(file)));
    await finished(cauldron.environments.create({ from: { volume: name } }));
  }
  for await (const { error } of await docker.images.pull('postgres:17-alpine')) if (error) throw new Error(error);
  const { Id } = await docker.containers.create({ name: 'db', Image: 'postgres:17-alpine', Env: ['POSTGRES_PASSWORD=x'], HostConfig: { RestartPolicy: { Name: 'always' } } });
  await docker.containers.start(Id);
}

/** As with a link, or with the address of the browser. */
async function go(project: string | undefined): Promise<void> {
  const address = new URL(page.url());
  if (project) address.searchParams.set('project', project);
  else address.searchParams.delete('project');
  await page.goto(address.href);
  // Without a limit of its own, a page that stands still keeps this waiting: its question gets no answer.
  if (project) await soon(`the window of ${project}`, until('its window', () => page.$('iframe.place.shown'), 55_000));
}

async function count(when: string): Promise<number> {
  await sleep(REST);
  const free = COUNTS ? await soon(`the count of ${when}`, freeMemories()) : Infinity;
  const containers = await soon(`the engine at ${when}`, engineOf(page).then(({ docker }) => docker.containers.list()));
  say(`${when}: ${COUNTS ? `${free} memories are free, ` : ''}${containers.length} containers run`);
  for (const line of memoryOf(page.browser()).filter((line) => / renderer:/.test(line))) say(`  ${line}`);
  return free;
}

/** A page that hangs should say what did not answer. */
function soon<T>(what: string, work: Promise<T>): Promise<T> {
  return Promise.race([work, sleep(60_000).then(() => Promise.reject(new Error(`No answer: ${what}`)))]);
}

/** Takes all that the browser still gives, and gives them back at once. */
function freeMemories(): Promise<number> {
  return page.evaluate(() => new Promise<number>((resolve, reject) => {
    const take = `const all = [];
      try { for (;;) all.push(new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true })); } catch {}
      postMessage(all.length);
      all.length = 0;
      // Chrome only collects garbage when it sees that much of it. Each buffer is given back at once, because on Linux
      // they count for what the page may have. See collectMemories in machine/src/patience.ts.
      const buffers = [];
      try { while (buffers.length < 9) buffers.push(new ArrayBuffer(2 ** 28)); } catch {}
      for (const buffer of buffers) buffer.transfer(0);`;
    const worker = new Worker(URL.createObjectURL(new Blob([take], { type: 'text/javascript' })));
    worker.onerror = ({ message }) => reject(new Error(`The worker that counts: ${message}`));
    worker.onmessage = ({ data }) => {
      resolve(data);
      setTimeout(() => worker.terminate(), 500);
    };
  }));
}
