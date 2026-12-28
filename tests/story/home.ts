// `~` is one folder: what somebody writes in Cauldron's own terminal is what a container gets with `-v ~/.aws:...`, and
// the other way round. Files of the terminal from before that, in the volume `cauldron-home`, come along.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/home.ts --out FOLDER
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start } from './containers.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'home') } } });
mkdirSync(options.out, { recursive: true });
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
let engine = await engineOf(page);
const encode = (text: string) => new TextEncoder().encode(text);
const read = async (path: string) => new TextDecoder().decode(await engine.cauldron.files.read({ host: true }, path).catch(() => new Uint8Array()));
let code = 0;
try {
  await isOneFolder();
  await bringsOldFiles();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function isOneFolder(): Promise<void> {
  await editor.command('workbench.action.terminal.new');
  await editor.typeInTerminal('mkdir -p ~/.aws; echo from the terminal > ~/.aws/config; echo written\r');
  await until('the command', async () => /^written$/m.test(await editor.terminal()), 60_000);
  await start(engine, 'project', { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'], HostConfig: { Binds: ['/root/.aws:/root/.aws'], Init: true } });
  assert.equal(await run(engine, 'project', 'cat /root/.aws/config'), 'from the terminal\n');
  await run(engine, 'project', 'echo from the project > /root/.aws/credentials');
  await editor.typeInTerminal('cat ~/.aws/credentials\r');
  await until('the file of the project', async () => /^from the project$/m.test(await editor.terminal()));
  say('a file of the terminal is there in a container, and the other way round');
}

async function bringsOldFiles(): Promise<void> {
  await editor.typeInTerminal('exit\r');
  await until('the end of the terminal', async () => (await engine.docker.containers.list()).length === 1);
  const volume = 'cauldron-home';
  await engine.docker.volumes.create({ Name: volume });
  const { files } = engine.cauldron;
  await files.createFolder({ volume }, '/.aws');
  for (const [path, text] of [['/.vimrc', 'set nu\n'], ['/.aws/config', 'an older one\n'], ['/.aws/credentials', 'from the project\n'], ['/.aws/more', 'more\n']]) {
    await files.write({ volume }, path!, encode(text!), { mode: 0o600 });
  }
  await editor.reload();
  // The old one went through the page.
  engine = await engineOf(page);
  await until('the volume to go', async () => !(await engine.docker.volumes.list()).some(({ Name }) => Name === volume), 60_000);
  assert.equal(await read('/root/.vimrc'), 'set nu\n');
  assert.equal(await read('/root/.aws/more'), 'more\n');
  assert.equal(await read('/root/.aws/config'), 'from the terminal\n');
  assert.equal(await read('/root/.aws/config.from-terminal'), 'an older one\n');
  const names = (await engine.cauldron.files.list({ host: true }, '/root/.aws')).map(({ name, mode }) => `${name} ${mode.toString(8)}`);
  assert.deepEqual(names, ['config 644', 'config.from-terminal 600', 'credentials 644', 'more 600']);
  await until('the message', async () => /config\.from-terminal/.test(await editor.text('.notifications-toasts')));
  await page.screenshot({ path: join(options.out, 'both.png') });
  say('the files of an older terminal are there, and one that was in both is there twice');
}
