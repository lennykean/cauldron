// Everything of Cauldron as one file, and back. This is a page of its own that needs neither the engine nor VS Code, so it
// also works when Cauldron does not start.
import { bytes as sizeOf } from '../../desktop/src/model/format.ts';
import { FOLDER, type About, type FromWorker, type ToWorker } from './everything-messages.ts';
import { EDITOR_CLEANUP_PREFIX } from './portable-settings.ts';
import { editorBackupInUse } from './editor-backup-barrier.ts';
import { offerDownload } from './everything-stream.ts';
import body from './everything-body.html?raw';
import { isWaiting, prepareRecovery, takeEngine } from './everything-coming.ts';
import { untilCurrent } from './version.ts';
import './everything.css';

await untilCurrent();
document.body.innerHTML = body;
/** There, the containers run in a page that nobody sees. See extension/panel/src/entrypoints/everything. */
const isExtension = location.protocol === 'chrome-extension:';

/** How long to wait for a window that is just closing, in milliseconds. */
const PATIENCE = 5000;

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const [state, progress, choices, question] = [element('state'), element<HTMLProgressElement>('progress'), element('choices'), element('question')];
const retry = element('retry');
const replaceButton = element('replace');
const back = element<HTMLAnchorElement>('back');
const warning = 'Restoring replaces Cauldron’s disk and settings, including VS Code settings, and deletes suspend checkpoints.';
const closeEditors = 'Close other Cauldron editor tabs.';
let worker: Worker;
let pending: ToWorker['type'] | undefined;
let source: File | undefined;
/** Browsers only find out that an address is a download after they have asked whether to leave the page. */
let isDownload = false;
if (isExtension) back.href = 'editor.html';

function waitFor(type: ToWorker['type']): void {
  pending = type;
  for (const part of [choices, question, retry, back]) part.hidden = true;
  retry.onclick = null;
  progress.removeAttribute('value');
  progress.hidden = false;
}

const ask = (message: ToWorker) => {
  if (pending !== message.type) waitFor(message.type);
  try {
    worker.postMessage(message);
  } catch (error) {
    workerFailed(error);
  }
};

/** Shows a text, and what can be done next. */
function show(text: string, { next, isBad = false }: { next: HTMLElement; isBad?: boolean }): void {
  pending = undefined;
  progress.hidden = true;
  back.hidden = next === retry;
  replaceButton.hidden = next !== question || isBad;
  for (const part of [choices, question, retry]) part.hidden = part !== next;
  say(text, isBad);
}

function say(text: string, isBad = false): void {
  state.textContent = text;
  state.toggleAttribute('data-bad', isBad);
}

const timeOf = ({ made }: About) => new Date(made).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short' });

function recover(text: string, again?: () => void): void {
  retry.textContent = again ? 'Retry recovery' : 'Reload';
  retry.onclick = again ?? (() => location.reload());
  show(text, { next: retry, isBad: true });
}

function workerFailed(error: unknown): void {
  console.error('Backup worker', error);
  recover('Backup worker failed.');
}

function read(chosen: File): void {
  source = chosen;
  say(`Reading ${chosen.name}…`);
  ask({ type: 'read', file: chosen });
}

async function replace(): Promise<void> {
  say('Restoring backup…');
  waitFor('replace');
  // A closing view can leave a final Save or Discard request before it releases
  // its lock. Wait for the last view to close before collecting those requests.
  try {
    if (await editorBackupInUse(FOLDER)) return failed(closeEditors, source);
  } catch (error) {
    console.error('Check editor locks', error);
    return failed('Editor status unavailable.');
  }
  // A worker error during the lock query has already offered Reload.
  if (pending !== 'replace') return;
  try {
    const prefix = `${EDITOR_CLEANUP_PREFIX}${encodeURIComponent(FOLDER)}:`;
    const editorCleanups = Object.fromEntries(Object.entries(localStorage).filter(([name]) => name.startsWith(prefix)));
    ask({ type: 'replace', editorCleanups });
  } catch (error) {
    console.error('Read editor cleanup requests', error);
    return failed('Local settings unavailable.');
  }
}

function finish(): void {
  say('Finishing restore…');
  ask({ type: 'finish' });
}

function restoreSettings(settings: Record<string, string>): void {
  try {
    localStorage.clear();
    for (const [name, value] of Object.entries(settings)) localStorage.setItem(name, value);
  } catch (error) {
    console.error('Restore local storage', error);
    const text = error instanceof DOMException && error.name === 'QuotaExceededError' ? 'Local storage is full.' : 'Could not restore local settings.';
    return recover(text, () => restoreSettings(settings));
  }
  finish();
}

async function failed(text: string, recheck?: File): Promise<void> {
  const request = pending;
  if (!request) return;
  // Cleanup may already have removed the marker. Only the worker can confirm completion.
  if (request === 'finish') return recover(text, finish);
  if (request !== 'save') {
    try {
      const waiting = await isWaiting();
      if (pending !== request) return;
      if (waiting) return recover(text, replace);
    } catch (error) {
      if (pending !== request) return;
      console.error('Check restore status', error);
      return recover('Recovery status unavailable.');
    }
  }
  // A refused replacement or interrupted cleanup needs a fresh read before another confirmation.
  const next = request === 'replace' || request === 'forget' ? question : choices;
  show(text, { next, isBad: true });
  if (recheck) {
    retry.hidden = false;
    retry.textContent = 'Check backup';
    retry.onclick = () => read(recheck);
  }
}

async function receive({ data }: MessageEvent<FromWorker>): Promise<void> {
  if (!pending) return;
  if (data.type === 'progress') progress.value = data.part;
  else if (data.type === 'problem') await failed(data.text);
  else if (data.type === 'editor-busy' && pending === 'replace') await failed(closeEditors, source);
  else if (data.type === 'forgotten' && pending === 'finish') {
    pending = undefined;
    location.assign(back.href);
  } else if (data.type === 'forgotten' && pending === 'forget') {
    source = undefined;
    show('Restore cancelled', { next: choices });
  } else if (data.type === 'stream' && pending === 'save') {
    await download(data.stream, data.about).catch((error: Error) => show(`Cannot start download: ${error.message}`, { next: choices, isBad: true }));
  } else if (data.type === 'read' && pending === 'read') {
    const count = data.about.downloads;
    const images = count ? `Cauldron will download ${count} image layer${count === 1 ? '' : 's'} when it starts. The registry must allow downloads without signing in. On a static site, you may need to turn on the bridge. For offline use, choose a backup with full images. If a download fails, reconnect to the internet, then reopen Cauldron or pull the image again.\n` : '';
    show(`Backup loaded · Format v${data.about.version} · ${sizeOf(data.about.bytes)} · ${timeOf(data.about)}\n${images}${warning}`, { next: question });
  } else if (data.type === 'replaced' && pending === 'replace') restoreSettings(data.localStorage);
}

async function download(stream: ReadableStream<Uint8Array>, about: About): Promise<void> {
  const scope = new URL('./everything/', location.href).href;
  const registration = isExtension ? await navigator.serviceWorker.ready : await navigator.serviceWorker.register(new URL('./everything-download.js', location.href), { type: 'module', scope });
  const service = registration.active ?? (await activeOf(registration));
  const made = new Date(about.made);
  const day = [made.getFullYear(), made.getMonth() + 1, made.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
  const name = `cauldron-${day}.tar.gz`;
  const address = `${scope}${crypto.randomUUID()}`;
  offerDownload(service, { name, address, stream }, (data) => {
    if (data === 'ready') {
      say(`Downloading backup · ${sizeOf(about.bytes)} uncompressed\nClosing this page interrupts the download.`);
      // The browser takes this as a download, and the page stays.
      isDownload = true;
      location.assign(address);
      return;
    }
    isDownload = false;
    if (data !== 'done') {
      const reason = data === 'cancelled' ? 'Download cancelled' : data.text;
      return show(`Backup not saved: ${reason}`, { next: choices, isBad: true });
    }
    show(`Sent to browser · ${name}`, { next: choices });
  });
}

const activeOf = ({ installing, waiting }: ServiceWorkerRegistration) =>
  new Promise<ServiceWorker>((resolve, reject) => {
    const service = (installing ?? waiting)!;
    service.onstatechange = () => {
      if (service.state === 'activated') resolve(service);
      if (service.state === 'redundant') reject(new Error('the browser has refused the service worker'));
    };
  });

element('save').onclick = () => {
  if (choices.hidden) return;
  say('Preparing backup…');
  try {
    ask({ type: 'save', includeImages: element<HTMLInputElement>('images').checked, localStorage: { ...localStorage } });
  } catch (error) {
    console.error('Back up local storage', error);
    show('Local settings unavailable.', { next: choices, isBad: true });
  }
};
const file = element<HTMLInputElement>('file');
element('choose').onclick = () => {
  if (!choices.hidden) file.click();
};
file.onchange = () => {
  const [chosen] = file.files!;
  file.value = '';
  if (!chosen || choices.hidden) return;
  read(chosen);
};
element('leave').onclick = () => {
  if (question.hidden) return;
  say('Cancelling restore…');
  ask({ type: 'forget' });
};
replaceButton.onclick = () => {
  if (!question.hidden && !replaceButton.hidden) return replace();
};
addEventListener('beforeunload', (event) => {
  if (pending && !isDownload) event.preventDefault();
  isDownload = false;
});

try {
  if (!(await takeEngine(PATIENCE))) {
    back.hidden = false;
    say(isExtension
      ? 'To stop all containers, open “Backup and restore…” from the Command Palette.'
      : 'Close other Cauldron tabs to stop all containers, then reload this page.', true);
  } else {
    const waiting = await prepareRecovery();
    worker = new Worker(new URL('./everything-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = receive;
    worker.onerror = workerFailed;
    worker.onmessageerror = workerFailed;
    if (waiting) await replace();
    else show('', { next: choices });
  }
} catch (error) {
  console.error('Prepare recovery', error);
  recover('Recovery unavailable.');
}
