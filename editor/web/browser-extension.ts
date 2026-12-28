import type { BrowserExtensionStatus } from '../../desktop/src/protocol.ts';

const archive = 'cauldron-extension.zip';

/** The presence signal is advisory. Project frames ask the outer editor, where the content script runs. */
function detected(editor: Document): boolean {
  const check = new Event('cauldron-extension-check', { cancelable: true });
  return !editor.dispatchEvent(check);
}

export async function browserExtension(download: unknown): Promise<BrowserExtensionStatus> {
  if (location.protocol === 'chrome-extension:') return 'detected';
  const editor = top!.document;
  if (editor.readyState === 'loading') {
    await new Promise<void>((resolve) => editor.addEventListener('DOMContentLoaded', () => resolve(), { once: true }));
  }
  if (detected(editor)) return 'detected';

  // Some static hosts return index.html for missing files. Check again on click before starting a native download.
  if (download === true && !navigator.userActivation.isActive) return 'unavailable';
  const url = new URL(archive, location.href);
  const response = await fetch(url, {
    method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(3000),
  }).catch(() => undefined);
  // The content script may have started while the archive request was in flight.
  if (detected(editor)) return 'detected';
  if (response?.status !== 200 || response.headers.get('content-length') === '0' ||
      !/^application\/(?:zip|x-zip-compressed|octet-stream)(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    return 'unavailable';
  }
  if (download === true) {
    const link = document.createElement('a');
    link.href = url.href;
    link.download = archive;
    link.click();
  }
  return 'available';
}
