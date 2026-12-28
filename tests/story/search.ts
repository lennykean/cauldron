// Somebody has the name of an image from memory, and it does not exist. Cauldron says so and offers others. Then they
// look for one on Docker Hub, run it, and at the end stop and remove everything at once. It needs the internet.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/search.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'search') } } });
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
  await readsWords();
  await offersAnother();
  await findsOne();
  await doesItWithAll();
  await searchesInATerminal();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

/** Nothing that somebody types by mistake makes a project, and a command keeps its last quote. */
async function readsWords(): Promise<void> {
  const list = await viewOf('containers');
  const offers = () => list.$$eval('[role="option"]', (all) => all.map((one) => (one as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')));
  const type = async (text: string, wanted: RegExp) => {
    // The list has another field than the first page.
    await (await list.waitForSelector('[role="combobox"]', { timeout: 30_000 }))!.click({ count: 3 });
    await page.keyboard.type(text);
    const before = performance.now();
    await until(`${wanted} for ${text}`, async () => wanted.test((await offers())[0] ?? ''), 30_000);
    say(`${text}: ${since(before)} after the last key: ${(await offers()).join(' / ')}`);
  };
  await type('ngnixx', /^Run nginx .*Docker Hub has no ngnixx/);
  await picture('typing-mistake');
  await type(`docker run --name words alpine sh -c 'echo one; exit 3'`, /^Run alpine as words/);
  await page.keyboard.press('Enter');
  await until('the command to end with 3', async () => /3/.test((await row(list, 'words')).replace(/^words/, '')), 90_000);
  say(`the whole command has run: ${await row(list, 'words')}`);
  await type('uptime kuma', /^Search Docker Hub for uptime kuma/);
  await until('what the search finds', async () => (await offers()).some((offer) => offer.startsWith('Run louislam/uptime-kuma')), 30_000);
  await picture('two-words');
  await (await button(list, 'Run…')).click();
  const search = await viewOf('run');
  await button(search, 'Run louislam/uptime-kuma');
  say('Run… takes the words along');
  await editor.command('workbench.action.closeActiveEditor').catch(() => {});
}

/** The tag is there, so that nobody takes it for a project on GitHub. */
async function offersAnother(): Promise<void> {
  const list = await viewOf('containers');
  // The button that opened the other view has the focus again. The first letter goes into the field all the same.
  await until('the keyboard to be back in the list', () => list.evaluate(() => document.hasFocus()), 30_000);
  await page.keyboard.type('acme-tools/nginx:latest');
  await until('the letters in the field', () => list.$eval('[role="combobox"]', (field) => (field as HTMLInputElement).value === 'acme-tools/nginx:latest'), 5000);
  const before = performance.now();
  await page.keyboard.press('Enter');
  await has(list, 'Docker Hub has no image');
  say(`says that it is not there ${since(before)} after Enter: ${await list.evaluate(() => document.body.innerText.split('\n').find((line) => line.includes('Docker Hub has no image')))}`);
  await button(list, 'Run nginx');
  say(`offers others ${since(before)} after Enter: ${(await names(list)).filter((name) => /^(Run .|Search Docker)/.test(name)).join(', ')}`);
  await picture('no-such-image');
  await (await button(list, 'Run nginx')).click();
  await until('nginx to run', async () => runs(list, 'nginx'), 120_000);
  if (await row(list, 'nginx-2')) throw new Error('The failed one is still there');
  if (await list.evaluate(() => document.body.innerText.includes('Docker Hub has no image'))) throw new Error('The failed row is still there');
  say(`the other one runs in its place ${since(before)} after the first Enter`);
}

async function findsOne(): Promise<void> {
  const list = await viewOf('containers');
  await (await list.waitForSelector('[role="combobox"]'))!.click();
  await page.keyboard.type('whoami');
  await (await until('the search', () => list.waitForSelector('::-p-xpath(//*[@role="option"][contains(., "Search Docker Hub")])', { timeout: 10_000 })))!.click();
  const search = await viewOf('run');
  const before = performance.now();
  await button(search, 'Run traefik/whoami');
  say(`Docker Hub has ${await search.$$eval('button[data-name]', (all) => all.length)} for whoami, ${since(before)} after the click: ${(await search.$$eval('button[data-name]', (all) => all.slice(0, 4).map((one) => (one as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | '))))}`);
  await picture('search');
  await (await button(search, 'Run traefik/whoami')).click();
  const back = await viewOf('containers', 'whoami');
  await until('it to run', async () => runs(back, 'whoami'), 120_000);
  say('traefik/whoami runs');
}

async function doesItWithAll(): Promise<void> {
  const list = await viewOf('containers');
  for (const name of ['nginx', 'whoami']) await (await list.waitForSelector(`input[aria-label="Select ${name}"]`))!.click();
  await sleep(300);
  await picture('ticked');
  await (await button(list, 'Stop')).click();
  const before = performance.now();
  await until('both to stop', async () => [await row(list, 'nginx'), await row(list, 'whoami')].every((text) => /stopped/.test(text)), 30_000);
  say(`both have stopped ${since(before)} after one click`);
  for (const name of ['nginx', 'whoami']) await (await list.waitForSelector(`input[aria-label="Select ${name}"]`))!.click();
  await (await button(list, 'Remove…')).click();
  await sleep(1000);
  await picture('remove');
  await (await list.waitForSelector('[role="alertdialog"] button', { timeout: 1500 }).catch(() => null))?.click();
  await until('both to be gone', async () => !(await row(list, 'nginx')) && !(await row(list, 'whoami')), 30_000);
  say('both are gone');
}

async function searchesInATerminal(): Promise<void> {
  await editor.command('cauldron.newTerminal');
  await until('the prompt', async () => /[#$] *$/m.test(await editor.terminal()), 60_000);
  await editor.typeInTerminal("docker search --limit 5 --filter is-official=true --format '{{.Name}} {{.IsOfficial}}' nginx\r");
  await until('the answer', async () => /^nginx \S+$/m.test(await editor.terminal()), 20_000);
  say(`docker search finds the official nginx: ${(await editor.terminal()).split('\n').filter(Boolean).slice(-3).join(' | ')}`);
}

function since(before: number): string {
  return `${((performance.now() - before) / 1000).toFixed(1)} s`;
}

function has(frame: Frame, wanted: string): Promise<unknown> {
  return until(wanted, () => frame.evaluate((wanted: string) => document.body.innerText.includes(wanted), wanted), 60_000);
}

async function button(frame: Frame, name: string) {
  return (await frame.waitForSelector(`::-p-aria([name="${name}"][role="button"])`, { visible: true, timeout: 30_000 }))!;
}

function names(frame: Frame): Promise<string[]> {
  return frame.$$eval('button', (all) => all.map((one) => one.innerText.trim()).filter(Boolean));
}

/** Also if the buttons of a chosen row cover that. */
function runs(frame: Frame, name: string): Promise<boolean> {
  return frame.$$eval('[data-row]', (all, name) => all.some((row) => (row as HTMLElement).innerText.trim().split(/\s/)[0] === name && row.textContent!.includes('running for')), name);
}

function row(frame: Frame, name: string): Promise<string> {
  return frame.$$eval('[data-row]', (all, name) => all.map((row) => (row as HTMLElement).innerText.trim().replace(/\s*\n\s*/g, ' | ')).find((text) => text.split(' ')[0] === name) ?? '', name);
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
