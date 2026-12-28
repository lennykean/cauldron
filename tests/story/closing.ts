// Somebody closes the tab with their containers, and wants to know what happens to them. The page has to say it before,
// and it has to be true.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/closing.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';
import { listOn } from './list.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'closing') } } });
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '' });
let page: Page = editor.page;
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let code = 0;
try {
  await closes();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function closes(): Promise<void> {
  const { viewOf, text, row, press } = listOn(page);
  const list = await viewOf('containers');
  await list.waitForSelector('[role="combobox"]:focus', { timeout: 30_000 });
  const note = '[role="note"][aria-label="Container lifecycle"]';
  if (await list.$(note)) throw new Error('Unexpected lifecycle note with no running containers');
  await page.keyboard.type('nginx');
  await text(list, 'localhost:8080');
  await page.keyboard.press('Enter');
  await until('nginx to run', async () => (await row(list, 'nginx')).includes('8080'), 120_000);
  await text(list, 'Tab session');
  await list.waitForSelector(`${note} [tabindex="0"][aria-description="Until the engine tab closes"]`);
  await picture('clicked');
  say('shows the tab session and its limit');
  await press(list, 'Dismiss');
  await until('the line to go', async () => !(await list.$(note)), 5_000);

  for (const name of ['kept', 'left']) {
    await list.focus('[role="combobox"]');
    await page.keyboard.type(`docker run -d --name ${name} alpine sleep 100000`);
    await page.keyboard.press('Enter');
    await until(`${name} to run`, async () => (await row(list, name)).includes('unning'), 120_000);
    if (name === 'left') break;
    await text(list, 'kept · No restart policy');
    const action = `${note} button[aria-description="kept · Unless stopped"]`;
    await list.waitForSelector(action);
    await picture('typed');
    await list.focus(action);
    await page.keyboard.down('Shift');
    await page.keyboard.press('Tab');
    await page.keyboard.up('Shift');
    await until('the status tooltip on keyboard focus', () => list.evaluate((note: string) => {
      const status = document.querySelector(`${note} span:focus-visible`);
      if (!status) return false;
      const limit = 'Until the engine tab closes';
      const expected = status.scrollWidth > status.clientWidth ? `kept · No restart policy · ${limit}` : limit;
      return document.querySelector('[role="tooltip"]:popover-open')?.textContent === expected;
    }, note), 5000);
    await press(list, 'Enable auto-restart');
    await until('the policy change for kept', async () => !(await list.evaluate(() => document.body.innerText)).includes('No restart policy'), 10_000);
    say('a pasted docker run is an exception, so the line comes back, and one click changes that');
  }
  await text(list, 'left · No restart policy');

  const engine = await engineOf(page);
  if ((await engine.docker.containers.inspect('kept')).HostConfig.RestartPolicy?.Name !== 'unless-stopped') throw new Error('Expected unless-stopped for kept');
  await run(engine, 'nginx', 'echo mine > /usr/share/nginx/html/index.html');
  const before = await stateOf(engine, 'nginx');
  await sleep(1000);
  const address = page.url();
  const next = await page.browser().newPage();
  await page.close();
  await sleep(3000);
  page = next;
  await page.setViewport({ width: 1385, height: 800 });
  await page.goto(address);
  const again = await engineOf(page);
  await until('those that come back', async () => (await stateOf(again, 'nginx')).Running && (await stateOf(again, 'kept')).Running, 90_000);
  const after = await stateOf(again, 'nginx');
  if (!(after.StartedAt > before.StartedAt)) throw new Error('nginx did not stop with the engine tab');
  if ((await run(again, 'nginx', 'cat /usr/share/nginx/html/index.html')).trim() !== 'mine') throw new Error('Its data is gone');
  await sleep(3000);
  if ((await stateOf(again, 'left')).Running) throw new Error('left restarted without a restart policy');
  say('nginx and kept restarted with their data, left stayed off');
  const { viewOf: nextViewOf, text: nextText, row: nextRow, press: nextPress } = listOn(page);
  const there = await nextViewOf('containers');
  await nextText(there, 'left didn’t restart');
  if (!(await nextRow(there, 'left')).includes('off since closing')) throw new Error(`The row says: ${await nextRow(there, 'left')}`);
  await picture('opened-again');
  await nextPress(there, 'Start');
  await until('left to run', async () => (await stateOf(again, 'left')).Running, 30_000);
  await until('the line to go', async () => !(await there.$('[aria-label="Off since Cauldron closed"]')), 10_000);
  say('the row and one line say why left is off, and one click starts it');
}

async function stateOf({ docker }: Awaited<ReturnType<typeof engineOf>>, name: string) {
  return (await docker.containers.inspect(name)).State;
}
