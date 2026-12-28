// How many images simply work: types the name of each one, presses Enter, answers what it asks for, and says what happens.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/images.ts FOLDER nginx traefik/whoami couchdb
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { engineOf, run, start } from './containers.ts';

const [out = '.', ...images] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
const list = await until('the list', listOfContainers, 90_000) as Frame;
const engine = await engineOf(page);
// It asks the others whether their ports answer.
await start(engine, 'probe', { Image: 'alpine:3.20', Cmd: ['sleep', '100000'] });
for (const image of images) {
  const name = image.split('/').at(-1)!.split(':')[0]!;
  const before = performance.now();
  const say = (text: string) => console.log(`  ${((performance.now() - before) / 1000).toFixed(0).padStart(4)} s  ${text}`);
  console.log(`\n${image}`);
  try {
    await tryOne(image, name, say);
  } catch (error) {
    say(`FAILED: ${(error as Error).message}; ${await rowOf(name)}`);
  }
  await page.screenshot({ path: join(out, `${name}.png`) });
  // The next one gets the memory.
  await engine.docker.containers.stop(name, { timeout: 5 }).catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(0);

async function tryOne(image: string, name: string, say: (text: string) => void): Promise<void> {
  const field = (await list.waitForSelector('[role=combobox]'))!;
  // The name of one that could not run is still there.
  await field.click({ count: 3 });
  await page.keyboard.type(image);
  await sleep(3500);
  // A name can be a repository as well, and that is the first line then.
  const offers = await list.$$eval('[role=option]', (all) => all.map((line) => (line as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')));
  const at = offers.findIndex((line) => line.startsWith('Run '));
  const offer = offers[at] ?? 'nothing to run';
  say(`${offer}${at > 0 ? ` (line ${at + 1})` : ''}`);
  for (let i = 0; i < at; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  if (offer.includes('in a terminal')) {
    await until('its container', async () => (await engine.docker.containers.list()).some(({ Image }) => Image === image), 300_000);
    await sleep(6000);
    return say(`in the terminal: ${(await editor.terminal()).trim().split('\n').slice(-3).join(' / ')}`);
  }
  for (let answers = 0; answers < 5; answers++) {
    const state = await until('a state', async () => /running for|healthy|ended|needs input|did not|stopped/.exec(await rowOf(name))?.[0] ?? (await problem()), 400_000);
    // It can end a moment after its start, and its log is read after that.
    await sleep(4000);
    if (!(await rowOf(name)).includes('needs input')) {
      if (!(await rowOf(name))) return say(state);
      break;
    }
    const field = (await list.$('input[aria-label]:not([role=combobox])'))!;
    const [variable, value] = await field.evaluate((input) => [input.getAttribute('aria-label'), (input as HTMLInputElement).value]);
    say(`asks for ${variable}, ${value ? 'with something made up' : 'without a proposal'}`);
    await field.click();
    if (!value) await page.keyboard.type('admin');
    await page.keyboard.press('Enter');
    await until('the answer to be taken', async () => !(await rowOf(name)).includes('needs input'), 20_000);
  }
  say(await rowOf(name));
  // Many need a while before they answer, or before they give up.
  await sleep(45_000);
  say(await rowOf(name));
  const { Config, NetworkSettings } = await engine.docker.containers.inspect(name);
  const address = Object.values(NetworkSettings.Networks)[0]?.IPAddress;
  for (const port of Object.keys(Config.ExposedPorts ?? {}).filter((port) => port.endsWith('/tcp'))) {
    const number = port.replace('/tcp', '');
    const answer = await run(engine, 'probe', `nc -z -w 3 ${address} ${number} && echo open; wget -q -T 5 -O - http://${address}:${number}/ 2>&1 | head -c 100; true`);
    say(`port ${number}: ${answer.replace(/\s+/g, ' ') || 'closed'}`);
  }
  say(await list.$$eval('[data-cut]', (all, name) => all.map(({ textContent }) => textContent ?? '').find((text) => text.startsWith('docker run') && text.includes(`--name ${name} `)) ?? 'no command', name));
}

/** What the page says below the field if it could not even begin. */
function problem(): Promise<string | undefined> {
  return list.evaluate(() => (document.querySelector('[role=alert]') as HTMLElement | null)?.innerText);
}

function rowOf(name: string): Promise<string> {
  return list.$$eval('[data-row]', (all, name) => all.map((row) => (row as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')).find((text) => text.startsWith(`${name} |`)) ?? '', name);
}

async function listOfContainers(): Promise<Frame | undefined> {
  for (const frame of page.frames()) {
    if (await frame.evaluate(() => document.body?.dataset.view === 'containers' && !!document.querySelector('[role=combobox]')).catch(() => false)) return frame as Frame;
  }
  return undefined;
}
