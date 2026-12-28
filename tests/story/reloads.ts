// Somebody loads the page again and again while many programs run, also in the middle of its start. A browser gives one
// tab only about 120 wasm memories, and used to keep those of the page before. So after two or three loads nothing
// started any more. Does everything start each time, does the browser still have as many memories as after the first
// load, and is everything still there that a program has saved?
//
//   . tools/env.sh && tools/build.sh
//   node tools/limit.ts --memory=8000 --time=600 node tests/story/reloads.ts [--programs 50] [--loads 6] [--image alpine:3.20.5] [--page FOLDER]
//   node tests/story/reloads.ts --rest 90 --loads 2      the programs have given up their memories before it loads again,
//                                                        and some of them are just getting them back, see machine/src/asleep.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { begin, type Engine, engineOf } from './containers.ts';
import { memoryOf } from './memory.ts';

const { values: options } = parseArgs({
  options: {
    programs: { type: 'string', default: '50' },
    loads: { type: 'string', default: '6' },
    // Programs for x86-64 have an emulator, and compute more: amd64/alpine:3.21
    image: { type: 'string', default: 'alpine:3.20.5' },
    rest: { type: 'string', default: '0' },
    page: { type: 'string' },
    out: { type: 'string', default: join(cacheFolder, 'story', 'reloads') },
  },
});
mkdirSync(options.out, { recursive: true });
const programs = Number(options.programs);
const IMAGE = options.image;
/** How long programs may take to start, in ms. */
const PATIENCE = 20_000;
/** After so many ms of its start, somebody loads the page again. One of them for each round. */
const HASTE = [50, 400, 900, 1500, 2500, 4000];
/** Not every worker has ended each time. What stays of the pages before adds up to more than this within a few loads. */
const SPARE = 15;

// Each file is safe before its number is in the list, and that is before the next one.
const WRITE = 'cd /data; n=$(cat list | wc -l); while :; do n=$((n+1)); echo "this is $n" > $n; sync; echo $n >> list; sync; done';
// While the programs rest, the writer makes thousands of them. So this starts no program for each.
const CHECK = 'cd /data; touch list; while read n; do text=; read text < $n; [ "$text" = "this is $n" ] || echo "bad: $n"; done < list; cat list | wc -l';

const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '', ...(options.page && { folder: options.page }) });
const { page } = editor;
// If a program crashes, the reason is often only there: "Cannot copy the memory for fork".
page.on('console', (message: { text(): string }) => {
  const text = message.text();
  if (/memory|crash|SIG[A-Z]{3}/i.test(text)) say(`the page says: ${text.slice(0, 300)}`);
});
// What the browser says when a page goes: whether it may keep it.
const KEEPS = 'story-keeps';
const noteKeeps = (name: string) => self === top && addEventListener('pagehide', ({ persisted }) => localStorage.setItem(name, String(persisted)));
await page.evaluateOnNewDocument(noteKeeps, KEEPS);
await page.evaluate(noteKeeps, KEEPS);
const problems: string[] = [];
let saved = 0;
let freeAtFirst: number | undefined;

async function visit(load: number): Promise<void> {
  const engine = await engineOf(page);
  const { docker } = engine;
  if (!load) for await (const { error } of await docker.images.pull(IMAGE)) if (error) throw new Error(error);
  const run = async (name: string, command: string) => {
    const program = await begin(engine, name, command);
    const code = await Promise.race([program.ended, sleep(PATIENCE).then(() => 'no answer')]);
    if (code !== 0) throw new Error(`${command.slice(0, 30)} ended with ${code}: ${program.output.trim().slice(-200)}`);
    return program.output.trim();
  };
  const name = `many${load}`;
  const since = performance.now();
  const Cmd = ['sh', '-c', `(${WRITE}) & for i in $(seq ${programs}); do sleep 1000 & done; wait`];
  // The check comes before anything new is written.
  await docker.containers.create({ name: `check${load}`, Image: IMAGE, Cmd: ['sleep', '1000'], HostConfig: { Binds: ['data:/data'] } });
  await docker.containers.start(`check${load}`);
  const [count, ...bad] = (await run(`check${load}`, CHECK)).split('\n').reverse();
  if (bad.length) throw new Error(`files are wrong: ${bad.join(', ')}`);
  if (Number(count) < saved) throw new Error(`only ${count} of ${saved} saved files are there`);
  await docker.containers.create({ name, Image: IMAGE, Cmd, HostConfig: { Binds: ['data:/data'] } });
  await docker.containers.start(name);
  let there = 0;
  while (there < programs) {
    there = Number(await run(name, 'ps | grep "sleep 1000" | grep -vc grep'));
    if (performance.now() - since > PATIENCE) throw new Error(`only ${there} of ${programs} programs run`);
  }
  saved = Number(await run(name, 'cat /data/list | wc -l'));
  const free = await freeMemories();
  freeAtFirst ??= free;
  say(`load ${load}: ${there} programs after ${Math.round(performance.now() - since)} ms, ${count} files right, ${saved} now, ${free} memories are free`);
  if (free < freeAtFirst - SPARE) throw new Error(`only ${free} of ${freeAtFirst} memories are still free`);
  if (Number(options.rest)) await rest(engine, name);
}

/** Until the programs have given up their memories. */
async function rest(engine: Engine, container: string): Promise<void> {
  const before = await memoryOf(page.browser(), engine.connection);
  await sleep(Number(options.rest) * 1000);
  const after = await memoryOf(page.browser(), engine.connection);
  say(`the page needs ${before.page} MB, and ${after.page} after ${options.rest} s`);
  // To see the memory of all of them, everybody has to be awake. The page goes in the middle of that.
  void begin(engine, container, 'cat /proc/[0-9]*/maps | wc -l').then(({ ended }) => ended).catch(() => {});
}

/** Takes all that the browser still gives, and gives them back at once. */
function freeMemories(): Promise<number> {
  return page.evaluate(() => new Promise<number>((resolve) => {
    const take = `const all = [];
      try { for (;;) all.push(new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true })); } catch {}
      postMessage(all.length);
      all.length = 0;
      // Chrome only collects garbage when it sees that much of it.
      try { Array.from({ length: 4 }, () => new ArrayBuffer(2 ** 30)); } catch {}`;
    const worker = new Worker(URL.createObjectURL(new Blob([take], { type: 'text/javascript' })));
    worker.onmessage = ({ data }) => {
      resolve(data);
      setTimeout(() => worker.terminate(), 500);
    };
  }));
}

/** Every second time to another address, as with a link. The browser says then that it may keep the page. */
async function leave(load: number): Promise<void> {
  if (load % 2) {
    await page.reload();
  } else {
    const address = new URL(page.url());
    address.searchParams.set('visit', String(performance.now()));
    await page.goto(address.href);
  }
  await sayKeeps(load % 2 ? 'loaded again' : 'went to another address');
}

async function sayKeeps(what: string): Promise<void> {
  say(`${what}, and the browser ${(await page.evaluate((name) => localStorage.getItem(name), KEEPS)) === 'true' ? 'may keep' : 'does not keep'} the page before`);
}

/** What the browser itself says about why the page before was not there any more. */
function whyNotKept(): Promise<string> {
  return page.evaluate(() => {
    const [entry] = performance.getEntriesByType('navigation') as (PerformanceNavigationTiming & { notRestoredReasons?: { reasons?: { reason: string }[] } | null })[];
    return entry.notRestoredReasons?.reasons?.map(({ reason }) => reason).join(', ') || 'it gives no reason';
  });
}

/** No browser has kept a page with a machine so far. If one does, the machine has already ended when the page comes back. */
async function comesBackAsItWas(): Promise<void> {
  await page.evaluate(() => {
    (globalThis as { isOld?: boolean }).isOld = true;
    dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    setTimeout(() => dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })), 200);
  });
  await until('a new start of the page', () => page.evaluate(() => !(globalThis as { isOld?: boolean }).isOld), PATIENCE);
  say('a page that the browser had kept starts again');
}

const last = Number(options.loads) + 2;
for (let load = 0; load <= last; load++) {
  if (load === last) {
    await comesBackAsItWas();
  } else if (load === last - 1) {
    // The engine of that page has ended. Whether the browser has kept it or not, it has to start again.
    await page.goBack();
    await sayKeeps('went back');
    say(`why the browser had not kept it: ${await whyNotKept()}`);
  } else if (load) {
    if (Number(options.rest)) await sleep(HASTE[load % HASTE.length] / 5);
    await leave(load);
    await sleep(HASTE[load % HASTE.length]);
    await leave(load);
  }
  try {
    await visit(load);
  } catch (error) {
    problems.push(`load ${load}: ${error instanceof Error ? error.message : error}`);
    say(`FAILED ${problems.at(-1)}`);
  }
}
writeFileSync(join(options.out, 'page.log'), editor.log.join('\n'));
await Promise.race([editor.close(), sleep(20_000)]);
say(problems.length ? `FAILED: ${problems.length} of ${last + 1} loads` : 'everything has started each time, and nothing is lost');
process.exit(problems.length ? 1 : 0);
