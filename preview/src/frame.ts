// Runs in the hidden frame that the page with the machine keeps for each preview. The frame is on the
// preview's origin, so the service worker there can talk to it, and it passes the channel on.
//
// This file is served on its own, without its types. It can only import types.

import type { FromFrame, ToFrame, ToPage } from './messages.ts';

(async () => {
  const home = location.origin.replace(/\/\/\d+\./, '//');
  const tell = (message: FromFrame, ports: readonly MessagePort[] = []) => window.parent.postMessage(message, home, [...ports]);
  let held: Promise<void> | null = null;
  navigator.serviceWorker.onmessage = async ({ data, ports }: MessageEvent<ToFrame | ToPage>) => {
    if (data.type === 'connect') {
      // The browser releases it when this frame is gone. That is how others notice.
      held ??= new Promise((resolve) => void navigator.locks.request(data.lock, () => (resolve(), new Promise(() => {}))));
      await held;
      return tell({ type: 'cauldron-preview-connect' }, ports);
    }
    // The machine is on another origin, and cannot see the locks of this one.
    if (data.type === 'watch') return void navigator.locks.request(data.lock, () => ports[0]!.postMessage('gone'));
    // The worker tells all its pages which ports are published. This one does not need to know.
    if (data.type !== 'cookies') return;
    for (const cookie of data.cookies) document.cookie = cookie;
    ports[0]!.postMessage('done');
  };
  await navigator.serviceWorker.register('/');
  await navigator.serviceWorker.ready;
  tell({ type: 'cauldron-preview-ready' });
})();
