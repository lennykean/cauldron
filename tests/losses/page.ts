// Cauldron in a page of a headless browser with a profile of its own. It can end in all the ways in which a day ends.
import { once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import launcher from '../../editor/node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';
import type { Browser, Page, PuppeteerNode } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import type { Cauldron as Engine } from '../../core/web/cauldron.ts';
import { serve, type Daemon } from '../../core/web/daemon.ts';
import { startServer } from '../../server/serve.ts';
import { cacheDir } from '../../tools/cache.ts';
import { chromePath } from '../../tools/chrome.ts';
import { prepareProfile } from '../../tools/profile.ts';
import { tree } from '../src/paths.ts';
import { portOf } from '../story/engine.ts';
import { request, type Cauldron } from './cauldron.ts';
import type { PowerDisk } from './power.ts';

/** Its types are in another file, as if it was another library. */
const puppeteer = launcher as unknown as PuppeteerNode;
/** How long a start may take, in milliseconds. */
const PATIENCE = 240_000;

export interface PageOptions {
  profile: string;
  socket: string;
  /** That of the data, if the profile is from another run. */
  port?: number;
  /** Another build of the page. */
  folder?: string;
  /** The program of another browser. */
  browser?: string;
  /** The disk with the profile. With one, the page always ends because the PC loses its power. */
  powerOf?: PowerDisk;
  /** A folder on the disk with the profile, if that is not this Mac's own. */
  on?: string;
}

export interface CauldronPage extends Cauldron {
  /** The page that is open now. */
  readonly page: Page;
  /** What it has written to the console, since the last start. */
  readonly log: readonly string[];
  /** Leaves this much room in the browser's storage, in bytes. Without a number, there is as much as usual. */
  leaveRoom(bytes?: number): Promise<void>;
  close(): Promise<void>;
}

/**
 * All starts use the same server. The browser keeps data by the address of a page, so with another port, everything
 * would seem to be gone.
 */
export async function inPage({ profile, socket, port = 0, folder = join(tree, 'editor/dist/web'), browser: program, powerOf: disk, on }: PageOptions): Promise<CauldronPage> {
  const mirrors = process.env.CAULDRON_MIRROR ? { 'docker.io': `http://${process.env.CAULDRON_MIRROR}` } : undefined;
  const server = await startServer({ folder, port, mirrors, disk: on, cache: join(cacheDir, 'editor/tmp-registry') });
  let browser: Browser | undefined;
  let page: Page | undefined;
  let daemon: Daemon | undefined;
  /** The page loads again on its own after a reload. */
  let isLoading = false;
  let log: string[] = [];

  const open = async (): Promise<Page> => {
    browser ??= await puppeteer.launch({
      executablePath: program ?? (await chromePath()),
      userDataDir: await prepareProfile(profile, program),
      headless: true,
      pipe: true,
      defaultViewport: { width: 1400, height: 900 },
      args: ['--no-first-run', '--no-default-browser-check', '--disable-component-update', '--disable-background-networking'],
    });
    const tab = await browser.newPage();
    tab.on('console', (message) => log.push(`${message.type()}: ${message.text()}`));
    tab.on('pageerror', (error) => log.push(`uncaught: ${(error as Error).stack ?? error}`));
    // "Leave site?"
    tab.on('dialog', (dialog) => void dialog.accept().catch(() => {}));
    return tab;
  };

  const start = async (): Promise<void> => {
    log = [];
    const deadline = performance.now() + PATIENCE;
    page ??= await open();
    const tab = page;
    if (!isLoading) await tab.goto(`${server.origin}/`, { waitUntil: 'domcontentloaded' });
    isLoading = false;
    for (;;) {
      // The page loads itself again if its files are broken, see tests/story/broken-files.ts. Then nobody answers here.
      const { promise: again, resolve: leaves } = Promise.withResolvers<'again'>();
      const onLeaving = (frame: unknown) => frame === tab.mainFrame() && leaves('again');
      tab.on('framenavigated', onLeaving);
      const mine = await serve({ connect: async () => ({ port: await connect(tab, deadline), disconnect() {} }) } as unknown as Engine, { socket });
      daemon = mine;
      try {
        const patience = AbortSignal.timeout(Math.ceil(Math.max(1, deadline - performance.now())));
        const answer = await Promise.race([
          request(self, 'GET', '/_ping').catch((error: Error) => Promise.race([again, sleep(1000).then(() => Promise.reject(error))])),
          once(patience, 'abort').then(() => Promise.reject(new Error('The engine does not answer'))),
          again,
        ]);
        if (answer === 'again') {
          await mine.close().catch(() => {});
          continue;
        }
        if (answer.status !== 200) throw new Error(`The engine answers with ${answer.status}`);
        return;
      } catch (error) {
        const text = await tab.evaluate(() => document.body.innerText).catch(() => '');
        throw new Error(`${(error as Error).message}\nThe page says: ${text.slice(0, 1000)}\nIts log:\n${log.slice(-20).join('\n')}`);
      } finally {
        tab.off('framenavigated', onLeaving);
      }
    }
  };

  /** The shared worker of the page is there a moment after the page. */
  const connect = async (tab: Page, deadline: number): Promise<MessagePort> => {
    while (!tab.browser().targets().some((target) => target.type() === 'shared_worker')) {
      if (performance.now() > deadline) throw new Error('The page has no engine');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    try {
      return await portOf(tab);
    } catch (error) {
      // The page loads itself again if its files are broken, see tests/story/broken-files.ts.
      if (performance.now() > deadline || !/context was destroyed|Cannot find context|detached/.test((error as Error).message)) throw error;
      return connect(tab, deadline);
    }
  };

  const killed = async (tab: Page): Promise<void> => {
    const process_ = tab.browser().process()!;
    const exit = once(process_, 'exit');
    process.kill(-process_.pid!, 'SIGKILL');
    await exit;
    browser = page = undefined;
  };
  const everyDay: Record<string, (tab: Page) => Promise<void>> = {
    /** All processes of the browser at once. */
    killed,
    /** Only the process of the page, as when it runs out of memory. */
    async crashed(tab) {
      const crash = once(tab as never, 'error');
      const session = await tab.createCDPSession();
      session.send('Page.crash').catch(() => {});
      await crash;
      await tab.close();
      page = undefined;
    },
    async closed(tab) {
      const close = once(tab as never, 'close');
      await tab.close({ runBeforeUnload: true });
      await close;
      page = undefined;
    },
    async reloaded(tab) {
      await tab.reload({ waitUntil: 'domcontentloaded' });
      isLoading = true;
    },
    /** To another page in the same tab. The next start comes back. */
    async left(tab) {
      await tab.goto('about:blank');
    },
    /** With the menu, or because the PC shuts down. */
    async quit(tab) {
      await tab.browser().close();
      browser = page = undefined;
    },
  };

  const ways: typeof everyDay = !disk ? everyDay : {
    async power(tab) {
      // From here on, nothing is confirmed any more. What the system still has in memory stays there.
      process.kill(-tab.browser().process()!.pid!, 'SIGSTOP');
      disk.cut();
      await killed(tab);
      disk.start();
    },
  };

  const end = async (way: string): Promise<number> => {
    const at = performance.now();
    if (page) await (ways[way] ?? killed)(page);
    await daemon?.close().catch(() => {});
    daemon = undefined;
    return at;
  };

  const self: CauldronPage = {
    socket,
    ways: Object.keys(ways),
    get page() {
      return page!;
    },
    get log() {
      return log;
    },
    start,
    end,
    async leaveRoom(bytes) {
      const session = await page!.createCDPSession();
      const usage = await page!.evaluate(async () => (await navigator.storage.estimate()).usage!);
      await session.send('Storage.overrideQuotaForOrigin', { origin: server.origin, ...(bytes !== undefined && { quotaSize: usage + bytes }) });
      // The limit ends together with the session.
      if (bytes === undefined) await session.detach();
    },
    async close() {
      await browser?.close();
      await server.close();
    },
  };
  return self;
}
