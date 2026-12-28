// The browser can delete everything on a full disk, until it has promised not to. The page says so, and a bookmark that
// somebody makes then is enough.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/bookmark.ts [--out FOLDER]        CAULDRON_CHROME chooses another browser
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start } from './containers.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'bookmark') } } });
mkdirSync(options.out, { recursive: true });
const began = performance.now();
const say = (text: string) => console.log(`${((performance.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 900 });
let code = 0;
try {
  const engine = await until('the engine', () => engineOf(page).catch(() => undefined), 60_000);
  const isKept = async () => (await engine.cauldron.machine()).space?.isKept;
  const asks = () => page.$$eval('.statusbar-item', (all: Element[]) => all.some((item) => item.textContent!.includes('Bookmark this page') && item.getBoundingClientRect().width > 0));
  await start(engine, 'worker', { Image: 'alpine:3.20', Cmd: ['sleep', '100000'] });
  await until('the space', async () => (await isKept()) !== undefined, 60_000);
  if (await isKept()) throw new Error('The browser has promised it without a reason');
  await run(engine, 'worker', 'head -c 300000000 /dev/urandom > /work && sync');
  await until('the page to ask for a bookmark', asks, 60_000);
  await page.screenshot({ path: join(options.out, '1-asks.png') });
  // Somebody works there, so nothing may cover it.
  if (await page.$('.notifications-toasts.visible')) throw new Error('A message covers the page');
  say('the page asks for a bookmark, in the status bar');
  const bookmarks = await page.browser().newPage();
  await bookmarks.goto('chrome://bookmarks/');
  await bookmarks.evaluate((url: string) => {
    const { chrome } = globalThis as unknown as { chrome: { bookmarks: { create(bookmark: object, done: () => void): void } } };
    return new Promise<void>((resolve) => chrome.bookmarks.create({ parentId: '1', title: 'Cauldron', url }, resolve));
  }, page.url());
  await bookmarks.close();
  await page.bringToFront();
  say('somebody has made a bookmark');
  await until('the promise', isKept, 60_000);
  await until('the page to be content', async () => !(await asks()), 60_000);
  await page.screenshot({ path: join(options.out, '2-content.png') });
  say('the browser has promised it, and the page does not ask any more');
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await page.screenshot({ path: join(options.out, 'failed.png') }).catch(() => {});
}
await editor.close();
process.exit(code);
