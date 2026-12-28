// Somebody has a compose.yaml and wants to run it, and nothing else: they drop it on an empty Cauldron, see what it starts,
// and press Enter. A port is taken already. Later they change the file, and at the end they do want to work on it.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/stack.ts --out FOLDER
//   CAULDRON_CHROME="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" node tests/story/stack.ts
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';
import { listOn } from './list.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'stack') } } });
mkdirSync(options.out, { recursive: true });

const FILE = `services:
  web:
    image: nginx:alpine
    ports: ["8080:80"]
    environment:
      PUBLIC_URL: http://localhost:8080
    volumes: ["pages:/usr/share/nginx/html"]
    depends_on: [db]
  db:
    image: postgres
    environment:
      POSTGRES_PASSWORD: \${DB_PASSWORD}
    volumes: ["data:/var/lib/postgresql"]

volumes:
  pages:
  data:
`;

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '' });
const { page } = editor;
const { viewOf, text, row, press, clickRow, opensAt, drop } = listOn(page);
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let code = 0;
try {
  await hasSomethingAtItsPort();
  await dropsAFile();
  await appliesAChange();
  await comesBack();
  await onlyRunsAFolder();
  await wantsATakenPort();
  await buildsAgain();
  await worksOnIt();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function hasSomethingAtItsPort(): Promise<void> {
  const list = await viewOf('containers');
  await list.waitForSelector('[role="combobox"]:focus', { timeout: 30_000 });
  await picture('first-page');
  await page.keyboard.type('nginx');
  await text(list, 'localhost:8080');
  await page.keyboard.press('Enter');
  await until('nginx to run', async () => /running for/.test(await row(list, 'nginx')), 180_000);
}

async function dropsAFile(): Promise<void> {
  const list = await viewOf('containers');
  const file = join(options.out, 'compose.yaml');
  writeFileSync(file, FILE);
  await drop(file, () => picture('over'));
  await text(list, 'Download');
  await until('Run to have the focus', () => list.evaluate(() => (document.activeElement as HTMLElement)?.innerText === 'Run'), 10_000);
  await sleep(1500);
  await picture('dropped');
  const shown = await list.evaluate(() => document.body.innerText.replace(/\s*\n\s*/g, ' | '));
  for (const wanted of ['DB_PASSWORD', '8081 instead of 80', 'PUBLIC_URL in line 6 still says 8080', 'Access']) if (!shown.includes(wanted)) throw new Error(`The page does not say ${wanted}: ${shown}`);
  say('says what it starts, what it needs, and which port is taken');
  // Its name would be that of the first container.
  await (await list.waitForSelector('input[aria-label="Name"]'))!.click({ count: 3 });
  await page.keyboard.type('blog');
  const before = performance.now();
  await page.keyboard.press('Enter');
  await until('its row', () => row(list, 'blog'), 20_000);
  say(`its row is there ${since(before)} after Enter: ${await row(list, 'blog')}`);
  await sleep(500);
  await picture('starts');
  await until('both to run', async () => /running for/.test(await row(list, 'blog')), 240_000);
  say(`everything runs ${since(before)} after Enter: ${await row(list, 'blog')}`);
  await picture('runs');
  const engine = await engineOf(page);
  // While the image makes the database, a first server only listens to a file and then stops, perhaps after half an answer.
  const answer = await until('the answer to a query', () => run(engine, 'blog-db-1', `psql -h 127.0.0.1 -U postgres -Atc 'select 6 * 7'`), 90_000);
  if (answer.trim() !== '42') throw new Error(`The query gave ${answer}`);
  say(`its database answers ${since(before)} after Enter`);
  await opensAt(8081, 'Welcome to nginx!');
  say('a click shows its page');
  await picture('page');
}

/** A change to the file does nothing before Apply, and then only what is needed. */
async function appliesAChange(): Promise<void> {
  await clickRow('blog');
  const view = await viewOf('project', 'Open in Editor');
  await picture('project');
  const before = await startOf('blog-web-1');
  const engine = await engineOf(page);
  const added = FILE.replace('\nvolumes:', '  cache:\n    image: redis:alpine\n\nvolumes:');
  await engine.cauldron.files.write({ volume: 'blog' }, '/compose.yaml', new TextEncoder().encode(added));
  await text(view, 'compose.yaml changed');
  await picture('changed');
  await press(view, 'Apply');
  await until('the new container', () => run(engine, 'blog-cache-1', 'redis-cli ping').then((answer) => answer.includes('PONG'), () => false), 120_000);
  if ((await startOf('blog-web-1')) !== before) throw new Error('Apply has restarted what did not change');
  say('Apply only starts the new one');
  await sleep(1000);
  await picture('applied');
}

async function comesBack(): Promise<void> {
  await page.reload();
  const before = performance.now();
  await until('it to run again', async () => (await run(await engineOf(page), 'blog-cache-1', 'redis-cli ping')).includes('PONG'), 90_000);
  const engine = await engineOf(page);
  say(`runs again ${since(before)} after a reload`);
  const ports = (await engine.docker.containers.list()).flatMap(({ Names, Ports }) => (Ports ?? []).flatMap(({ PublicPort }) => (PublicPort ? `${Names?.[0]} ${PublicPort}` : [])));
  say(`its ports: ${[...new Set(ports)].join(', ')}`);
}

/** From inside the file. What runs has to go on, and the page of the other container must not look like the app. */
async function wantsATakenPort(): Promise<void> {
  await clickRow('blog');
  const itsPage = await viewOf('project', 'Open in Editor');
  await press(itsPage, 'More', 'button');
  await press(itsPage, 'Edit compose.yaml', 'menuitem');
  await lens('Apply Changes');
  const engine = await engineOf(page);
  const before = await startOf('blog-web-1');
  const override = '/compose.override.yaml';
  const place = { volume: 'blog' };
  const moved = new TextDecoder().decode(await engine.cauldron.files.read(place, override));
  await engine.cauldron.files.write(place, override, new TextEncoder().encode(moved.replace('8081', '8080')));
  await sleep(1000);
  const begun = performance.now();
  await pressLens('Apply Changes');
  await until('the reason in a message', () => inWindow('.notification-toast, .notifications-toasts', 'Port 8080 is taken by nginx. web runs unchanged.'), 60_000);
  say(`says who has the port ${since(begun)} after the click`);
  await lens('Port 8080 is taken by nginx');
  await sleep(1500);
  await picture('taken-port');
  const next = await viewOf('preview', 'localhost:8080 belongs to nginx');
  if ((await startOf('blog-web-1')) !== before) throw new Error('What ran is gone, although nothing could take its place');
  if (!(await run(engine, 'blog-web-1', 'wget -qO- localhost')).includes('nginx')) throw new Error('It does not answer any more');
  say('nothing has changed, and no other page stands next to the file');
  await clickRow('blog');
  const view = await viewOf('project', 'Open in Editor');
  await text(view, 'Port 8080 is taken by nginx. web runs unchanged.');
  await sleep(500);
  await picture('taken-port-in-the-project');
  await press(view, 'More', 'button');
  await press(view, 'Edit compose.yaml', 'menuitem');

  await pressLens('Stop and Retry');
  await until('the new one at this port', async () => (await engine.docker.containers.list()).some(({ Names, Ports }) => Names?.includes('/blog-web-1') && Ports?.some(({ PublicPort }) => PublicPort === 8080)), 120_000);
  await until('its page next to the file', async () => {
    for (const app of next.childFrames()) if (await app.evaluate(() => document.body?.innerText.includes('Welcome to nginx!')).catch(() => false)) return true;
    return false;
  }, 60_000);
  await until('the end of the line above the service', async () => !(await inWindow('.codelens-decoration', 'Port 8080 is taken by nginx')), 5000);
  await until('the end of the message', async () => !(await inWindow('.notification-toast', 'Port 8080 is taken by nginx')), 5000);
  await sleep(1000);
  await picture('has-the-port');
  say(`one click stops nginx, and the app has its port ${since(begun)} after the first one`);
}

/** The Compose file stays as it is, and a file that is in an image changes. */
async function buildsAgain(): Promise<void> {
  const engine = await engineOf(page);
  const place = { volume: 'blog' };
  const write = (path: string, text: string) => engine.cauldron.files.write(place, path, new TextEncoder().encode(text));
  await write('/Site.Dockerfile', 'FROM nginx:alpine\nCOPY site.conf /etc/nginx/conf.d/default.conf\n');
  await write('/site.conf', 'server { listen 80; root nowhere }');
  const compose = new TextDecoder().decode(await engine.cauldron.files.read(place, '/compose.yaml'));
  await write('/compose.yaml', compose.replace('\nvolumes:', '  site:\n    build: { context: ., dockerfile: Site.Dockerfile }\n\nvolumes:'));
  await sleep(1000);
  await pressLens('Apply Changes');
  const state = async () => (await engine.docker.containers.list({ all: true })).find(({ Names }) => Names?.includes('/blog-site-1'))?.State;
  await until('nginx to end because of the mistake', async () => (await state()) === 'exited', 120_000);
  await write('/site.conf', 'server { listen 80; return 200 "it is right"; }');
  await sleep(1000);
  const before = await startOf('blog-web-1');
  await pressLens('Apply Changes');
  await until('the new image', () => run(engine, 'blog-site-1', 'wget -qO- 127.0.0.1').then((answer) => answer.includes('it is right'), () => false), 120_000);
  if ((await startOf('blog-web-1')) !== before) throw new Error('Apply has restarted what did not change');
  say('Apply Changes builds again when a file of the build has changed, and leaves the others alone');
  await picture('built-again');
}

/** One of the lines above a service. */
async function lens(wanted: string) {
  const handle = await until(`the line ${wanted}`, async () => {
    const found = await page.evaluateHandle((wanted: string) => [...document.querySelectorAll('.codelens-decoration a')].find((one) => one.textContent?.includes(wanted)) ?? null, wanted);
    return found.asElement() ?? undefined;
  }, 60_000);
  return handle as import('../../editor/node_modules/puppeteer-core/lib/types.js').ElementHandle<Element>;
}

/** VS Code draws the lines again when something in the file changes, also between the look and the click. */
async function pressLens(wanted: string): Promise<void> {
  await until(`a click on ${wanted}`, async () => (await lens(wanted)).click().then(() => true, () => false), 60_000);
}

function inWindow(where: string, wanted: string): Promise<boolean> {
  return page.evaluate((where: string, wanted: string) => [...document.querySelectorAll(where)].some((one) => one.textContent?.includes(wanted)), where, wanted);
}

/** What runs goes on, and a container with the editor comes next to it. */
async function worksOnIt(): Promise<void> {
  const names = ['blog-web-1', 'blog-db-1', 'blog-cache-1', 'hello-hello-1', 'nginx'];
  const starts = async () => (await Promise.all(names.map(startOf))).join();
  const before = await starts();
  await clickRow('blog');
  const view = await viewOf('project', 'Open in Editor');
  await press(view, 'Open in Editor');
  const begun = performance.now();
  await until('the files in the explorer', async () => {
    // A project has a window of its own.
    for (const frame of page.frames()) if (await frame.evaluate(() => document.querySelector('.explorer-folders-view')?.textContent?.includes('compose.yaml')).catch(() => false)) return true;
    return false;
  }, 120_000);
  const engine = await engineOf(page);
  await until('blog-dev to run', async () => (await engine.docker.containers.list()).some(({ Names }) => Names?.includes('/blog-dev')), 180_000);
  const took = since(begun);
  // Whatever comes after the container to work in must leave them alone, too.
  await sleep(8000);
  if ((await starts()) !== before) throw new Error('Open in Editor has restarted what runs');
  say(`one can work on it after ${took}, and what runs goes on`);
  await picture('work');
}

/** It has a Dockerfile, so its Compose file is not enough alone. */
async function onlyRunsAFolder(): Promise<void> {
  const folder = join(options.out, 'hello');
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder);
  writeFileSync(join(folder, 'compose.yaml'), 'services:\n  hello:\n    build: .\n    ports: ["9000:9000"]\n    env_file: .env\n');
  writeFileSync(join(folder, 'Dockerfile'), 'FROM busybox\nCOPY index.html /www/\nCMD ["httpd", "-f", "-p", "9000", "-h", "/www"]\n');
  writeFileSync(join(folder, 'index.html'), 'It says hello');
  writeFileSync(join(folder, '.env'), 'GREETING=hello\n');
  await editor.command('cauldron.showContainers');
  const list = await viewOf('containers');
  await until('the list', () => row(list, 'blog'));
  await sleep(1000);
  await drop(join(folder, 'compose.yaml'), () => picture('over'));
  await text(list, 'Missing files');
  await sleep(500);
  await picture('not-enough');
  say(`alone: ${await list.evaluate(() => [...document.querySelectorAll('section[aria-label="What is missing"] strong')].map((one) => (one as HTMLElement).innerText).join(' | '))}`);
  await press(list, 'Back');
  await list.waitForSelector('[role="combobox"]');
  await drop(folder, () => picture('over'));
  await press(list, 'Only Run…');
  await text(list, 'built from project folder');
  await until('Run to have the focus', () => list.evaluate(() => (document.activeElement as HTMLElement)?.innerText === 'Run'), 10_000);
  await picture('folder');
  const before = performance.now();
  await page.keyboard.press('Enter');
  await opensAt(9000, 'It says hello');
  say(`a folder with a Dockerfile runs ${since(before)} after Enter`);
  await picture('built');
  await editor.command('cauldron.showContainers');
}

async function startOf(name: string): Promise<string> {
  const { docker } = await engineOf(page);
  return (await docker.containers.inspect(name)).State.StartedAt;
}

function since(before: number): string {
  return `${((performance.now() - before) / 1000).toFixed(1)} s`;
}
