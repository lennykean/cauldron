// Somebody stops a dev environment with a program, a lot of memory and an unsaved file in it. The question says so, the file
// is saved, and then nothing of it is left: no program in the machine, no terminal, no worker in the page. Nothing brings
// it back but Start: not a reload, not a terminal, not its address, and not the next start of the engine.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/ending.ts --out FOLDER
//   CAULDRON_CHROME="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" node tests/story/ending.ts
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, finished, run, start, type Engine } from './containers.ts';
import { listOn } from './list.ts';
import { footprint } from './memory.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'ending') } } });
mkdirSync(options.out, { recursive: true });
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const home = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { browser } = home;
const list = listOn(home.page);
await home.page.setViewport({ width: 1385, height: 800 });

type Window = typeof home;
let shop: Window;
let engine: Engine = await engineOf(home.page);
/** Of the machine without the project. */
let alone = 0;
let pictures = 0;
const picture = (window: Window, name: string) => window.page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });

const project = async () => (await engine.cauldron.environments.list()).find(({ name }) => name === 'shop')!;
const sideBar = (window: Window): Promise<string> => window.text('.part.sidebar');
const isOff = (window: Window) => until('the window to be off', async () => /Stopped\./.test(await sideBar(window)), 60_000);
const isOn = (window: Window) => until('the files', async () => /README\.md/.test(await sideBar(window)), 60_000);
const hasPrompt = (window: Window) => until('its shell', async () => /[#$] *$/m.test(await window.terminal()), 60_000);
/** How many programs and threads the whole machine has, also those of the kernel. Each container can read that. */
const programs = async () => Number(/\/(\d+) /.exec(await run(engine, 'watcher', 'cat /proc/loadavg'))![1]);
/** What `docker top` shows. A container that is off has none. */
const inside = async (): Promise<string[]> => (await engine.docker.containers.top('shop-dev')).Processes.map((columns) => columns.at(-1)!);
/** Of all pages together, in megabytes. */
async function memory(): Promise<number> {
  const session = await browser.target().createCDPSession();
  const { processInfo } = await session.send('SystemInfo.getProcessInfo');
  await session.detach();
  const sizes = await Promise.all(processInfo.filter(({ type }: { type: string }) => type === 'renderer').map(({ id }: { id: number }) => footprint(id)));
  return sizes.reduce((sum, size) => sum + size, 0);
}
/** What runs next to the window: extensions, and languages. */
const workers = (window: Window): number => window.page.workers().length;

async function staysOff(after: string): Promise<void> {
  await sleep(4000);
  const { state, off } = await project();
  assert.equal(state, 'exited', after);
  assert.ok(off, after);
  await assert.rejects(inside(), after);
  say(`still off after ${after}, with ${await programs()} programs in the machine`);
}

let code = 0;
try {
  await makeIt();
  await stopIt();
  await tryToWakeIt();
  await startIt();
  await nextEngine();
  say('ok');
} catch (error) {
  code = 1;
  console.error(error);
  await picture(home, 'failed').catch(() => {});
  if (shop!) await picture(shop, 'failed-window').catch(() => {});
  console.error(home.log.slice(-20).join('\n'));
} finally {
  await home.close();
}
process.exit(code);

async function makeIt(): Promise<void> {
  await start(engine, 'watcher', { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'] });
  await sleep(2000);
  alone = await programs();
  await finished(engine.cauldron.environments.create({ name: 'shop', from: { image: 'alpine:3.20.5' } }) as never);
  const { volume } = await project();
  await engine.cauldron.files.write({ volume: volume! }, '/README.md', new TextEncoder().encode('# Shop\n'));
  await engine.cauldron.files.write({ volume: volume! }, '/main.ts', new TextEncoder().encode('export const price: number = 4;\n'));
  shop = await home.openWindow('?project=shop');
  await shop.page.setViewport({ width: 1385, height: 800 });
  await isOn(shop);
  await hasPrompt(shop);
  assert.match(await shop.text('.terminal-tabs-entry, .single-terminal-tab'), /shop-dev/, 'the terminal has the name of its container');
  assert.match(await shop.text('.part.sidebar .pane-header'), /in shop-dev/i, 'the explorer says where the files are');
  await picture(shop, 'open');
  say('the project is open, and says that it is in shop-dev');
}

async function stopIt(): Promise<void> {
  const before = { memory: await memory(), workers: workers(shop) };
  // It reads 200 MB that nobody can compress, and then waits for ever for somebody who takes them.
  await shop.typeInTerminal('dd if=/dev/urandom bs=200M count=1 iflag=fullblock | sleep 7777\r');
  // `docker stats` does not count this memory, so ask the pages.
  await until('the program to have its memory', async () => (await memory()) > before.memory + 150, 60_000);
  const running = await programs();
  say(`${alone} programs in the machine without the project, ${running} with it, of which it has ${(await inside()).length}`);

  // TypeScript has a worker of its own in the page.
  for (const file of ['main.ts', 'README.md']) {
    const row = await until(file, async () => {
      for (const row of await shop.page.$$('.explorer-folders-view .monaco-list-row')) if ((await row.evaluate((row: Element) => row.textContent))?.includes(file)) return row;
    });
    await (row as { click(options: object): Promise<void> }).click({ count: 2 });
    await until(`the tab ${file}`, async () => (await shop.tabs()).includes(file));
    if (file === 'main.ts') await until('the worker of TypeScript', () => workers(shop) > before.workers, 30_000).catch(() => say('no worker of TypeScript'));
  }
  say(`${before.workers} workers before a file, ${workers(shop)} now`);
  await until('its text', async () => (await shop.text('.view-lines')).includes('Shop'));
  await shop.page.click('.view-lines');
  await shop.page.keyboard.type('kept ');
  await until('it to be unsaved', () => shop.page.$('.tab.dirty'));

  await sleep(5000);
  const busy = await memory();
  await home.page.bringToFront();
  const view = await list.viewOf('containers');
  await list.press(view, 'Stop shop');
  await view.waitForSelector('[role=alertdialog][aria-label="Stop shop"]', { visible: true });
  const question = await view.evaluate(() => (document.querySelector('[role=alertdialog]') as HTMLElement).innerText);
  assert.equal(question.split('\n')[0], 'Stop shop');
  for (const part of ['Running', 'sleep 7777', 'Unsaved', 'README.md']) assert.ok(question.includes(part), `${part} in ${question}`);
  await picture(home, 'question');
  const pressed = performance.now();
  await list.press(view, 'Save and Stop');
  await until('it to be off', async () => (await project()).off, 60_000);
  say(`off ${Math.round(performance.now() - pressed)} ms after the click`);
  assert.match(new TextDecoder().decode(await engine.cauldron.files.read({ volume: (await project()).volume! }, '/README.md')), /kept/);
  await assert.rejects(inside(), 'no program of it is left');
  await picture(home, 'list');

  await shop.page.bringToFront();
  await isOff(shop);
  assert.equal(await shop.page.$('.terminal-wrapper'), null, 'no terminal');
  await sleep(5000);
  await picture(shop, 'off');
  const left = await programs();
  say(`${left} programs in the machine`);
  assert.ok(left <= alone + 2, 'the machine is as before the project');
  assert.equal(workers(shop), before.workers, 'no worker of a language is left');
  // The browser throws the old window away when it likes.
  let after = await memory();
  for (let i = 0; i < 12 && after > before.memory; i++) {
    await sleep(5000);
    after = await memory();
  }
  say(`pages: ${before.memory} MB with the project open, ${busy} MB with the program and TypeScript, ${after} MB after the stop`);
  if (busy) assert.ok(after < busy - 300, 'its memory is back');
}

async function tryToWakeIt(): Promise<void> {
  await shop.command('workbench.action.terminal.new').catch(() => {});
  await staysOff('a new terminal');
  await shop.reload();
  await isOff(shop);
  await staysOff('a reload');
  const other = await home.openWindow('?project=shop');
  await isOff(other);
  await staysOff('its address in another tab');
  await other.page.close();
}

async function startIt(): Promise<void> {
  await shop.page.bringToFront();
  await shop.page.click('.part.sidebar .monaco-button');
  await isOn(shop);
  await hasPrompt(shop);
  await picture(shop, 'again');
  assert.equal(await shop.page.$('.tab.dirty'), null, 'everything is saved');
  say('Start brings back its files, and a new shell');
}

/** The first page has the engine. So it is a new one after a reload, and what was off stays off. */
async function nextEngine(): Promise<void> {
  await run(engine, 'shop-dev', 'docker run --detach --name side alpine:3.20.5 sleep 100000 2>&1');
  await engine.docker.containers.stop('shop-dev', { timeout: 0 });
  await isOff(shop);
  await picture(shop, 'others-run');
  await home.page.bringToFront();
  const view = await list.viewOf('containers');
  await list.text(view, 'editor off, 1 running');
  await picture(home, 'editor-off');
  say('docker stop ends only the editor, and the list says that the other one runs');
  await home.reload();
  engine = await engineOf(home.page);
  await until('the next engine', () => engine.docker.containers.start('watcher').then(() => true, () => false), 60_000);
  await staysOff('the next start of the engine');
  await shop.page.bringToFront();
  await isOff(shop);
}
