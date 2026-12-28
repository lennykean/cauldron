import { browser } from 'wxt/browser';

type Page = 'editor.html' | 'everything.html';

export async function findOpenTab(page: Page) {
  const url = new URL(`/${page}`, location.href).href;
  const contexts = await browser.runtime.getContexts({ contextTypes: ['TAB'] });
  return contexts.find(({ documentUrl }) => documentUrl === url || documentUrl?.startsWith(`${url}?`));
}

/** Recovery runs in its own tab. A retained editor may still be waiting behind a modal. */
export async function openTab(page: Page): Promise<void> {
  const open = await findOpenTab(page);
  if (!open) return void (await browser.tabs.create({ url: new URL(`/${page}`, location.href).href }));
  await browser.tabs.update(open.tabId, { active: true });
  await browser.windows.update(open.windowId, { focused: true });
}
