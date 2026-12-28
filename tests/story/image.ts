// Somebody only wants to run something: from an empty Cauldron to a database that answers a query, and to a web
// server that opens with a click. They type two names, and nothing else. Then they want to look into Alpine.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/image.ts --out FOLDER
//   CAULDRON_CHROME="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" node tests/story/image.ts
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'image') } } });
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let code = 0;
try {
  await runsADatabase();
  await opensAWebServer();
  await comesBack();
  await opensAShell();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

/** It wants a password, and gets one that is made up. */
async function runsADatabase(): Promise<void> {
  const list = await viewOf('containers');
  await list.waitForSelector('[role="combobox"]:focus', { timeout: 30_000 });
  await picture('first-page');
  await page.keyboard.type('postgres');
  await text(list, 'localhost:5432');
  say(`says what it will do: ${await list.$eval('[role="option"]', (line) => (line as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | '))}`);
  await picture('typed');
  const before = performance.now();
  await page.keyboard.press('Enter');
  await until('the row', () => row(list, 'postgres'), 10_000);
  say(`its row is there ${since(before)} after Enter`);
  await sleep(1500);
  await picture('loads');
  await list.waitForSelector('input[aria-label="POSTGRES_PASSWORD"]:focus', { timeout: 240_000 });
  say(`asks for the password ${since(before)} after Enter`);
  await picture('asks');
  const password = await list.$eval('input[aria-label="POSTGRES_PASSWORD"]', (field) => (field as HTMLInputElement).value);
  await page.keyboard.press('Enter');
  await until('the row to run', async () => (await row(list, 'postgres')).includes('running for'), 60_000);
  await text(list, 'Volume');
  await sleep(1500);
  await picture('runs');
  const engine = await engineOf(page);
  // Over the network, because Postgres asks for no password on its own socket.
  const query = (password: string) => run(engine, 'postgres', `PGPASSWORD=${password} psql -h "$(hostname -i)" -U postgres -Atc 'select 6 * 7'`);
  const answer = await until('the answer to a query', () => query(password), 90_000);
  if (answer.trim() !== '42') throw new Error(`The query gave ${answer}`);
  say(`answers a query ${since(before)} after the first Enter`);
  const isOpen = await query('wrong').then(() => true, () => false);
  if (isOpen) throw new Error('It takes any password');
}

async function opensAWebServer(): Promise<void> {
  const list = await viewOf('containers');
  await (await list.waitForSelector('[role="combobox"]'))!.click();
  await page.keyboard.type('nginx');
  await text(list, 'localhost:8080');
  const before = performance.now();
  await page.keyboard.press('Enter');
  const link = await list.waitForSelector('::-p-aria([name="localhost:8080"][role="button"])', { visible: true, timeout: 180_000 });
  say(`nginx is unfolded ${since(before)} after Enter`);
  await link!.click();
  await until('the page of nginx', async () => {
    for (const frame of page.frames()) if (await frame.evaluate(() => document.body?.innerText.includes('Welcome to nginx!')).catch(() => false)) return true;
    return false;
  }, 60_000);
  say('a click shows its page');
  await sleep(500);
  await picture('nginx');
}

/** Nobody has stopped them, so they run after a reload as well. */
async function comesBack(): Promise<void> {
  await page.reload();
  const before = performance.now();
  const list = await viewOf('containers', 'postgres');
  await until('both to run', async () => /running for/.test(await row(list, 'postgres')) && /running for/.test(await row(list, 'nginx')), 60_000);
  say(`both run again ${since(before)} after a reload`);
  await picture('reloaded');
}

/** An image without a port is something to type into. */
async function opensAShell(): Promise<void> {
  const list = await viewOf('containers');
  await (await list.waitForSelector('[role="combobox"]'))!.click();
  await page.keyboard.type('alpine');
  await text(list, 'in a terminal');
  const before = performance.now();
  await page.keyboard.press('Enter');
  await until('its prompt', async () => /^\/ # *$/m.test(await editor.terminal()), 60_000);
  await editor.typeInTerminal('cat /etc/alpine-release\r');
  await until('its answer', async () => /^3\.\d+\.\d+/m.test(await editor.terminal()), 10_000);
  say(`a shell in alpine answers ${since(before)} after Enter`);
  await picture('shell');
}

function since(before: number): string {
  return `${((performance.now() - before) / 1000).toFixed(1)} s`;
}

function text(frame: Frame, wanted: string): Promise<unknown> {
  return until(wanted, () => frame.evaluate((wanted: string) => document.body.innerText.includes(wanted), wanted), 60_000);
}

function row(frame: Frame, name: string): Promise<string> {
  return frame.$$eval('[data-row]', (all, name) => all.map((row) => (row as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')).find((text) => text.startsWith(name)) ?? '', name);
}

/** A view of ours that somebody can see, in whichever frame it is. */
async function viewOf(name: string, text = ''): Promise<Frame> {
  const found = await until(`the view ${name}`, async () => {
    for (const frame of page.frames()) {
      if (await frame.evaluate((name: string, text: string) => document.body?.dataset.view === name && document.body.innerText.includes(text), name, text).catch(() => false)) return frame;
    }
    return undefined;
  }, 90_000);
  return found as Frame;
}
