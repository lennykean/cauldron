// Somebody opens a new project, sees the prompt, and types: with a click into the terminal, and without one. Every
// letter has to arrive.
//
// Start a fresh browser for each project.
// Use the tab it opens on startup.
// Do not bring it to the front. Doing so can hide the loss of the first keystrokes.
//
// Run it on a Mac. Chrome without a window on Linux lost nothing on such a page either.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/first-letters.ts --out FOLDER [--rounds 3] [--page FOLDER]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Frame, Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';
import { inFront } from './story.ts';
import { viewOf } from './views.ts';

const { values: options } = parseArgs({
  options: {
    rounds: { type: 'string', default: '3' },
    page: { type: 'string' },
    out: { type: 'string', default: join(cacheFolder, 'story', 'first-letters') },
  },
});
mkdirSync(options.out, { recursive: true });
/** As fast as somebody who knows the command, in ms for each letter. */
const PACE = 25;
const COMMAND = 'echo abcdefghijklmnopqrstuvwxyz';

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
let lost = 0;
for (let round = 0; round < Number(options.rounds); round++) {
  for (const clicks of [true, false]) {
    const editor = await openPage({ address: '', ...(options.page && { folder: options.page }) });
    let { page } = editor;
    try {
      page = await ownTab(page);
      if (!(await arrives(page, clicks, `${round}-${clicks ? 'click' : 'keys'}`))) lost++;
    } catch (error) {
      lost++;
      say(`FAILED: ${error instanceof Error ? error.stack : error}`);
      await page.screenshot({ path: join(options.out, `failed-${round}.png`) }).catch(() => {});
    }
    await Promise.race([editor.close(), sleep(20_000)]);
  }
}
say(lost ? `FAILED: ${lost} of ${Number(options.rounds) * 2} times, letters were lost` : 'every letter has arrived');
process.exit(lost ? 1 : 0);

async function arrives(page: Page, clicks: boolean, name: string): Promise<boolean> {
  const list = await viewOf(page, 'containers', 'Node.js');
  // For frames that come later, and for those that are there.
  await page.evaluateOnNewDocument(noteFocus);
  for (const frame of [page.mainFrame(), list]) await frame.evaluate(noteFocus);
  await (await list.waitForSelector('::-p-aria([name="Node.js"][role="button"])', { timeout: 30_000 }))!.click();
  await page.keyboard.type('shelf', { delay: PACE });
  await page.keyboard.press('Enter');
  const look = async (when: string) => {
    await sleep(400);
    await page.screenshot({ path: join(options.out, `${name}-${when}.png`) });
  };
  await look('opening');
  await until('the project', () => new URL(page.url()).searchParams.get('project') === 'shelf', 60_000);
  const { view, terminal } = await inFront(page);
  await until('the prompt', async () => /[#$] *$/.test(await terminal()), 120_000);
  await look('prompt');
  await sleep(1000);
  const began = Date.now();
  if (clicks) await (await view.$('.terminal-wrapper.active .xterm-screen'))!.click();
  await page.keyboard.type(COMMAND, { delay: PACE });
  await sleep(800);
  const line = (await terminal()).split('\n').at(-1)!;
  const isThere = line.includes(COMMAND);
  say(`${isThere ? 'all letters are there' : `LOST: ${JSON.stringify(line)}`}, ${clicks ? 'after a click' : 'without a click'}`);
  writeFileSync(join(options.out, `${name}${isThere ? '' : '-LOST'}.log`), await focusOf(page, view, began));
  return isThere;
}

/** The tab that the browser has opened by itself, with the same page, and with the size of its window. */
async function ownTab(opened: Page): Promise<Page> {
  const address = opened.url();
  const page = (await opened.browser().pages()).find((it) => it !== opened)!;
  await page.evaluateOnNewDocument(drawTerminalsAsText);
  await opened.close();
  await page.goto(address);
  await page.setViewport(null);
  return page;
}

/** Runs in the page. As in the harness, which does this for the tabs that it opens. */
function drawTerminalsAsText(): void {
  if (location.pathname.includes('/webview/')) return;
  const { getContext } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...options: unknown[]) {
    return kind.startsWith('webgl') ? null : Reflect.apply(getContext, this, [kind, ...options]);
  } as typeof getContext;
}

/** Runs in the page. Which element gets the keys, and when that changes. */
function noteFocus(): void {
  const all = globalThis as { focusLog?: [number, string][] };
  if (all.focusLog) return;
  const log: [number, string][] = (all.focusLog = []);
  const name = (it: unknown) => (it instanceof Element ? `${it.tagName}.${it.classList[0] ?? ''}` : it === window ? 'window' : 'document');
  const note = (text: string) => log.length < 5000 && log.push([performance.timeOrigin + performance.now(), text]);
  for (const type of ['focus', 'blur']) addEventListener(type, ({ target }) => note(`${type} ${name(target)}, active: ${name(document.activeElement)}`), true);
  addEventListener('keydown', ({ target }) => note(`key on ${name(target)}`), true);
}

/** In ms from the moment when the prompt was there. */
async function focusOf(page: Page, project: Frame, began: number): Promise<string> {
  const lines: [number, string][] = [];
  for (const frame of page.frames()) {
    const where = frame === page.mainFrame() ? 'Cauldron' : frame === project ? 'project' : 'a view';
    const log = await Promise.race([frame.evaluate(() => (globalThis as { focusLog?: [number, string][] }).focusLog ?? []).catch(() => []), sleep(1000).then(() => [])]);
    for (const [time, text] of log) lines.push([time, `${where}: ${text}`]);
  }
  return lines.sort(([a], [b]) => a - b).map(([time, text]) => `${(time - began).toFixed(0).padStart(6)}  ${text}`).join('\n');
}
