// Somebody cleans up with Docker's commands while a project from a Git address is there that nobody works in. Its files
// are in a volume that no container has, and Docker calls such a volume unused. The project has to survive all of them,
// and to run again after a new page.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/cleanup.ts --out FOLDER
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';
import { listOn } from './list.ts';
import { serveRepository } from './repository.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'cleanup') } } });
const files = join(options.out, 'counter');
mkdirSync(files, { recursive: true });
// As the example that a tester has lost: one service cannot run without the other one.
writeFileSync(join(files, 'compose.yaml'), `services:
  web:
    image: alpine:3.20.5
    command: sh -c 'getent hosts store || exit 1; sleep 100000'
    init: true
    restart: on-failure
    depends_on: [store]
  store:
    image: alpine:3.20.5
    command: sh -c 'echo a line >> /data/lines; sleep 100000'
    init: true
    volumes: ['data:/data']
volumes:
  data:
`);
const repository = await serveRepository(files, 'counter');

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
const { viewOf, row } = listOn(page);
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let commands = 0;
let code = 0;
try {
  await makes();
  await cleansUp();
  await cleansUpWhileItIsOff();
  await comesBack();
  await goesWithItsProject();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
repository.close();
process.exit(code);

async function makes(): Promise<void> {
  const { cauldron } = await engineOf(page);
  for await (const event of await cauldron.environments.create({ from: { git: repository.address }, runsOnly: true })) if (event.type === 'end') assert.equal(event.code, 0, event.error);
  await runs();
  await editor.command('workbench.action.terminal.new');
}

async function runs(): Promise<void> {
  const list = await viewOf('containers');
  await until('counter to run', async () => /running for/.test(await row(list, 'counter')), 180_000);
}

async function cleansUp(): Promise<void> {
  await typed('docker volume create spare');
  const text = await typed('docker volume prune -af');
  await picture('volume-prune');
  say(`docker volume prune -af says: ${flat(text)}`);
  assert.match(text, /^spare$/m);
  assert.match(flat(text), /kept: counter \(files\), an environment\. To remove it with everything: cauldron project-rm --volumes counter/);
  await hasFiles();
  const refused = await typed('docker volume rm -f counter', 1);
  say(`docker volume rm -f counter says: ${flat(refused)}`);
  assert.match(flat(refused), /volume is in use - it has the files of the environment counter/);
  await hasFiles();
}

/** The containers of a project that somebody has stopped wait, together with their data. */
async function cleansUpWhileItIsOff(): Promise<void> {
  const { cauldron } = await engineOf(page);
  for await (const event of await cauldron.environments.stop('counter')) if (event.type === 'end') assert.equal(event.code, 0, event.error);
  const text = await typed('docker system prune -af --volumes && docker volume prune -af');
  await picture('system-prune');
  say(`docker system prune -af --volumes says: ${flat(text)}`);
  assert.match(flat(text), /kept: counter \(2 containers\)/);
  await hasFiles();
  for await (const event of await cauldron.environments.open('counter')) if (event.type === 'end') assert.equal(event.code, 0, event.error);
  await runs();
  assert.equal(await lines(), 2, 'its data is still there');
}

async function comesBack(): Promise<void> {
  await page.reload();
  await runs();
  await until('the third line', async () => (await lines().catch(() => 0)) === 3, 60_000);
  await hasFiles();
  await picture('again');
  say('it runs again after a new page, with its files and its data');
}

async function goesWithItsProject(): Promise<void> {
  await editor.command('workbench.action.terminal.new');
  await typed('cauldron project-rm --volumes --force counter');
  const { docker } = await engineOf(page);
  assert.deepEqual((await docker.volumes.list()).filter(({ Name }) => Name.startsWith('counter')), []);
  say('and it goes as a whole with cauldron project-rm --volumes');
}

async function lines(): Promise<number> {
  return (await run(await engineOf(page), 'counter-store-1', 'cat /data/lines')).trim().split('\n').length;
}

async function hasFiles(): Promise<void> {
  const { cauldron } = await engineOf(page);
  const names = (await cauldron.files.list({ volume: 'counter' }, '/')).map(({ name }) => name);
  assert.ok(names.includes('compose.yaml'), `the files are gone: ${names}`);
}

/** Long lines continue in the next row of the terminal. */
function flat(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ').trim();
}

/** What a command says that somebody types in Cauldron's own terminal. */
async function typed(command: string, expected = 0): Promise<string> {
  const end = `${++commands} ended with`;
  await editor.typeInTerminal(`clear; ${command}; echo "${end} $?"\r`);
  const text = await until(`the end of "${command}"`, async () => {
    const text = await editor.terminal();
    return new RegExp(`^${end} \\d+$`, 'm').test(text) ? text : undefined;
  }, 90_000);
  assert.match(text, new RegExp(`^${end} ${expected}$`, 'm'), text);
  return text;
}
