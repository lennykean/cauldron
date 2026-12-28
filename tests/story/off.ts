// Containers of a project that are ready, but off: what somebody sees and clicks in the page.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/off.ts --out FOLDER
//
// It uses Chromium, our machine and our kernel. The project is the small shop next to this file.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder, testsFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';
import { serveRepository } from './repository.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'off') } } });
mkdirSync(options.out, { recursive: true });
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const repository = await serveRepository(join(testsFolder, 'story/shop'), 'shop');
const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
const picture = (name: string) => page.screenshot({ path: join(options.out, `${name}.png`) });
/** To an empty place in the view of the project. In another frame, the row would not notice that the mouse has left. */
const away = () => page.mouse.move(700, 450);
let code = 0;
try {
  const list = await viewOf('containers');
  await list.waitForSelector('input[role=combobox]', { timeout: 30_000 });
  await page.keyboard.type(repository.address);
  await sleep(500);
  await page.keyboard.press('Enter');
  let project = await viewOf('project');
  const row = (name: string) => project.$$eval('[data-row]', (all, name) => all.map((row) => (row as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')).find((text) => text.startsWith(name)) ?? '', name);
  await until('everything to run', async () => /running|healthy/.test(await row('web')) && (await row('mail')).includes('ready'), 240_000);
  say(`off: ${await row('mail')}`);
  say(`by hand: ${await row('db-admin')}`);
  await away();
  await sleep(500);
  await picture('1-ready');

  const button = (label: string) => project.waitForSelector(`::-p-aria([name="${label}"][role="button"])`, { visible: true, timeout: 5000 });
  let before = performance.now();
  await (await button('Start mail'))!.click();
  await away();
  await until('mail to run', async () => /running|healthy/.test(await row('mail')), 60_000);
  say(`mail runs ${Math.round(performance.now() - before)} ms after the click: ${await row('mail')}`);
  await picture('2-one-click');

  before = performance.now();
  await (await button('Start db-admin'))!.click();
  // The words of a row make room for its buttons.
  await away();
  await until('the admin page to run', async () => /running|healthy/.test(await row('db-admin')), 120_000);
  say(`db-admin runs ${Math.round(performance.now() - before)} ms after the click: ${await row('db-admin')}`);

  const engine = await engineOf(page);
  await engine.docker.containers.stop('shop-mail-1');
  await until('mail to be off', async () => /stopped|ended/.test(await row('mail')), 30_000);
  say(`stopped by hand: ${await row('mail')}`);
  const tool = '/opt/cauldron/bin/cauldron';
  if ((await run(engine, 'shop-dev', `ls ${tool} 2>&1 || true`)).trim() === tool) {
    say(`cauldron start mail in the terminal: ${(await run(engine, 'shop-dev', `${tool} start mail`)).trim()}`);
  } else {
    say('SKIPPED: cauldron start mail, because shop-dev does not have the program');
    await engine.docker.containers.start('shop-mail-1');
  }
  await until('mail to run', async () => /running|healthy/.test(await row('mail')), 60_000);
  await engine.docker.containers.stop('shop-mail-1');
  await until('mail to be off', async () => /stopped|ended/.test(await row('mail')), 30_000);
  const port = await project.waitForSelector('::-p-xpath(//*[@data-row and contains(., "mail")]//a[.="48025"])', { timeout: 5000 });
  await port!.click();
  await away();
  await until('mail to run', async () => /running|healthy/.test(await row('mail')), 60_000);
  say(`a click on its port starts it: ${await row('mail')}`);
  await sleep(3000);
  await picture('3-port');

  await engine.docker.containers.stop('shop-db-admin-1');
  await until('db-admin to be off', async () => /stopped|ended/.test(await row('db-admin')), 30_000);
  before = performance.now();
  await editor.reload();
  project = await viewOf('project');
  await until('everything to run again', async () => /running|healthy/.test(await row('web')) && /running|healthy/.test(await row('mail')), 60_000);
  await sleep(2000);
  if (/running|healthy/.test(await row('db-admin'))) throw new Error(`db-admin was off, and runs: ${await row('db-admin')}`);
  say(`after a reload, web and mail run again within ${Math.round(performance.now() - before)} ms: ${await row('mail')}. What was off stays off: ${await row('db-admin')}`);
  await sleep(1000);
  await picture('4-reloaded');
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
repository.close();
process.exit(code);

/** A view of ours, in whichever frame it is. The project opens in a frame of its own. */
async function viewOf(name: string): Promise<Frame> {
  const found = await until(`the view ${name}`, async () => {
    for (const frame of page.frames()) {
      if (await frame.evaluate((name: string) => document.body?.dataset.view === name, name).catch(() => false)) return frame;
    }
    return undefined;
  }, 90_000);
  return found as Frame;
}
