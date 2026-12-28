// Starts what the tests need: the server, Chrome, a page with a stand-in for the machine, and the
// way from there to real servers on this PC.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import puppeteer, { type Browser, type Frame, type Page, type Target } from 'puppeteer-core';
import { createWebSocketStream, WebSocketServer } from 'ws';
import { startServer } from '../../server/serve.ts';
import { chromePath } from '../../tools/chrome.ts';
import { prepareProfile } from '../../tools/profile.ts';
import type { TestPage } from './page/main.ts';

declare global {
  interface Window {
    page: TestPage;
  }
}

export interface Rig {
  /** Another one after a restart. */
  readonly browser: Browser;
  /** Such as `http://cauldron.localhost:50123`. */
  home: string;
  /** The address of a published port in the browser. */
  at(port: number, target?: string): string;
  /** Opens the page with the machine. */
  openHome(published: Record<number, number>, projects?: Record<number, string>): Promise<Page>;
  /** Closes the browser and opens it again with the same profile and its last tabs. */
  restart(): Promise<void>;
  close(): Promise<void>;
}

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));

/** Leads `ws://127.0.0.1:RELAY/1234` to port 1234 of this PC. */
async function startRelay(): Promise<WebSocketServer> {
  const relay = new WebSocketServer({ host: '127.0.0.1', port: 0, verifyClient: ({ req }, done) => {
    const socket = net.connect({ port: Number(req.url!.slice(1)), host: '127.0.0.1', noDelay: true });
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false, 502));
    Object.assign(req, { target: socket });
  } });
  relay.on('connection', (client, request) => {
    const { target } = request as unknown as { target: net.Socket };
    const stream = createWebSocketStream(client);
    stream.on('error', () => target.destroy());
    stream.on('close', () => target.destroy());
    target.on('error', () => client.close());
    target.on('close', () => client.close());
    stream.pipe(target).pipe(stream);
  });
  await new Promise((resolve) => relay.once('listening', resolve));
  return relay;
}

/** Shows what goes wrong in service workers, which no page tells. Set WATCH_WORKERS=1 for it. */
async function watchWorker(target: Target): Promise<void> {
  const session = await target.createCDPSession();
  session.on('Runtime.exceptionThrown', ({ exceptionDetails: { exception, text } }) => console.log(`  [worker] ${exception?.description ?? text}`));
  session.on('Runtime.consoleAPICalled', ({ args }) => console.log(`  [worker] ${args.map(({ value, description }) => value ?? description).join(' ')}`));
  await session.send('Runtime.enable');
}

export async function startRig(): Promise<Rig> {
  const folder = mkdtempSync(path.join(tmpdir(), 'cauldron-preview-'));
  await build({ entryPoints: [here('page/main.ts'), here('page/worker.ts')], outdir: folder, bundle: true, format: 'esm', target: 'chrome137', logLevel: 'warning' });
  writeFileSync(path.join(folder, 'index.html'), `<!doctype html><title>Cauldron</title><iframe width="800" height="500"></iframe><script type="module" src="main.js"></script>`);
  const server = await startServer({ folder, port: 0, cache: path.join(folder, 'cache') });
  const relay = await startRelay();
  const launch = async (...args: string[]) => {
    const browser = await puppeteer.launch({ executablePath: await chromePath(), headless: true, userDataDir: await prepareProfile(path.join(folder, 'profile')), args: ['--no-first-run', ...args] });
    // Chrome does not start a service worker again after a stop while somebody watches it.
    if (process.env.WATCH_WORKERS) {
      browser.on('targetcreated', (target) => void (target.type() === 'service_worker' && watchWorker(target).catch(() => {})));
    }
    return browser;
  };
  let browser = await launch();
  const { port } = relay.address() as AddressInfo;
  return {
    get browser() {
      return browser;
    },
    home: server.origin,
    at: (preview, target = '/') => `http://${preview}.${new URL(server.origin).host}${target}`,
    async openHome(published, projects) {
      const page = await browser.newPage();
      page.on('pageerror', (error) => console.log(`  [error] ${(error as Error).message}`));
      await page.goto(`${server.origin}/`);
      await page.waitForFunction(() => 'page' in window);
      await page.evaluate((relay, published, projects) => {
        window.page.start(relay);
        return window.page.publish(published, projects);
      }, `ws://127.0.0.1:${port}`, published, projects);
      return page;
    },
    async restart() {
      await browser.close();
      browser = await launch('--restore-last-session');
    },
    async close() {
      await browser.close();
      relay.close();
      await server.close();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}

/** Shows an app in the page's frame, and returns the frame when `address` has loaded. */
export async function show(page: Page, address: string): Promise<Frame> {
  await page.evaluate((address) => void window.page.view.open(address), address);
  return waitForFrame(page, address);
}

/** The app's frame, once it is at this address and its scripts have run. */
export async function waitForFrame(page: Page, address: string): Promise<Frame> {
  const { port, pathname, search } = new URL(address);
  const frame = await page.waitForFrame((frame) => {
    const url = URL.parse(frame.url());
    return url !== null && url.hostname === `${port || 80}.cauldron.localhost` && url.pathname + url.search === pathname + search;
  }, { timeout: 15_000 });
  await frame.waitForFunction(() => document.readyState === 'complete');
  return frame;
}
