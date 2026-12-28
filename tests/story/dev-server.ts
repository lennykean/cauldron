// The first thing that somebody does with a front end: a new project with Vite, `npm run dev`, and a click on the
// address that it prints. After that, whatever listens on localhost shows, on either address, and in every preview.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/dev-server.ts --out FOLDER
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import type { ElementHandle, Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, run } from './containers.ts';
import { inFront, type ProjectWindow } from './story.ts';
import { viewOf } from './views.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'dev-server') } } });
mkdirSync(options.out, { recursive: true });

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 850 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
const CONTAINER = 'shelf-dev';
/** VS Code follows a link in the terminal with another key on a Mac. */
const FOLLOW = process.platform === 'darwin' ? 'Meta' : 'Control';
/** What each kind of preview has beside the app: that of VS Code, and ours. */
const PREVIEWS = { 'Simple Browser': '.url-input', 'the preview': '[aria-label="Address"]' };
type Kind = keyof typeof PREVIEWS;
const KINDS = Object.keys(PREVIEWS) as Kind[];
let code = 0;
try {
  const project = await begins();
  await clicksTheAddress(project);
  await bothShowIt(project);
  await everyAddress(project);
  await stopsAndComesBack(project);
  await nothingAfterAReload();
} catch (error) {
  code = 1;
  say(`FAILED at ${page.url()}: ${error instanceof Error ? error.stack : error}`);
  // A broken emulator says so there.
  console.log(editor.log.slice(-40).join('\n'));
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function begins(): Promise<ProjectWindow> {
  const list = await viewOf(page, 'containers');
  await (await list.waitForSelector('::-p-aria([name="Node.js"][role="button"])', { timeout: 20_000 }))!.click();
  await page.keyboard.type('shelf');
  await sleep(300);
  await page.keyboard.press('Enter');
  await until('the project to open', () => new URL(page.url()).searchParams.get('project') === 'shelf', 60_000);
  const engine = await engineOf(page);
  await until('its container', async () => (await engine.docker.containers.list()).some(({ Names }) => Names?.includes(`/${CONTAINER}`)), 240_000);
  const project = await inFront(page);
  await project.typeInTerminal('npm create --yes vite@latest web -- --template react-ts --no-interactive && cd web && npm install && npm run dev\r');
  await until('Vite', async () => /Local:\s+http:\/\/localhost:5173\//.test(await project.terminal()), 300_000);
  say('Vite says where it is');
  return project;
}

/** With the mouse, as a person. */
async function clicksTheAddress({ view }: ProjectWindow): Promise<void> {
  const line = await until('the address', async () => {
    for (const part of await view.$$('.terminal-wrapper.active .xterm-rows > div span')) {
      if (/5173/.test((await part.evaluate((it) => it.textContent)) ?? '')) return part as ElementHandle<Element>;
    }
    return undefined;
  });
  const { x, y, width, height } = (await line.boundingBox())!;
  const middle = [x + width / 2, y + height / 2] as const;
  await page.mouse.move(middle[0] - 4, middle[1]);
  await sleep(800);
  await page.keyboard.down(FOLLOW);
  await page.mouse.move(...middle);
  await sleep(500);
  await page.mouse.click(...middle);
  await page.keyboard.up(FOLLOW);
  const before = performance.now();
  await shows('Simple Browser', 5173, 'Get started');
  say(`a click on the address shows the app after ${((performance.now() - before) / 1000).toFixed(1)} s`);
  await picture('clicked');
}

async function bothShowIt(project: ProjectWindow): Promise<void> {
  await open(project, 'the preview', 5173);
  for (const kind of KINDS) await (await shows(kind, 5173, 'Get started')).evaluate(() => void ((globalThis as { mark?: boolean }).mark = true));
  await run(await engineOf(page), CONTAINER, `sed -i 's/Get started/My shelf of books/' /workspaces/shelf/web/src/App.tsx`);
  for (const kind of KINDS) {
    const app = await shows(kind, 5173, 'My shelf of books');
    if (!(await app.evaluate(() => (globalThis as { mark?: boolean }).mark))) throw new Error(`${kind} has loaded the whole page again`);
  }
  say('both previews have it, and a change arrives in both without loading the page again');
  await picture('both');
}

/** Vite only listens on ::1 by itself, and others only on 127.0.0.1. */
async function everyAddress(project: ProjectWindow): Promise<void> {
  const engine = await engineOf(page);
  for (const [address, port] of [['127.0.0.1', 6101], ['::1', 6102], ['0.0.0.0', 6103], ['::', 6104]] as const) {
    const server = `require("http").createServer((q, a) => { a.setHeader("content-type", "text/html"); a.end("<h1>At ${address}</h1>") }).listen(${port}, "${address}", () => console.log("it listens"))`;
    const pid = (await run(engine, CONTAINER, `setsid node -e '${server}' > /tmp/${port}.log 2>&1 </dev/null & echo $!`)).trim();
    try {
      const log = await until(`the server at ${address}`, () => run(engine, CONTAINER, `cat /tmp/${port}.log`));
      if (!log.includes('it listens')) throw new Error(`The server at ${address} has not begun: ${log}`);
      for (const kind of KINDS) {
        await open(project, kind, port);
        await shows(kind, port, `At ${address}`);
      }
    } finally {
      await run(engine, CONTAINER, `kill ${pid} 2>/dev/null || true`).catch(() => {});
    }
  }
  say('both show servers at 127.0.0.1, ::1, 0.0.0.0 and ::');
}

async function stopsAndComesBack(project: ProjectWindow): Promise<void> {
  for (const kind of KINDS) await open(project, kind, 5173);
  await shows('the preview', 5173, 'My shelf of books');
  await endVite();
  await previewSaysNothing();
  await open(project, 'Simple Browser', 5173);
  await simpleBrowserSaysNothing();
  await picture('stopped');
  await project.typeInTerminal('clear; npm run dev\r');
  await until('Vite again', async () => /Local:\s+http:\/\/localhost:5173\//.test(await project.terminal()), 120_000);
  for (const kind of KINDS) await shows(kind, 5173, 'My shelf of books');
  say('when Vite stops, both say that nothing answers, and when it is back, both show it');
}

/** The next morning, the previews are there, and Vite is not. */
async function nothingAfterAReload(): Promise<void> {
  await endVite();
  await sleep(3000);
  await page.reload();
  await until('the project', async () => (await inFront(page)).tabs(), 60_000);
  await simpleBrowserSaysNothing();
  await previewSaysNothing();
  say('after a reload without Vite, both say that nothing answers, and none of them waits for Cauldron');
  await picture('reloaded');
}

async function endVite(): Promise<void> {
  const { view, terminal } = await inFront(page);
  await until('the terminal', async () => {
    await view.click('.terminal-wrapper.active');
    return view.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
  });
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyC');
  await page.keyboard.up('Control');
  await until('the end of Vite', async () => /[#$] *$/.test(await terminal()));
}

async function simpleBrowserSaysNothing(): Promise<void> {
  await until('Simple Browser to say that nothing answers', async () => {
    const texts = await Promise.all((await appsIn('Simple Browser')).map(textOf));
    return texts.some((text) => text.includes('Nothing answers at localhost:5173'));
  }, 60_000);
}

async function previewSaysNothing(): Promise<void> {
  await until('the preview to offer recovery for port 5173', async () => {
    for (const app of await appsIn('the preview')) {
      const ready = await app.parentFrame()?.evaluate(() => {
        const actions = Array.from(document.querySelectorAll('button:enabled'), (button) => button.textContent?.trim());
        return document.querySelector('h1')?.textContent === 'No server listening on port 5173' && actions.includes('Run Task…') && actions.includes('Open Terminal');
      }).catch(() => false);
      if (ready) return true;
    }
    return false;
  }, 60_000);
}

function open({ command }: ProjectWindow, kind: Kind, port: number): Promise<unknown> {
  if (kind === 'Simple Browser') return command('simpleBrowser.show', `http://${port}.${new URL(page.url()).host}/`);
  return command('cauldron.show', { view: 'preview', params: { address: `http://localhost:${port}/` } }, { beside: true });
}

function textOf(frame: Frame): Promise<string> {
  return frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
}

/** The frames right inside a preview of this kind. */
async function appsIn(kind: Kind): Promise<Frame[]> {
  const found: Frame[] = [];
  for (const frame of page.frames() as Frame[]) {
    const around = frame.parentFrame();
    if (around && (await around.$(PREVIEWS[kind]).catch(() => null))) found.push(frame);
  }
  return found;
}

function shows(kind: Kind, port: number, text: string): Promise<Frame> {
  return until(`${kind} to show "${text}" at port ${port}`, async () => {
    for (const app of await appsIn(kind)) {
      if (app.url().startsWith(`http://${port}.`) && (await textOf(app)).includes(text)) return app;
    }
    return undefined;
  }, 45_000);
}
