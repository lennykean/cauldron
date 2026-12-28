// Runs the built extension in Chrome for Testing: headless, and with a profile that is deleted afterwards.

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer, { type Browser, type Page, type WebWorker } from 'puppeteer-core';
import { chromePath } from '../../tools/chrome.ts';
import { prepareProfile } from '../../tools/profile.ts';
import { eventually, PATIENCE } from './docker.ts';

const ROOT = join(import.meta.dirname, '..');

export interface TestBrowser {
  browser: Browser;
  background: WebWorker;
  /** The real side panel, opened with the button in Chrome's toolbar. */
  panel: Page;
  /** Opens it again after somebody has closed it. */
  openPanel(): Promise<Page>;
  close(): Promise<void>;
}

/** With the address of the development proxy, the extension shows a real Docker. Without one, it uses its own engine. */
export async function openExtension({ proxy, args = [] }: { proxy?: string; /** For Chrome. */ args?: string[] } = {}): Promise<TestBrowser> {
  const profile = await mkdtemp(join(tmpdir(), 'cauldron-profile-'));
  const browser = await puppeteer.launch({
    executablePath: await chromePath(),
    headless: true,
    pipe: true,
    userDataDir: await prepareProfile(profile),
    enableExtensions: [join(ROOT, 'dist/chrome-mv3')],
    // Changing the size of a side panel with Puppeteer leads to wrong pictures, so Chrome's own
    // options have to do that.
    defaultViewport: null,
    args: [
      '--window-size=1200,1000', '--force-device-scale-factor=2', '--disable-component-update', '--disable-background-networking',
      // Without WebGL, the editor's terminal consists of elements with text, and tests can read it.
      '--disable-3d-apis',
      ...args,
    ],
  });
  const close = async () => {
    await browser.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  try {
    const [extension] = [...(await browser.extensions()).values()];
    // The button only opens the panel once the extension's background has set that up.
    const background = await eventually('the background of the extension', async () => (await extension!.workers())[0]);
    await eventually('the toolbar button', () => background.evaluate(async () => (await chrome.sidePanel.getPanelBehavior()).openPanelOnActionClick));
    if (proxy) await background.evaluate((proxy) => chrome.storage.local.set({ proxy }), proxy);
    const openPanel = async () => {
      await extension!.triggerAction((await browser.pages())[0]!);
      const target = await browser.waitForTarget((target) => target.url().endsWith('/sidepanel.html'), { timeout: PATIENCE });
      return (await target.asPage())!;
    };
    return { browser, background, panel: await openPanel(), openPanel, close };
  } catch (error) {
    await close();
    throw error;
  }
}
