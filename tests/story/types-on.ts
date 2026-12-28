// Somebody types a word, looks at another place with Back and Forward, comes back, and types on without a click: in the
// search of a project, in the list, and in a form. The last two are views, which are pages of their own.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/types-on.ts --out FOLDER [--page FOLDER]
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { ElementHandle } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';
import { inFront } from './story.ts';
import { viewOf } from './views.ts';

const { values: options } = parseArgs({ options: { page: { type: 'string' }, out: { type: 'string', default: join(cacheFolder, 'story', 'types-on') } } });
mkdirSync(options.out, { recursive: true });

/** Where somebody types, and whether that is in the project. */
const PLACES = { 'the search': true, 'the list': false, 'a form': false };
type Name = keyof typeof PLACES;

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const { page, close } = await openPage({ address: '', ...(options.page && { folder: options.page }) });
let code = 0;
try {
  await page.bringToFront();
  const list = await viewOf(page, 'containers', 'Node.js');
  await (await list.waitForSelector('::-p-aria([name="Node.js"][role="button"])', { timeout: 30_000 }))!.click();
  await page.keyboard.type('shelf');
  await page.keyboard.press('Enter');
  await until('the project', () => isInProject(), 60_000);
  const { terminal } = await inFront(page);
  await until('the prompt', async () => /[#$] *$/.test(await terminal()), 120_000);
  for (const name of Object.keys(PLACES) as Name[]) await typesOn(name);
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await Promise.race([close(), sleep(20_000)]);
process.exit(code);

async function typesOn(name: Name): Promise<void> {
  if (isInProject() !== PLACES[name]) await toTheOther();
  const field = await fieldIn(name);
  await field.click({ count: 3 });
  await page.keyboard.type('one', { delay: 25 });
  await toTheOther();
  await sleep(700);
  await toTheOther();
  await sleep(300);
  await page.keyboard.type('two', { delay: 25 });
  await sleep(500);
  const text = await field.evaluate((input) => (input as HTMLInputElement).value);
  say(`${name} has "${text}"`);
  if (text !== 'onetwo') throw new Error(`In ${name}, only "${text}" has arrived`);
}

async function fieldIn(name: Name): Promise<ElementHandle<Element>> {
  const { view, command } = await inFront(page);
  if (name === 'the search') {
    await command('workbench.action.findInFiles');
    return (await view.waitForSelector('.search-view .search-widget textarea'))!;
  }
  if (name === 'the list') return (await (await viewOf(page, 'containers')).waitForSelector('input'))!;
  await command('cauldron.show', { view: 'run', params: { image: 'nginx:alpine' } });
  return (await (await viewOf(page, 'run')).waitForSelector('::-p-aria([name="Name"][role="textbox"])'))!;
}

function isInProject(): boolean {
  return new URL(page.url()).searchParams.has('project');
}

async function toTheOther(): Promise<void> {
  const was = isInProject();
  if (was) await page.goBack();
  else await page.goForward();
  await until('the other place', () => isInProject() !== was);
}
