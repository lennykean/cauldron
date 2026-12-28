// Somebody comes back and clicks on their project as soon as they see it. While the engine starts everything again, no
// row may move by itself: one that slides away between looking and pressing makes a click on something else.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/still.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { ElementHandle, Frame, Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, start } from './containers.ts';
import { inFront } from './story.ts';
import { viewOf } from './views.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'still') } } });
mkdirSync(options.out, { recursive: true });

const PROJECT = 'reading-list';
const OTHERS = ['alone', 'zoo'];
/** With and without room for everything beside the field at the top. */
const WIDTHS = [1400, 1000, 1700, 1250];
/** How long somebody looks at the page. By then, everything runs again and has been measured. */
const LOOKS_FOR = 12_000;

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

/** Notes in each frame where the rows are, whenever one has moved. */
function watch(): void {
  const places: string[] = [];
  Object.assign(globalThis, { places });
  setInterval(() => {
    const rows = [...document.querySelectorAll('[role=treegrid] [data-row]')];
    const place = rows.map((row) => `${(row as HTMLElement).dataset.row} at ${Math.round(row.getBoundingClientRect().y)}`).join(', ');
    if (place && place !== places.at(-1)) places.push(place);
  }, 10);
}

const editor = await openPage({ address: '', prepare: (page: Page) => page.evaluateOnNewDocument(watch) });
let page = editor.page;
let code = 0;
try {
  await hasSomething();
  for (const width of WIDTHS) await looks(width);
  await clicksFromTheTerminal();
  await clicksAtOnce();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function hasSomething(): Promise<void> {
  const list = await viewOf(page, 'containers');
  const template = await until('the first page', () => list.$('aria/Python and Node.js'), 60_000);
  await template.click();
  await page.keyboard.type('Reading List');
  await sleep(300);
  await page.keyboard.press('Enter');
  const engine = await engineOf(page);
  await until('the container of the project', async () => (await engine.docker.containers.list()).some(({ Names }) => Names?.includes(`/${PROJECT}-dev`)), 240_000);
  for (const name of OTHERS) await start(engine, name, { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'], HostConfig: { RestartPolicy: { Name: 'unless-stopped' } } });
  say('a project and two containers run');
}

async function comesBack(width: number): Promise<Frame> {
  const blank = await editor.browser.newPage();
  await page.close();
  await sleep(2000);
  ({ page } = await editor.openWindow());
  await page.setViewport({ width, height: 800 });
  void blank.close();
  return viewOf(page, 'containers');
}

async function looks(width: number): Promise<void> {
  const list = await comesBack(width);
  await until('the rows', () => list.$(`[data-row="${PROJECT}"]`), 90_000);
  await sleep(LOOKS_FOR);
  const places = await list.evaluate(() => (globalThis as unknown as { places: string[] }).places);
  await page.screenshot({ path: join(options.out, `${width}.png`) });
  if (places.length !== 1) throw new Error(`At a width of ${width}, the rows have moved:\n${places.join('\n')}`);
  say(`at a width of ${width}, no row moved: ${places[0]}`);
}

/** Somebody types in the terminal, and then stops one container far down in the list. That one has to stop, and no other. */
async function clicksFromTheTerminal(): Promise<void> {
  const list = await comesBack(WIDTHS[0]!);
  const engine = await engineOf(page);
  for (let i = 10; i < 24; i++) await start(engine, `worker-${i}`, { Image: 'alpine:3.20.5', Cmd: ['sleep', '100000'], HostConfig: { Init: true } });
  const { command, terminal, typeInTerminal } = await inFront(page);
  await command('workbench.action.terminal.new');
  for (const name of ['worker-13', 'worker-11']) {
    const stop = (await until(name, () => list.$(`[data-row="/${name}"] [aria-label="Stop"]`), 30_000)) as ElementHandle<Element>;
    await stop.evaluate((button) => button.scrollIntoView({ block: 'center' }));
    await typeInTerminal(`echo ${name}\r`);
    await until('the terminal to answer', async () => (await terminal()).split(name).length > 2, 30_000);
    const topOf = () => list.$eval('[class*=page]', (page) => page.scrollTop);
    const top = await topOf();
    if (top < 60) throw new Error(`The list is not longer than the page: ${top}`);
    const { x, y, width, height } = (await stop.boundingBox())!;
    await page.mouse.click(x + width / 2, y + height / 2, { delay: 80 });
    if ((await topOf()) !== top) throw new Error(`The list was at ${top}, and is at ${await topOf()} after the click`);
    await page.screenshot({ path: join(options.out, `${name}.png`) });
    await until(`${name} to stop`, async () => (await engine.docker.containers.inspect(name)).State.Status === 'exited', 15_000);
  }
  const off = (await engine.docker.containers.list({ all: true })).filter(({ State }) => State !== 'running').map(({ Names }) => Names?.[0]);
  if (off.length !== 2) throw new Error(`These are off: ${off.join(', ')}`);
  say('a click after typing in the terminal stops the container that it is on, two of two, and the list stays where it is');
}

async function clicksAtOnce(): Promise<void> {
  const list = await comesBack(WIDTHS[0]!);
  const row = (await until('the project', () => list.$(`[data-row="${PROJECT}"]`), 90_000)) as ElementHandle<Element>;
  const { x, y, height } = (await row.boundingBox())!;
  // As long as a hand needs to press where the eye has seen it.
  await sleep(250);
  await page.mouse.click(x + 90, y + height / 2);
  await until('the project to open', () => page.$('iframe.place.shown'), 60_000);
  say('a click on the project as soon as it is there opens it');
}
