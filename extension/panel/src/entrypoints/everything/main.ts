// Everything of Cauldron as one file, and back: the same page as on the web. Nothing may run in the meantime.

import { browser } from 'wxt/browser';
import '../../../../../editor/web/everything.css';

async function openEverything(): Promise<void> {
  let warning: string | undefined;
  // Somebody has agreed to this before they came here.
  if (location.hash === '#stop') {
    try {
      const response = (await browser.runtime.sendMessage({ type: 'cauldron:explicit-stop' })) as
        | { ok?: boolean; error?: string; warning?: string }
        | undefined;
      if (!response?.ok) throw new Error(response?.error ?? 'Stop unconfirmed.');
      warning = response.warning;
    } catch (error) {
      console.error('Stop failed', error);
      const main = document.createElement('main');
      const message = document.createElement('p');
      message.setAttribute('role', 'alert');
      message.textContent = 'Stop unconfirmed.';
      const retry = document.createElement('button');
      retry.textContent = 'Try Again';
      retry.onclick = () => location.reload();
      main.append(message, retry);
      document.body.append(main);
      return;
    }
    history.replaceState(null, '', location.pathname);
  }
  await import('../../../../../editor/web/everything.ts');
  if (warning) {
    const notice = document.createElement('p');
    notice.setAttribute('role', 'alert');
    notice.textContent = warning;
    document.getElementById('state')!.before(notice);
  }
}

await openEverything();
