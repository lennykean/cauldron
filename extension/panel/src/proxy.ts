// For work on the panel and the editor with a real Docker: the address of the development proxy. Without one,
// both use the engine. To begin, open the editor's page with the address after the #, as in editor.html#http://…

import { browser } from 'wxt/browser';

export async function loadProxy(): Promise<string | undefined> {
  const { proxy } = await browser.storage.local.get<{ proxy?: string }>('proxy');
  return proxy;
}

export async function saveProxy(address?: string): Promise<void> {
  if (address) await browser.storage.local.set({ proxy: address });
  else await browser.storage.local.remove('proxy');
}

/** Reports every change, also one that another page has made. Returns a function that ends this. */
export function watchProxy(changed: (address?: string) => void): () => void {
  const listener = ({ proxy }: Record<string, { newValue?: unknown }>) => {
    if (proxy) changed(proxy.newValue as string | undefined);
  };
  browser.storage.local.onChanged.addListener(listener);
  return () => browser.storage.local.onChanged.removeListener(listener);
}
