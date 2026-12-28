// A browser has room for about 110 programs. The list says so before it is full, and at the end a container does not begin
// at all: the terminal says why, and what to do.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/full.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { ApiError } from '../../extension/api-client/src/index.ts';
import { cacheFolder } from '../src/paths.ts';
import { begin, engineOf, ignoreClosed, start } from './containers.ts';
import { listOn } from './list.ts';
import { inFront } from './story.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'full') } } });
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 900 });
const picture = (name: string) => page.screenshot({ path: join(options.out, `${name}.png`) });
let code = 0;
try {
  await fills();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function fills(): Promise<void> {
  const { viewOf, text, row } = listOn(page);
  const list = await viewOf('containers');
  const engine = await engineOf(page);
  const { command, terminal, typeInTerminal } = await inFront(page);
  await command('workbench.action.terminal.new');
  await typeInTerminal('docker pull -q alpine:3.20.5; docker pull -q nginx; echo rea\'\'dy\r');
  await until('the images', async () => /ready/.test(await terminal()), 120_000);
  // Removing `crowd` below forgets its execs while their output streams are still closing.
  const ignoreRemoved = (error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return;
    ignoreClosed(error);
  };
  // Each one waits, and none of them needs a CPU. One after the other: the browser needs a while to take back the memory
  // of what has ended, and a shell that starts many at once leaves some. Wait until each program counts (or ends) before
  // starting the next, so a pause while the pool makes room on Linux never queues extra programs that overshoot.
  const more = async (name: string, target: number, onError = ignoreClosed) => {
    for (let current = (await room()).running; current < target; current = (await room()).running) {
      let isOver = false;
      const program = await begin(engine, name, 'exec sleep 100000', { ignoreError: onError });
      program.ended.then(() => { isOver = true; }, onError);
      await until('the program to start', async () => isOver || (await room()).running > current, 60_000);
      await sleep(150);
    }
  };
  const room = async () => (await engine.cauldron.machine()).programs!;
  const line = () => list.$eval('[aria-label="Room for programs"]', (line) => line.textContent ?? '').catch(() => '');

  const { most } = await room();
  for (const name of ['crowd', 'flock']) await start(engine, name, { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'], HostConfig: { Init: true } });
  await more('crowd', most * 0.6, ignoreRemoved);
  await more('flock', most * 0.75);
  await sleep(2000);
  if (await line()) throw new Error(`It warns too early: ${await line()}, ${JSON.stringify(await room())}`);
  await more('flock', most * 0.85);
  await text(list, 'Almost no room for programs, most in crowd and flock');
  await picture('nearly');
  say(`it says so before: ${JSON.stringify(await room())}`);

  // Then there is room for the command itself, and not for a container, which needs two places.
  await more('flock', most - 2);
  await typeInTerminal('clear; docker run -d --name late nginx; echo ov\'\'er\r');
  await until('the answer', async () => /over/.test(await terminal()), 60_000);
  await until('the row to say that it does not run', async () => !/starting|running/.test(await row(list, 'late')), 5_000);
  const said = (await terminal()).replace(/\s+/g, ' ');
  // Linux's wider monospace font can wrap this line in the middle of a word.
  const flat = said.replace(/\s+/g, '');
  await picture('full');
  if (!/Cauldronisfull:\d+programsrun,andabrowserhasnoroomformore\.Stopacontainerthatyoudonotneed\./.test(flat)) throw new Error(`The terminal says: ${said}, ${JSON.stringify(await room())}`);
  if ((await engine.docker.containers.inspect('late')).State.Running) throw new Error('It runs anyway');
  say(`with ${JSON.stringify(await room())}, docker run says that Cauldron is full, and what to do`);

  await engine.docker.containers.remove('crowd', { force: true });
  await engine.docker.containers.start('late');
  await until('the line to go', async () => !(await line()), 20_000);
  await sleep(1000);
  if (!(await engine.docker.containers.inspect('late')).State.Running) throw new Error('late does not run');
  say('after one container is gone, the other one starts, and the line is gone');
}
