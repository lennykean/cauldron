// A devcontainer.json takes a token and a folder from the PC of whoever opens the project. Cauldron reads nothing
// there: the page Access names both, and the person gives them when they want to. The token and the folder are invented.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/wishes.ts --out FOLDER
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, finished, run } from './containers.ts';
import { listOn } from './list.ts';
import { inFront } from './story.ts';
import type { Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'wishes') } } });
mkdirSync(options.out, { recursive: true });
const place = mkdtempSync(join(tmpdir(), 'cauldron-wishes-'));
const aws = join(place, '.aws');
mkdirSync(aws);
writeFileSync(join(aws, 'credentials'), 'INVENTED\n');
const TOKEN = 'gh_invented_4711';
const FILE = {
  image: 'alpine:3.20.5',
  containerEnv: { GH_TOKEN: '${localEnv:GITHUB_TOKEN}' },
  mounts: ['source=${localEnv:HOME}${localEnv:USERPROFILE}/.aws,target=/root/.aws,type=bind,readonly'],
};
const WINDOW = '.cauldron-dialog';

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '' });
const { page } = editor;
const { viewOf, text, press } = listOn(page);
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let code = 0;
try {
  await opensWithoutAQuestion();
  await givesTheToken();
  await givesTheFolder();
  await staysAfterAReload();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
rmSync(place, { recursive: true, force: true });
process.exit(code);

async function opensWithoutAQuestion(): Promise<void> {
  const { docker, cauldron } = await engineOf(page);
  await docker.volumes.create({ Name: 'shop' });
  await cauldron.files.createFolder({ volume: 'shop' }, '/.devcontainer');
  await cauldron.files.write({ volume: 'shop' }, '/.devcontainer/devcontainer.json', new TextEncoder().encode(JSON.stringify(FILE)));
  await finished(cauldron.environments.create({ from: { volume: 'shop' } }));
  assert.equal(await page.$(WINDOW), null, 'it asks for something that the project does not need');
  assert.deepEqual(await states(), ['GITHUB_TOKEN missing', '~/.aws missing']);
  const address = new URL(page.url());
  address.searchParams.set('project', 'shop');
  await page.goto(address.href);
  await showAccess();
  const access = await viewOf('access');
  await text(access, 'GITHUB_TOKEN Optional, from .devcontainer/devcontainer.json');
  await text(access, '~/.aws Optional');
  await picture('access');
  say('the project runs without a question, and Access names what it could use');
}

async function givesTheToken(): Promise<void> {
  const access = await viewOf('access');
  await press(access, 'Give GITHUB_TOKEN…');
  await until('the window', async () => (await front()).$(`${WINDOW} input:enabled`), 30_000);
  assert.match(await textOf(`${WINDOW} h2`), /could use GITHUB_TOKEN/);
  await picture('asks-for-the-token');
  // Somebody changes their mind.
  await sleep(500);
  await answer('Not Now');
  await until('it to go', async () => !(await (await front()).$(WINDOW)));
  await text(access, 'GITHUB_TOKEN Optional');

  await until('the button', () => access.$eval('::-p-aria([name="Give GITHUB_TOKEN…"][role="button"])', (it) => !(it as HTMLButtonElement).disabled));
  await press(access, 'Give GITHUB_TOKEN…');
  await until('the window', async () => (await front()).$(`${WINDOW} input:enabled`), 30_000);
  await (await front()).type(`${WINDOW} input`, TOKEN);
  await sleep(500);
  await answer('Give to shop');
  await text(access, 'GITHUB_TOKEN Given. New terminals have it, other containers after a restart.');
  await picture('has-the-token');
  await inTerminal('echo "[$GH_TOKEN]"', `[${TOKEN}]`);
  say('a new terminal has the token, under the name that the file gives it');
}

async function givesTheFolder(): Promise<void> {
  const access = await viewOf('access');
  await press(access, 'Give ~/.aws…');
  const choose = await until('the window', async () => (await front()).$(`${WINDOW} ::-p-text(Choose Folder)`), 30_000);
  const [chooser] = await Promise.all([page.waitForFileChooser(), (choose as { click(): Promise<void> }).click()]);
  await chooser.accept([aws]);
  await until('the folder', async () => /\.aws with 1 file/.test(await textOf(`${WINDOW} .chosen`)));
  await picture('asks-for-the-folder');
  await sleep(500);
  await answer('Give to shop');
  await text(access, '~/.aws Given. Other containers need a restart.');
  const engine = await engineOf(page);
  assert.equal((await run(engine, 'shop-dev', 'cat /root/.aws/credentials')).trim(), 'INVENTED');
  assert.match(await run(engine, 'shop-dev', 'touch /root/.aws/x 2>&1 || true'), /Read-only/);
  await picture('has-both');
  say('the container that runs has the folder at once, and can only read it');

  const told = JSON.stringify([await engine.docker.containers.inspect('shop-dev'), await engine.cauldron.environments.list(), await engine.cauldron.logins.list()]);
  assert.ok(!told.includes(TOKEN), 'the engine tells the token');
  assert.ok(!(await access.evaluate(() => document.body.innerText)).includes(TOKEN), 'the page shows the token');
  say('nothing that the engine says has the token in it');
}

async function staysAfterAReload(): Promise<void> {
  await page.reload();
  await inTerminal('cat /root/.aws/credentials; echo "[$GH_TOKEN]"', `INVENTED\n[${TOKEN}]`);
  assert.equal(await (await front()).$(WINDOW), null);
  assert.deepEqual(await states(), ['GITHUB_TOKEN allowed', '~/.aws allowed']);
  const access = await showAccess().then(() => viewOf('access'));
  await text(access, 'GITHUB_TOKEN');
  assert.ok(!(await access.evaluate(() => document.body.innerText)).includes('Optional'));
  await picture('after-a-reload');
  say('after a reload, both are still there');
}

async function states(): Promise<string[]> {
  const { cauldron } = await engineOf(page);
  const [shop] = await cauldron.environments.list();
  return (shop!.needs ?? []).map(({ name, state }) => `${name} ${state}`);
}

/** The project is in a frame of the page, and its windows are too. */
async function front(): Promise<Frame> {
  return (await inFront(page)).view;
}
async function textOf(selector: string): Promise<string> {
  return (await inFront(page)).text(selector);
}
async function answer(label: string): Promise<void> {
  const button = await until(`the button "${label}"`, async () => (await front()).$(`${WINDOW} ::-p-aria([name="${label}"][role="button"])`), 10_000);
  await button.click();
}

async function showAccess(): Promise<void> {
  await (await inFront(page)).command('cauldron.show', { view: 'access', params: { project: 'shop' } });
}

/** In a terminal that begins now. */
async function inTerminal(command: string, answer: string): Promise<void> {
  const project = await inFront(page);
  await until('a prompt', async () => /[$#] ?$/m.test(await project.terminal()), 60_000);
  await project.command('workbench.action.terminal.new');
  await sleep(3000);
  await project.typeInTerminal(`clear; ${command}\r`);
  await until(answer, async () => (await project.terminal()).includes(answer), 30_000);
}
