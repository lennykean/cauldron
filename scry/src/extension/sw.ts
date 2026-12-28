// The service worker of the extension that has nothing but Scry, for the tests.

import { helpScry } from './service-worker.ts';

helpScry();

async function openOffscreenPage(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: [chrome.offscreen.Reason.WORKERS],
    justification: 'Scry runs in a worker of this page.',
  });
}

void openOffscreenPage();
