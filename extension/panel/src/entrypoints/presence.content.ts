import { defineContentScript } from 'wxt/utils/define-content-script';

// Unpacked copies have different IDs. Only answer the editor's yes/no check.
export default defineContentScript({
  matches: ['*://cauldron.localhost/*', '*://localhost/*', '*://127.0.0.1/*', 'https://*.github.io/*'],
  runAt: 'document_end',
  main() {
    if (!document.head?.querySelector('meta[name="cauldron-editor"]')) return;
    // Only the editor packaged for Pages opts in on a shared hosting domain.
    const pages = location.hostname === 'github.io' || location.hostname.endsWith('.github.io');
    if (pages && !document.head.querySelector('meta[name="cauldron-host"][content="static"]')) return;
    document.addEventListener('cauldron-extension-check', (event) => {
      if (chrome.runtime?.id) event.preventDefault();
    });
  },
});
