// The list of containers, as somebody uses it in a story.
import { resolve } from 'node:path';
import { sleep, until } from '../../editor/tests/harness.mjs';
import type { CDPSession, ElementHandle, Frame, Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';

export function listOn(page: Page) {
  /** A view of ours that somebody can see, in whichever frame it is. */
  const viewOf = async (name: string, text = ''): Promise<Frame> =>
    (await until(`the view ${name}`, async () => {
      for (const frame of page.frames()) {
        if (await frame.evaluate((name: string, text: string) => document.body?.dataset.view === name && document.body.innerText.includes(text), name, text).catch(() => false)) return frame;
      }
      return undefined;
    }, 90_000)) as Frame;

  const text = (frame: Frame, wanted: string, ms = 60_000): Promise<unknown> => until(wanted, () => frame.evaluate((wanted: string) => document.body.innerText.includes(wanted), wanted), ms);

  const row = (frame: Frame, name: string): Promise<string> =>
    frame.$$eval('[data-row]', (all, name) => all.map((row) => (row as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ')).find((text) => text.startsWith(name)) ?? '', name);

  return {
    viewOf,
    text,
    row,
    async press(frame: Frame, name: string, role = 'button'): Promise<void> {
      await (await frame.waitForSelector(`::-p-aria([name="${name}"][role="${role}"])`, { timeout: 30_000 }))!.click();
    },
    /** Its page opens in another tab. */
    async clickRow(name: string): Promise<void> {
      const list = await viewOf('containers');
      await until(`the row of ${name}`, () => row(list, name));
      await list.evaluate((name: string) => [...document.querySelectorAll('[data-row]')].find((row) => (row as HTMLElement).innerText.startsWith(name))!.dispatchEvent(new MouseEvent('click', { bubbles: true })), name);
    },
    /** As from the Finder, into the middle of the list. */
    async drop(path: string, whileOver?: () => Promise<unknown>): Promise<void> {
      const session = await page.createCDPSession();
      const { x, y } = await page.evaluate(() => {
        const { left, top, width, height } = document.querySelector('.part.editor')!.getBoundingClientRect();
        return { x: left + width / 4, y: top + height / 2 };
      });
      const data = { items: [], files: [resolve(path)], dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'dragOver'] as const) {
        await session.send('Input.dispatchDragEvent', { type, x, y, data });
        await sleep(300);
      }
      await whileOver?.();
      await session.send('Input.dispatchDragEvent', { type: 'drop', x, y, data });
      await session.detach();
    },
    /** Answers the dialog that `open` brings up. Page.waitForFileChooser() only hears of the page itself, and a view has a process of its own. */
    async answer(frame: Frame, open: () => Promise<void>, path: string): Promise<void> {
      const { client } = frame as unknown as { client: CDPSession };
      await client.send('Page.setInterceptFileChooserDialog', { enabled: true });
      const opened = new Promise<number>((done) => client.once('Page.fileChooserOpened', ({ backendNodeId }) => done(backendNodeId!)));
      await open();
      const backendNodeId = await Promise.race([opened, sleep(10_000).then(() => Promise.reject(new Error('The browser asks for no file')))]);
      await client.send('DOM.setFileInputFiles', { files: [resolve(path)], backendNodeId });
    },
    /** Chooses something from the menu of a row. */
    async choose(name: string, entry: string): Promise<void> {
      const list = await viewOf('containers');
      await until(`the row of ${name}`, () => row(list, name));
      const cell = await list.evaluateHandle((name: string) => [...document.querySelectorAll('[data-row]')].find((row) => (row as HTMLElement).innerText.startsWith(name))!, name);
      await (cell as ElementHandle<Element>).click({ button: 'right' });
      await (await list.waitForSelector(`::-p-aria([name="${entry}"][role="menuitem"])`))!.click();
    },
    /** A click on the port in the list shows this page. */
    async opensAt(port: number, wanted: string): Promise<void> {
      const list = await viewOf('containers');
      const link = await list.waitForSelector(`a[href="http://localhost:${port}/"]`, { visible: true, timeout: 180_000 });
      await link!.click();
      await until(wanted, async () => {
        for (const frame of page.frames()) if (await frame.evaluate((wanted: string) => document.body?.innerText.includes(wanted), wanted).catch(() => false)) return true;
        return false;
      }, 60_000);
    },
  };
}
