// Somebody runs two containers, and one of them should use the other. In Docker's default network they do not know each
// other's names, so the row says the address that works, and Connect to… makes the names work.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/connect.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run, start } from './containers.ts';
import { listOn } from './list.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'connect') } } });
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '' });
const { page } = editor;
const { viewOf, text, row, press } = listOn(page);
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let code = 0;
try {
  await connects();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function connects(): Promise<void> {
  const list = await viewOf('containers');
  await list.waitForSelector('[role="combobox"]:focus', { timeout: 30_000 });
  await page.keyboard.type('nginx');
  await text(list, 'localhost:8080');
  await page.keyboard.press('Enter');
  await until('nginx to run', async () => (await row(list, 'nginx')).includes('8080'), 120_000);
  const engine = await engineOf(page);
  await start(engine, 'reader', { Image: 'alpine', Cmd: ['sleep', '100000'], HostConfig: { RestartPolicy: { Name: 'unless-stopped' } } });
  const has = (address: string) => run(engine, 'reader', `wget -qO- -T 5 http://${address}`).then((page) => page.includes('Welcome to nginx!'), () => false);

  await text(list, 'host.docker.internal:8080');
  if (!(await has('host.docker.internal:8080'))) throw new Error('The address that the row shows does not work');
  if (await has('nginx')) throw new Error('The name works already, so the row says something wrong');
  await picture('address');
  say('the address in the row works in another container, and the name does not');

  await press(list, 'Connect to…');
  await sleep(300);
  await picture('choice');
  await (await list.waitForSelector('::-p-xpath(//*[starts-with(@role, "menuitem")][contains(., "reader")])', { timeout: 10_000 }))!.click();
  await text(list, 'nginx:80');
  await until('the name', () => has('nginx:80'), 10_000);
  await picture('connected');
  say('after Connect to…, the name works');

  await page.reload();
  const again = await engineOf(page);
  await until('both after a reload', () => run(again, 'reader', 'wget -qO- -T 5 http://nginx').then((page) => page.includes('Welcome'), () => false), 90_000);
  say('also after a reload');

  const later = await viewOf('containers', 'nginx');
  if (!(await later.evaluate(() => document.body.innerText.includes('nginx:80')))) {
    await later.evaluate(() => [...document.querySelectorAll('[data-row]')].find((row) => (row as HTMLElement).innerText.startsWith('nginx'))!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  }
  await press(later, 'Disconnect');
  await until('the network to be gone', async () => !(await again.docker.networks.list()).some(({ Name }) => Name === 'nginx-reader'), 20_000);
  await text(later, 'host.docker.internal:8080');
  say('Disconnect takes the network away again');
}
