// How a project begins, comes back and ends, for somebody who has nothing yet: an empty start, a name, two languages,
// a Compose file, a reload, another name, and the end.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/begin.ts --out FOLDER
//   CAULDRON_CHROME="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" node tests/story/begin.ts
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, finished, run } from './containers.ts';
import { inFront } from './story.ts';
import { MAIN_KEY, questionAbout, viewOf } from './views.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'begin') } } });
mkdirSync(options.out, { recursive: true });

const COMPOSE = `services:
  api:
    image: python:3-slim
    command: python -m http.server 8000
    init: true
    ports: ["48000:8000"]
    depends_on: [db]
  web:
    image: python:3-slim
    command: python -m http.server 5173
    init: true
    ports: ["45173:5173"]
    depends_on: [api]
  db:
    image: alpine:3.20.5
    command: sleep 100000
    init: true
`;

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
const project = () => new URL(page.url()).searchParams.get('project');
let code = 0;
try {
  await begins();
  await anImage();
  await comesBack();
  await getsAnotherName();
  await ends();
  await atOnce();
  // Whatever such a part of VS Code adds after its fault is missing without a word. The whole console: editor/tests/quiet.test.mjs.
  const broken = editor.log.filter((line: string) => /Unable to create workbench contribution|Cannot register two commands/.test(line));
  if (broken.length) throw new Error(`Parts of VS Code are missing:\n${broken.join('\n')}`);
} catch (error) {
  code = 1;
  say(`FAILED at ${page.url()}: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

/** The first page shows how to begin with nothing, and one click, a name and Enter lead into the project. */
async function begins(): Promise<void> {
  const list = await viewOf(page, 'containers');
  await button(list, 'Python and Node.js');
  await picture('first-page');
  await (await button(list, 'Python and Node.js')).click();
  await page.keyboard.type('Reading List');
  await sleep(300);
  await picture('name');
  const before = performance.now();
  await page.keyboard.press('Enter');
  await until('the project to open', () => project() === 'reading-list', 60_000);
  say(`its window is there ${ms(before)} after Enter`);
  await sleep(1000);
  await picture('is-made');
  const engine = await engineOf(page);
  await until('its container', async () => (await engine.docker.containers.list()).some(({ Names }) => Names?.includes('/reading-list-dev')), 240_000);
  say(`its container runs ${ms(before)} after Enter`);
  say(`it has ${(await run(engine, 'reading-list-dev', 'python3 --version && node --version && npm --version')).trim().split('\n').join(', ')}`);
  await picture('runs');
  await engine.cauldron.files.write({ container: 'reading-list-dev' }, '/workspaces/reading-list/compose.yaml', new TextEncoder().encode(COMPOSE));
  // Whichever image it has, and also for whoever comes from another terminal.
  await run(engine, 'reading-list-dev', 'cd /workspaces/reading-list && docker compose up -d 2>&1');
  const rows = await viewOf(page, 'project');
  await until('its services to run', async () => /running for/.test(await row(rows, 'api')) && /running for/.test(await row(rows, 'db')), 60_000);
  say(`its page shows them: ${await row(rows, 'api')}; ${await row(rows, 'db')}`);
  await picture('services');
}

/** An image is a way to begin as well, and one that is not there says so and leaves nothing. */
async function anImage(): Promise<void> {
  await page.goBack().catch(() => {});
  await until('the page of Cauldron', () => !project());
  const list = await viewOf(page, 'containers');
  await type(list, 'python:3.99');
  const reason = await list.waitForSelector('[role=alert]', { timeout: 30_000 });
  say(`a name that is wrong: ${await reason!.evaluate((it) => it.textContent)}`);
  await picture('wrong-image');
  await until('the row to go', async () => !(await names(list)).includes('python'));
  const rowsBefore = (await names(list)).join();
  await editor.command('workbench.action.terminal.new');
  const answer = await typed('cauldron open .');
  if (!/is a folder[^]*cauldron open --name shop python\+node/.test(answer)) throw new Error(`"cauldron open ." says:\n${answer}`);
  if ((await names(list)).join() !== rowsBefore) throw new Error(`"cauldron open ." has left a row: ${await names(list)}`);
  say('`cauldron open .` in a terminal of Cauldron says what to type, and leaves no row');
  await picture('open-folder');
  await type(list, 'python:3.13');
  const { terminal, typeInTerminal } = await inFront(page);
  const python = /^>>> *$/m;
  await until('the prompt of Python', async () => python.test(await terminal()), 240_000);
  // The very first line has to be what somebody types, and not also an answer of the terminal to our own shell.
  await typeInTerminal('6 * 7\r', python);
  await until('its answer', async () => /^42$/m.test(await terminal()), 10_000);
  if (/\d+R|SyntaxError/.test(await terminal())) throw new Error(`Something else was typed into Python:\n${await terminal()}`);
  say('python:3.13 and Enter runs it, and its first line has only what somebody types');
  await picture('image-runs');
  await typeInTerminal('exit()\r', python);
  const before = performance.now();
  await choose(list, 'python:3.13', 'Create Environment with python:3.13');
  await until('the project to open', () => project() === 'python', 120_000);
  say(`an empty project with python:3.13 opens after ${ms(before)}`);
  await sleep(1500);
  await picture('image-opened');
  await removeContainer('python-dev');
}

/** What a command says that somebody types in the terminal of this page. */
async function typed(command: string): Promise<string> {
  const { terminal, typeInTerminal } = await inFront(page);
  await typeInTerminal(`clear; ${command}; echo "ended with $?"\r`);
  await until(`the end of "${command}"`, async () => /^ended with \d+$/m.test(await terminal()), 30_000);
  return terminal();
}

/** What ran runs again, without a click, and what somebody has removed stays away. */
async function comesBack(): Promise<void> {
  await run(await engineOf(page), 'reading-list-dev', 'docker stop -t 1 reading-list-web-1');
  const address = new URL(page.url());
  address.searchParams.set('project', 'reading-list');
  await page.goto(address.href);
  const before = performance.now();
  const rows = await viewOf(page, 'project');
  await until('its services to run again', async () => /running for/.test(await row(rows, 'api')) && /running for/.test(await row(rows, 'db')), 60_000);
  say(`after a reload, everything runs again within ${ms(before)}: ${await row(rows, 'api')}; ${await row(rows, 'db')}`);
  // The window has done all that it does by then.
  await sleep(4000);
  await picture('comes-back');
  if (/running/.test(await row(rows, 'web'))) throw new Error(`Somebody had stopped web, and it runs: ${await row(rows, 'web')}`);
  say(`what somebody had stopped stays off: ${await row(rows, 'web')}`);
  const window = await inFront(page);
  const signs = await window.view.$$eval('.panel .codicon-warning', (all: Element[]) => all.length);
  if (signs > 0) throw new Error('The terminal has a warning sign');
  const listed = await typed('docker compose ps --format "{{.Service}}"; command -v git; command -v claude');
  for (const word of ['api', 'db', '/opt/cauldron/bin/git', '/opt/cauldron/starters/claude']) if (!listed.split('\n').includes(word)) throw new Error(`The terminal does not know ${word}:\n${listed}`);
  say('its terminal has no warning sign, and knows docker, git and claude');
  const engine = await engineOf(page);
  await run(engine, 'reading-list-dev', 'docker stop -t 1 reading-list-api-1 reading-list-db-1');
  await until('both to be off', async () => !/running/.test((await row(rows, 'api')) + (await row(rows, 'db'))), 30_000);
  say(`somebody has stopped them: ${await row(rows, 'api')}; ${await row(rows, 'db')}`);
  await picture('stopped');
  await start(rows, 'api');
  // The buttons are in front of the words of the row now.
  await until('both to run', async () => {
    const running = (await engine.docker.containers.list()).flatMap(({ Names }) => Names ?? []);
    return ['/reading-list-api-1', '/reading-list-db-1'].every((name) => running.includes(name));
  }, 30_000);
  say('a click on Start starts what it depends on, too');
  await window.command('cauldron.startProject');
  const preview = await viewOf(page, 'preview');
  const shown = await (await preview.waitForSelector('[aria-label=Address]'))!.evaluate((it) => (it as HTMLInputElement).value);
  if (shown !== 'localhost:45173') throw new Error(`The preview shows ${shown}, and not the front end`);
  await sleep(1500);
  await picture('applied');
  say(`after Apply Changes, the preview shows the front end: ${shown}`);
  // The app has the keyboard now, and the search for files still opens.
  await (await preview.waitForSelector('iframe'))!.click();
  await sleep(300);
  await page.keyboard.down(MAIN_KEY);
  await page.keyboard.press('p');
  await page.keyboard.up(MAIN_KEY);
  await until('the search for files', () => window.view.$eval('.quick-input-widget input', (it) => (it as HTMLElement).offsetParent !== null).catch(() => false), 5000);
  await page.keyboard.press('Escape');
  say('Cmd+P opens the search for files, also while the app in the preview has the keyboard');
  const { state, containers } = (await engine.cauldron.environments.list()).find(({ name }) => name === 'python')!;
  if (state) throw new Error('What somebody has removed has come back');
  say(`the one without a container stays off: ${containers[0]?.text}`);
}

/** The window that shows it follows it, and everything is still there. */
async function getsAnotherName(): Promise<void> {
  const rows = await viewOf(page, 'project');
  await (await button(rows, 'More')).click();
  await (await rows.waitForSelector('::-p-aria([name="Rename…"][role="menuitem"])', { timeout: 5000 }))!.click();
  const input = '.quick-input-widget input';
  await until('the question', async () => (await Promise.all(page.frames().map((frame: Frame) => frame.$eval(input, (it: Element) => (it as HTMLElement).offsetParent !== null).catch(() => false)))).includes(true), 10_000);
  await sleep(300);
  await page.keyboard.type('Books');
  await sleep(300);
  await picture('rename');
  const before = performance.now();
  await page.keyboard.press('Enter');
  await until('the new name in the address', () => project() === 'books', 120_000);
  const next = await viewOf(page, 'project', 'books');
  await until('everything to run', async () => /running for/.test(await row(next, 'api')) && /running for/.test(await row(next, 'db')), 120_000);
  say(`called books, and runs again ${ms(before)} after Enter: ${await row(next, 'books-dev')}; ${await row(next, 'api')}`);
  const engine = await engineOf(page);
  say(`its files: ${(await run(engine, 'books-dev', 'pwd; ls /workspaces/books')).trim().split('\n').join(', ')}`);
  await sleep(1000);
  await picture('renamed');
}

/** Whoever clicks on a project the moment it has a row comes to its window, and not to its page. */
async function atOnce(): Promise<void> {
  const list = await viewOf(page, 'containers');
  const engine = await engineOf(page);
  const clicked = list.evaluate(() => new Promise<string>((resolve) => {
    const look = () => {
      const row = document.querySelector<HTMLElement>('[data-row="quick"]');
      if (!row) return;
      observer.disconnect();
      row.click();
      resolve(row.innerText.replace(/\s*\n\s*/g, ' | '));
    };
    const observer = new MutationObserver(look);
    observer.observe(document.body, { childList: true, subtree: true });
  }));
  const made = finished(engine.cauldron.environments.create({ name: 'quick', from: { image: 'alpine:3.20.5' } }));
  made.catch(() => {});
  say(`a click on a row that has just come: ${await clicked}`);
  await until('its window', () => project() === 'quick', 60_000);
  await made.catch(() => {});
  say('it leads to the window of the project');
}

/** Remove… asks, and then nothing is left. */
async function ends(): Promise<void> {
  const address = new URL(page.url());
  address.searchParams.delete('project');
  await page.goto(address.href);
  const list = await viewOf(page, 'containers');
  await until('both rows', async () => (await names(list)).includes('python') && (await names(list)).includes('books'), 30_000);
  await sleep(1000);
  await picture('list');
  const engine = await engineOf(page);
  for (const name of ['python', 'books']) {
    await (await list.waitForSelector(`[data-row="${name}"]`))!.click({ button: 'right' });
    await (await list.waitForSelector('::-p-aria([name="Remove…"][role="menuitem"])', { timeout: 5000 }))!.click();
    const { text, answer } = await questionAbout(page, name);
    say(`the question about ${name}: ${text.replace(/\s*\n\s*/g, ' | ')}`);
    if (/cache/.test(text)) throw new Error('The question names a cache as something that is lost');
    // It looks into the files for a moment.
    await sleep(3000);
    if (name === 'python') await picture('remove');
    await answer('Remove');
    await until(`${name} to go`, async () => !(await engine.cauldron.environments.list()).some((it) => it.name === name), 60_000);
    say(`${name} is gone`);
    await sleep(1500);
    if (name === 'python') await picture('removed');
    await editor.command('cauldron.show', { view: 'containers', params: {} });
  }
  const volumes = (await engine.docker.volumes.list()).map(({ Name }) => Name);
  const all = [...volumes, ...(await engine.docker.containers.list({ all: true })).flatMap(({ Names }) => Names ?? [])];
  // That of Cauldron's own terminal, which somebody has opened above.
  const left = all.filter((name) => name !== '/cauldron-terminal');
  if (left.length > 0) throw new Error(`These are left: ${left.join(', ')}`);
  say('no containers and no volumes are left');
  await sleep(500);
  await picture('empty-again');
}

async function removeContainer(container: string): Promise<void> {
  await (await engineOf(page)).docker.containers.remove(container, { force: true });
}

function ms(before: number): string {
  return `${((performance.now() - before) / 1000).toFixed(1)} s`;
}

async function type(list: Frame, text: string): Promise<void> {
  await (await list.waitForSelector('input[role=combobox]'))!.click({ count: 3 });
  await page.keyboard.type(text);
  await sleep(400);
  await page.keyboard.press('Enter');
}

/** Types something, and takes one of the suggestions that is not the first. */
async function choose(list: Frame, text: string, suggestion: string): Promise<void> {
  await (await list.waitForSelector('input[role=combobox]'))!.click({ count: 3 });
  await page.keyboard.type(text);
  const option = await until(suggestion, async () => {
    for (const one of await list.$$('[role=option]')) if ((await one.evaluate((it) => (it as HTMLElement).innerText)).includes(suggestion)) return one;
    return undefined;
  });
  await option!.click();
}

/** The button is there when the mouse is over the row. */
async function start(frame: Frame, name: string): Promise<void> {
  for (const row of await frame.$$('[data-row]')) {
    if (!(await row.evaluate((it, name) => (it as HTMLElement).innerText.trim().startsWith(name), name))) continue;
    await row.hover();
    return (await row.waitForSelector('button[aria-label^="Start"]', { visible: true, timeout: 5000 }))!.click();
  }
  throw new Error(`There is no row ${name}`);
}

async function button(frame: Frame, name: string) {
  return (await frame.waitForSelector(`::-p-aria([name="${name}"][role="button"])`, { visible: true, timeout: 30_000 }))!;
}

function names(frame: Frame): Promise<string[]> {
  return frame.$$eval('[data-row]', (all) => all.map((row) => (row as HTMLElement).dataset.row!));
}

function row(frame: Frame, name: string): Promise<string> {
  return frame.$$eval('[data-row]', (all, name) => all.map((row) => (row as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')).find((text) => text.startsWith(name)) ?? '', name);
}
