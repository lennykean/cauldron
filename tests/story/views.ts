// Our own views in the page: where they are, and what somebody answers there.
import type { Frame, Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { sleep, until } from '../../editor/tests/harness.mjs';

/** The key of VS Code's shortcuts, which is another one on a Mac. */
export const MAIN_KEY = process.platform === 'darwin' ? 'Meta' : 'Control';

/** The one that has this text in it, in whichever frame it is: a project opens in a frame of its own. */
export async function viewOf(page: Page, name: string, text = ''): Promise<Frame> {
  const found = await until(`the view ${name}`, async () => {
    for (const frame of page.frames()) {
      const isIt = frame.evaluate((name: string, text: string) => document.body?.dataset.view === name && document.body.innerText.includes(text), name, text).catch(() => false);
      // A frame that is just going away can stay without an answer for ever.
      if (await Promise.race([isIt, sleep(2000).then(() => false)])) return frame;
    }
    return undefined;
  }, 90_000);
  return found as Frame;
}

/** What the question of the page Space says, about removing this thing. */
export async function questionAbout(page: Page, name: string): Promise<{ text: string; answer(button: string): Promise<void> }> {
  const title = name ? `Remove “${name}”` : 'Remove ';
  const view = await viewOf(page, 'space', title);
  const selector = name ? `dialog[aria-label="${title}"]` : 'dialog[aria-label^="Remove "]';
  const dialog = (await view.waitForSelector(`${selector}:not(:has(button:disabled))`, { timeout: 10_000 }))!;
  return {
    text: await dialog.evaluate((it) => (it as HTMLElement).innerText),
    answer: async (button) => (await dialog.waitForSelector(`::-p-aria([name="${button}"][role="button"])`, { timeout: 5000 }))!.click(),
  };
}
