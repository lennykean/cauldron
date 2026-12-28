// The other ways to run a Compose file: somebody pastes one, chooses one, has one with the name .cauldron, or has a link
// to one of a stranger. That one wants Docker's socket, and gets one behind which there is nothing but itself.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/ways.ts --out FOLDER
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf } from './containers.ts';
import { listOn } from './list.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'ways') } } });
mkdirSync(options.out, { recursive: true });

const LINK = 'https://github.com/docker/awesome-compose/blob/master/portainer/compose.yaml';
const PASTED = 'services:\n  hi:\n    image: busybox\n    command: sh -c "echo It was pasted > /index.html; exec httpd -f -p 80 -h /"\n    ports: ["8390:80"]\n';
const WITH_NEEDS = `dev:
  image: busybox

needs:
  env:
    SHOP_KEY: Any word will do

services:
  shop:
    image: busybox
    command: sh -c "echo The key is $$SHOP_KEY > /index.html; exec httpd -f -p 80 -h /"
    ports: ["8392:80"]
    environment: [SHOP_KEY]
  mail:
    image: busybox
    command: sleep 100000
    start: on-demand
`;

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
const { viewOf, text, row, press, answer } = listOn(page);
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
/** The bridge opens the port on this computer, and a click would open another tab of the browser. */
const answersAt = (port: number, wanted: string): Promise<unknown> =>
  until(`${wanted} at ${port}`, async () => (await (await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(3000) })).text()).includes(wanted), 120_000);

let code = 0;
for (const step of [pastesOne, choosesOne, runsWhatIsReady, hasACauldronFile, hasALink]) {
  try {
    await step();
  } catch (error) {
    code = 1;
    say(`FAILED: ${step.name}: ${error instanceof Error ? error.stack : error}`);
    await picture(`failed-${step.name}`).catch(() => {});
  }
  await editor.command('cauldron.showContainers').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

/** The text goes into the field, and it is still there after a way back. */
async function pastesOne(): Promise<void> {
  const list = await viewOf('containers');
  const field = await list.waitForSelector('[role="combobox"]', { timeout: 30_000 });
  await field!.evaluate((field, text) => {
    const data = new DataTransfer();
    data.setData('text/plain', text);
    field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, PASTED);
  await text(list, 'Download');
  await sleep(500);
  await picture('pasted');
  await press(list, 'Back');
  await press(list, 'Paste Compose file');
  await text(list, 'Download');
  say('a pasted file is still there after a way back');
  await press(list, 'Run');
  await answersAt(8390, 'It was pasted');
  say('a pasted file runs');
}

async function choosesOne(): Promise<void> {
  const file = join(options.out, 'stack.prod.yml');
  writeFileSync(file, PASTED.replace('hi:', 'chosen:').replace('8390', '8391').replace('It was pasted', 'It was chosen'));
  await editor.command('cauldron.showContainers');
  const list = await viewOf('containers');
  await press(list, 'More');
  await answer(list, () => press(list, 'Open Compose File…', 'menuitem'), file);
  await text(list, 'Download');
  await picture('chosen');
  await press(list, 'Run');
  await answersAt(8391, 'It was chosen');
  say('a chosen file with another name runs');
}

/** One of its two containers needs a file that is not there. The other one does not have to wait for it. */
async function runsWhatIsReady(): Promise<void> {
  const file = join(options.out, 'compose.yaml');
  writeFileSync(file, `${PASTED.replace('hi:', 'ready:').replace('8390', '8393').replace('It was pasted', 'It is ready')}  late:\n    image: busybox\n    command: sleep 100000\n    env_file: late.env\n`);
  await editor.command('cauldron.showContainers');
  const list = await viewOf('containers');
  await press(list, 'More');
  await answer(list, () => press(list, 'Open Compose File…', 'menuitem'), file);
  await text(list, 'late.env');
  await picture('half');
  await press(list, 'Run 1 of 2');
  await answersAt(8393, 'It is ready');
  await sleep(500);
  await picture('half-runs');
  say(`what is ready runs, and the other one says: ${await row(list, 'late')}`);
}

/** It says what it wants before it runs, and somebody is asked for it. */
async function hasACauldronFile(): Promise<void> {
  const file = join(options.out, '.cauldron');
  writeFileSync(file, WITH_NEEDS);
  await editor.command('cauldron.showContainers');
  const list = await viewOf('containers');
  await press(list, 'More');
  await answer(list, () => press(list, 'Open Compose File…', 'menuitem'), file);
  await text(list, 'Download');
  await text(list, 'SHOP_KEY');
  await picture('cauldron-file');
  await press(list, 'Run');
  const QUESTION = '.cauldron-dialog.corner';
  await until('the question', async () => (await page.$(`${QUESTION} input:enabled`)) !== null, 60_000);
  await sleep(600);
  await picture('cauldron-asks');
  say(`it asks, and its row says: ${await row(list, 'shop')}`);
  await page.type(`${QUESTION} input`, 'owl');
  await page.keyboard.press('Enter');
  await answersAt(8392, 'The key is owl');
  say('it runs with what somebody has given');
}

/** Everything that it wants is on the page before anything runs. Then it runs, and sees only itself. */
async function hasALink(): Promise<void> {
  await editor.command('cauldron.showContainers');
  const list = await viewOf('containers');
  await (await list.waitForSelector('[role="combobox"]'))!.click();
  // The command gives the keyboard to the view a moment after it has ended. What is typed in between goes elsewhere.
  await sleep(500);
  await page.keyboard.type(LINK);
  await text(list, 'Run compose.yaml of docker/awesome-compose');
  await picture('link');
  const before = performance.now();
  await page.keyboard.press('Enter');
  await text(list, 'Download', 180_000);
  say(`the page of the link is there after ${((performance.now() - before) / 1000).toFixed(1)} s`);
  await sleep(500);
  await picture('link-page');
  const shown = await list.evaluate(() => document.body.innerText);
  for (const wanted of ['/var/run/docker.sock', '9000']) if (!shown.includes(wanted)) throw new Error(`The page does not say ${wanted}: ${shown}`);
  const engine = await engineOf(page);
  const all = async () => (await engine.docker.containers.list()).flatMap(({ Names }) => Names ?? []);
  if ((await all()).includes('/portainer')) throw new Error('It runs before anybody has said so');
  await press(list, 'Run');
  await until('it to run', async () => (await all()).includes('/portainer'), 240_000);
  const labels = (await engine.docker.containers.inspect('portainer')).Config.Labels;
  say(`it runs, in the project ${labels?.['cauldron.project']}`);
  await sleep(1500);
  await picture('link-runs');
}
