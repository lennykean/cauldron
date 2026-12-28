// Opens views in the workbench, with an engine in the page and a stand-in for the machine.

import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as base, chromium, type BrowserContext, type FrameLocator, type Locator, type Page } from '@playwright/test';
import type { Action, Shown, ViewName } from '../src/protocol.ts';

export { expect } from '@playwright/test';

interface Options {
  /** Compose fixtures, separated by commas. An empty string starts the engine without images. */
  run?: string;
  /** Gives them a past of two and a half hours. */
  story?: boolean;
  theme?: string;
  size?: { width: number; height: number };
  /** Less than 1 makes projects faster than on a good Mac. */
  pace?: number;
  /** The browser can delete everything. */
  unkept?: boolean;
  /** How many programs the browser has room for. */
  room?: number | 'lost';
  /** Let the real engine answer `/environments` instead of the workbench stand-in. */
  realProjects?: boolean;
}

export class Workbench {
  readonly page: Page;
  constructor(page: Page) {
    this.page = page;
  }

  /** Opens a view, and waits for the fixtures to start. */
  async open(view: ViewName, params: object = {}, { run = 'stack', story = false, theme = 'dark-2026', size, pace = 0.1, unkept = false, room, realProjects = false }: Options = {}): Promise<FrameLocator> {
    if (size) await this.page.setViewportSize(size);
    const query = new URLSearchParams({ theme, run, pace: String(pace), plain: '1', ...(story && { story: '1' }), ...(unkept && { unkept: '1' }), ...(room && { room: String(room) }), ...(realProjects && { 'real-projects': '1' }) });
    // Only another hash would not load the page again.
    await this.page.goto('about:blank');
    await this.page.goto(`${process.env.WORKBENCH}?${query}#${view}/${encodeURIComponent(JSON.stringify(params))}`);
    // The page loads its theme first, and nothing of this is there before that.
    await this.page.waitForFunction(() => 'docker' in window);
    await this.page.evaluate(() => (window as unknown as { ready: Promise<unknown> }).ready);
    return this.view;
  }

  /** The view in front. */
  get view(): FrameLocator {
    return this.page.frameLocator('iframe:not([hidden])');
  }

  /** The line of a project or of a container. */
  row(name: string): Locator {
    return this.view.getByRole('row').filter({ has: this.page.getByRole('gridcell', { name, exact: true }) });
  }

  /** Whatever somebody types into the field, and Enter. */
  async enter(text: string): Promise<void> {
    await this.view.getByRole('combobox').fill(text);
    await this.page.keyboard.press('Enter');
  }

  /** Brings a tab to the front. The tests do not show the bar with the tabs, so nobody can click there. */
  async turnTo(title: string): Promise<FrameLocator> {
    await this.page.locator('nav button', { hasText: title }).evaluate((button: HTMLButtonElement) => button.click());
    return this.view;
  }

  /** What the views have asked the editor for. */
  done(): Promise<Action[]> {
    return this.page.evaluate(async () => {
      // Messages to a window arrive in order. After this one, everything that a view has said is there.
      await new Promise<void>((resolve) => {
        const arrived = ({ source }: MessageEvent) => {
          if (source !== window) return;
          removeEventListener('message', arrived);
          resolve();
        };
        addEventListener('message', arrived);
        postMessage(null, location.origin);
      });
      return (window as unknown as { done: Action[] }).done;
    });
  }

  async opened(view: ViewName): Promise<Shown['params'] | undefined> {
    const action = (await this.done()).findLast((action) => action.action === 'open' && action.view === view);
    return (action as { params: Shown['params'] } | undefined)?.params;
  }
}

export const test = base.extend<{ workbench: Workbench }, { profile: BrowserContext }>({
  // Chromium only stores files properly in a profile on disk.
  profile: [
    async ({}, use) => {
      const folder = await mkdtemp(join(tmpdir(), 'cauldron-views-'));
      // Playwright cannot load a module from outside of this folder.
      execFileSync(process.execPath, [join(import.meta.dirname, '../../tools/profile.ts'), folder], { stdio: 'inherit' });
      const context = await chromium.launchPersistentContext(folder, { executablePath: process.env.CAULDRON_CHROME, viewport: { width: 1200, height: 800 }, deviceScaleFactor: 2 });
      await use(context);
      await context.close();
      await rm(folder, { recursive: true, force: true });
    },
    { scope: 'worker' },
  ],
  workbench: async ({ profile }, use, { titlePath }) => {
    const page = await profile.newPage();
    const errors: string[] = [];
    page.on('pageerror', ({ message, stack }) => errors.push(stack || message));
    await use(new Workbench(page));
    await page.close();
    if (errors.length > 0) throw new Error(`Errors on the page of "${titlePath.at(-1)}":\n${errors.join('\n')}`);
  },
});
