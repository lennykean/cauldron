// Runs when somebody opens a preview before the service worker is there: installs it, and loads the
// page again. Everything after that comes from the app.
//
// This file is served on its own, without its types. It can only import types.

import type { AgainFromApp, ToWorker } from './messages.ts';

(async () => {
  const { sender = '', click = '' } = document.body.dataset;
  const say = (text: string) => (document.body.textContent = text);
  if (!navigator.serviceWorker) return say('This browser does not let pages have service workers here, and previews need one.');
  // If loading again does not help, it would go on for ever.
  const [count = 0, time = 0] = (sessionStorage.getItem('cauldron-boot') ?? '').split(' ').map(Number);
  const isLoop = Date.now() - time < 10_000;
  sessionStorage.setItem('cauldron-boot', `${isLoop ? count + 1 : 1} ${Date.now()}`);
  if (isLoop && count >= 3) return say('The preview does not start. Please close this tab and open it again.');
  await navigator.serviceWorker.register('/');
  const { active } = await navigator.serviceWorker.ready;
  // Or this page would be the sender, and could wait here until another project publishes the port.
  const { port1, port2 } = new MessageChannel();
  const isHeard = new Promise((resolve) => (port1.onmessage = resolve));
  active!.postMessage({ type: 'visit', referrer: document.referrer, sender, click } satisfies ToWorker, [port2]);
  await isHeard;
  // This takes the place of any other address that the frame is on its way to. So whoever has asked for that asks again.
  // Only Cauldron's own pages hear it, as in page.ts.
  const home = location.host.replace(/^\d+\./, '');
  const [parentOrigin = ''] = location.ancestorOrigins;
  const parentHost = URL.parse(parentOrigin)?.host ?? '';
  const isCauldron = parentHost === home || (parentHost.endsWith(`.${home}`) && !/^\d+\./.test(parentHost));
  if (isCauldron) window.parent.postMessage({ type: 'cauldron-preview-again', began: performance.timeOrigin } satisfies AgainFromApp, parentOrigin);
  // An address with a # would only scroll. But loading again sends a form again.
  if (location.hash) location.reload();
  else location.replace(location.href);
})();
