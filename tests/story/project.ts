// From the address of a repository to a project in which everything runs, and back again after the page was closed.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/project.ts                     the small shop next to this file
//   node tests/story/project.ts --folder FOLDER     another project of this PC
//   node tests/story/project.ts --address ADDRESS   a repository on the internet
//   --port 48080/api/visits   what has to answer at the end, as the browser sees it
//   --out FOLDER              pictures and logs
//
// It uses Chromium, our machine and our kernel. The repository is on a server on this PC.
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Environment, EnvironmentEvent } from '../../extension/api-client/src/index.ts';
import { cacheFolder, testsFolder } from '../src/paths.ts';
import { engineOf, run, type Engine } from './containers.ts';
import { keepEvidence } from './evidence.ts';
import { memoryOf } from './memory.ts';
import { serveRepository } from './repository.ts';

const { values: options } = parseArgs({
  options: {
    folder: { type: 'string', default: join(testsFolder, 'story/shop') },
    address: { type: 'string' },
    page: { type: 'string' },
    port: { type: 'string', default: '48080/api/visits' },
    out: { type: 'string', default: join(cacheFolder, 'story', 'project') },
    /** Minutes for the whole start. */
    patience: { type: 'string', default: '10' },
    /** In MB. It ends before the Mac has no memory left. */
    limit: { type: 'string', default: '9000' },
  },
});
mkdirSync(options.out, { recursive: true });
const name = options.address?.split('/').at(-1)?.replace(/\.git$/, '') ?? 'shop';
const repository = options.address ? undefined : await serveRepository(options.folder, name);
const address = options.address ?? repository!.address;
const log: string[] = [];
const started = performance.now();
let moment = started;
const time = () => `${((performance.now() - moment) / 1000).toFixed(1).padStart(6)} s`;
const say = (text: string) => {
  log.push(`${time()}  ${text}`);
  console.log(log.at(-1));
};

console.log(`load ${loadavg()[0]?.toFixed(0)}, ${address}`);
const editor = await openPage({
  address: '',
  ...(options.page && { folder: options.page }),
  server: { bridge: builtBridge(), allow: ['127.0.0.1'] },
});
let engine: Engine | undefined;
let most = 0;
let isOver = false;
let code = 0;
try {
  say('the page can be used');
  engine = await engineOf(editor.page);
  const watched = watchMemory();
  moment = performance.now();
  await follow('create', await engine.cauldron.environments.create({ from: { git: address }, name }));
  await look('made');
  say(`answers: ${await answer()}`);
  await others();

  moment = performance.now();
  await editor.reload();
  say('the page was loaded again');
  engine = await engineOf(editor.page);
  // Nobody has clicked on anything.
  const { operation } = await itself();
  if (!operation) throw new Error('It did not come back');
  await follow('comes back', await engine.cauldron.environments.follow(operation.id));
  say(`answers: ${await answer()}`);
  await look('opened again');
  isOver = true;
  // A question that was under way while the page was loaded again never gets an answer.
  await Promise.race([watched, sleep(5000)]);
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  if (engine) await Promise.race([keepEvidence(engine, join(options.out, 'evidence')), sleep(120_000)]);
  await editor.screenshot(join(options.out, 'failed.png')).catch(() => {});
}
writeFileSync(join(options.out, 'log.txt'), log.join('\n'));
writeFileSync(join(options.out, 'page.log'), editor.log.join('\n'));
await Promise.race([editor.close(), sleep(20_000)]);
repository?.close();
process.exit(code);

/** Prints what each container does, until everything runs. */
async function follow(what: string, events: ReadableStream<EnvironmentEvent>): Promise<void> {
  const seen: Record<string, string> = {};
  const work = async () => {
    for await (const event of events) {
      if (event.type === 'containers') {
        for (const { name, state, text } of event.containers) {
          const now = `${state}, ${text.split('\n')[0]}`;
          if (seen[name] !== now) say(`  ${name}: ${now}`);
          seen[name] = now;
        }
      }
      if (event.type === 'environment') say(`${what}: somebody can work in it`);
      if (event.type === 'message') say(`${event.level}: ${event.text}`);
      if (event.type === 'end') {
        if (event.code) throw new Error(event.error ?? `ended with ${event.code}`);
        return say(`${what}: everything runs`);
      }
    }
    throw new Error('nobody said how it ended');
  };
  const patience = sleep(Number(options.patience) * 60_000).then(() => Promise.reject(new Error('It took too long')));
  await Promise.race([work(), patience]);
}

/** What the app answers at the port that it publishes, from the container to work in and in the browser. */
async function answer(): Promise<string> {
  const [port, ...path] = options.port.split('/');
  let last = 'nothing';
  const response = await until(`an answer on port ${port}`, async () => {
    // Some proxies only know this name.
    const response = await fetch(`http://localhost:${port}/${path.join('/')}`).catch((error) => void (last = String(error.cause ?? error)));
    if (response) last = `${response.status} ${response.statusText}`;
    return response?.ok && response;
  }, 60_000).catch((error) => Promise.reject(new Error(`${error.message}. The last answer was: ${last}`)));
  return (await (response as Response).text()).replace(/\s+/g, ' ').slice(0, 120);
}

/** Those that are off have a container, and start with one request. */
async function others(): Promise<void> {
  const { containers } = await itself();
  for (const { name: other, container, starts } of containers) {
    if (!starts) continue;
    say(`${other} is ${starts}, and ${container ? 'has a container' : 'has none'}`);
    if (starts !== 'onDemand') continue;
    const before = performance.now();
    await follow('one click', await engine!.cauldron.environments.open(name, { containers: [other] }));
    say(`${other} runs ${((performance.now() - before) / 1000).toFixed(1)} s after the click`);
  }
}

async function itself(): Promise<Environment> {
  const all = await engine!.cauldron.environments.list();
  const own = all.find((environment) => environment.name === name);
  if (!own) throw new Error(`There is no environment ${name}`);
  return own;
}

async function look(when: string): Promise<void> {
  const { page, containers, each } = await memoryOf(editor.browser, engine!.connection);
  say(`${when}: page ${page} MB (at most ${most} MB until now), containers ${containers} MB: ${each.join(', ')}`);
  await editor.screenshot(join(options.out, `${when.replaceAll(' ', '-')}.png`));
  say(`in the container: ${(await run(engine!, `${name}-dev`, 'pwd; ls -a | tr "\\n" " "')).replaceAll('\n', ' ')}`);
}

async function watchMemory(): Promise<void> {
  while (!isOver) {
    const { page } = await memoryOf(editor.browser, engine!.connection).catch(() => ({ page: 0 }));
    most = Math.max(most, page);
    if (page > Number(options.limit)) {
      say(`the page has ${page} MB, which is too much for this PC`);
      process.exitCode = 1;
      await editor.close();
      process.exit(1);
    }
    await sleep(3000);
  }
}
