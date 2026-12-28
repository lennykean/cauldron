// Somebody gives a container another variable and another port. It stays the same container, and whenever the page
// closes in the middle, there is exactly one container after that, with all of its files.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/change.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { ElementHandle, Frame, Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';
import { listOn } from './list.ts';

type Engine = Awaited<ReturnType<typeof engineOf>>;

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'change') } } });
mkdirSync(options.out, { recursive: true });

/** Its page shows the variable. It takes three seconds to stop, so that the page can close before that. The image of nginx asks for QUIT. */
const SCRIPT = 'echo "$GREETING" > /usr/share/nginx/html/index.html; trap "sleep 3; exit 0" QUIT; nginx; while true; do sleep 0.2; done';

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '' });
let page: Page = editor.page;
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let code = 0;
try {
  const id = await changes();
  await goesBack();
  // While the old program stops, as soon as it has ended, and as soon as the new one is there.
  for (const [i, moment] of (['stopping', 'die', 'start'] as const).entries()) await closesAt(moment, 'a change', id, { greeting: `closed at ${moment}`, port: String(9101 + i) }, changeTo);
  const last = { greeting: 'closed at start', port: '9103' };
  await runsWell();
  // It runs with other values, and before the ten seconds are over, somebody wants the old ones again.
  await changeTo(await engineOf(page), { greeting: 'only for a moment', port: '9200' });
  await closesAt('die', 'the way back', id, last, ({ cauldron }) => cauldron.changeContainerBack('web'));
  await closesAt('die', 'a plain restart', id, last, ({ docker }) => docker.containers.restart('web'));
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function changes(): Promise<string> {
  const { viewOf, row, press } = listOn(page);
  const list = await viewOf('containers');
  await list.waitForSelector('[role="combobox"]:focus', { timeout: 30_000 });
  await page.keyboard.type(`docker run -d --name web -p 8080:80 -v /data -e GREETING=hello -e API_KEY=secret --entrypoint sh nginx -c '${SCRIPT}'`);
  await page.keyboard.press('Enter');
  await until('web to run', async () => (await row(list, 'web')).includes('running for'), 120_000);
  await press(list, 'Enable auto-restart');
  const engine = await engineOf(page);
  await run(engine, 'web', 'echo mine > /root/file; echo mine > /data/file');
  const before = await engine.docker.containers.inspect('web');

  const form = await openForm();
  const hidden = await form.$$eval('input[type=password]', (all) => all.length);
  if (hidden !== 1) throw new Error(`${hidden} values are hidden, and not one`);
  await picture('form');
  await fill(form, 'Value', 'good evening');
  await fill(form, 'Port outside', '9090');
  await press(form, 'Apply and Restart');
  await until('its page to close', async () => !(await page.$$eval('.tab', (tabs) => tabs.some((tab) => tab.textContent?.includes('Change web')))), 60_000);
  await until('the new port', async () => /9090.*running/s.test(await row(list, 'web')), 60_000);
  await holds(engine, before.Id, { greeting: 'good evening', port: '9090' });
  await picture('changed');
  say('the same container has another variable and another port, and all of its files');
  await runsWell();
  return before.Id;
}

async function goesBack(): Promise<void> {
  const { viewOf, text, row, press } = listOn(page);
  const engine = await engineOf(page);
  const form = await openForm();
  // Without this folder, there is no shell that could run its script.
  await press(form, 'Add Variable');
  await fill(form, 'Variable', 'PATH', -1);
  await fill(form, 'Value', '/nowhere', -1);
  await press(form, 'Apply and Restart');
  await text(form, 'executable file not found');
  await picture('does-not-start');
  await editor.command('cauldron.show', { view: 'containers', params: {} });
  const list = await viewOf('containers');
  await text(list, 'Not running since you changed PATH');
  await text(list, 'exec: "sh": executable file not found in $PATH');
  if (/worker process/.test(await list.evaluate(() => document.body.innerText))) throw new Error('It shows lines of the run before');
  await until('the side bar', () => page.evaluate(() => /web\s*exited/.test(document.querySelector<HTMLElement>('.sidebar')!.innerText)), 5_000);
  await picture('does-not-run');
  say(`does not run with its new values: ${await row(list, 'web')}`);
  await press(list, 'Restore Old Values');
  await until('web to run', async () => (await summaryOf(engine)).State === 'running', 30_000);
  const { Config } = await engine.docker.containers.inspect('web');
  if (Config.Env?.includes('PATH=/nowhere')) throw new Error(`It has ${Config.Env}`);
  say('one click brings the old values back, and it runs');
}

interface Values {
  greeting: string;
  port: string;
}

function changeTo({ cauldron }: Engine, { greeting, port }: Values): Promise<void> {
  return cauldron.changeContainer('web', { Env: [`GREETING=${greeting}`], PortBindings: { '80/tcp': [{ HostPort: port }] } });
}

async function closesAt(moment: 'stopping' | 'die' | 'start', what: string, id: string, expected: Values, act: (engine: Engine, expected: Values) => Promise<unknown>): Promise<void> {
  const engine = await engineOf(page);
  // The page closes before there is an answer.
  const reader = (await engine.docker.events({ filters: { container: ['web'], event: ['die', 'start'] } })).getReader();
  act(engine, expected).catch(() => {});
  if (moment === 'stopping') await sleep(1000);
  else while ((await reader.read()).value?.Action !== moment);
  const address = page.url();
  const next = await page.browser().newPage();
  await page.close();
  await sleep(2000);
  page = next;
  await page.setViewport({ width: 1385, height: 800 });
  await page.goto(address);
  const again = await engineOf(page);
  const all = (await again.docker.containers.list({ all: true })).filter(({ Names }) => Names?.some((name) => name.includes('web')));
  if (all.length !== 1) throw new Error(`There are ${all.length} containers`);
  await until('web to come back', async () => (await summaryOf(again)).State === 'running', 60_000);
  await sleep(1500);
  await holds(again, id, expected);
  say(`closed during ${what}, at ${moment}: one container, the right values, all files, and it runs again`);
}

/** The values, and what it has written before. */
async function holds(engine: Engine, id: string, { greeting, port }: Values): Promise<void> {
  const { Id, HostConfig } = await engine.docker.containers.inspect('web');
  if (Id !== id) throw new Error('It is another container');
  const outside = HostConfig.PortBindings?.['80/tcp']?.[0]?.HostPort;
  if (outside !== port) throw new Error(`It has port ${outside}`);
  const shown = await until('its page', () => run(engine, 'web', 'curl -s localhost').catch(() => undefined), 20_000);
  if (shown.trim() !== greeting) throw new Error(`Its page says ${shown}`);
  const files = await run(engine, 'web', 'cat /root/file /data/file');
  if (files.trim().split(/\s+/).join() !== 'mine,mine') throw new Error(`Its files are ${files}`);
}

async function summaryOf({ docker }: Engine) {
  return (await docker.containers.list({ all: true })).find(({ Names }) => Names?.includes('/web'))!;
}

async function openForm(): Promise<Frame> {
  const { choose, viewOf } = listOn(page);
  await choose('web', 'Variables and Ports…');
  return viewOf('change', 'Change web');
}

/** `at` counts the fields with this name, and -1 is the last one. */
async function fill(form: Frame, label: string, text: string, at = 0): Promise<void> {
  const field = (await form.$$(`input[aria-label="${label}"]`)).at(at) as ElementHandle<HTMLInputElement>;
  await field.click({ count: 3 });
  await page.keyboard.type(text);
}

/** Ten seconds, and then nobody needs the values before these any more. */
async function runsWell(): Promise<void> {
  const engine = await engineOf(page);
  await until('the way back to go', async () => !(await summaryOf(engine)).Changed, 20_000);
}
