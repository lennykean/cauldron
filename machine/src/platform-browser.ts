// The platform in a browser: web workers, and files from the server.
import type { WebProxy } from './outside.ts';
import { collectMemories } from './patience.ts';
import { hasLimit, limitOf } from './room.ts';
import { NotLoaded, type LateFile, type Platform, type Port, type WorkerHandle } from './platform.ts';

/** A file that this thread takes along. */
interface Taken {
  /** The `blob:` address of what is in memory. Undefined until it is there. */
  place?: string;
  /** While it comes from the server. */
  coming?: Promise<string>;
  /** The SHA-256 of what belongs to this build. */
  digest?: string;
}

/** By the address on the server. */
const taken = new Map<string, Taken>();

/** machine/build.ts puts the digests of the files here that `takeAlong` knows. */
declare const DIGESTS: Record<string, string> | undefined;
const digests = typeof DIGESTS === 'undefined' ? {} : DIGESTS;

/**
 * The first message to a worker: what its parent has in memory. A worker that starts when the server is gone could
 * not take anything along itself.
 */
interface Inheritance {
  taken: [string, string][];
}

const isWorker = typeof document === 'undefined';

// This runs before the worker's own code listens, and that does not get to see the message.
if (isWorker) {
  self.addEventListener('message', (event) => {
    const { data } = event as MessageEvent<Inheritance | undefined>;
    if (!Array.isArray(data?.taken)) return;
    for (const [address, place] of data.taken) taken.set(address, { place });
    event.stopImmediatePropagation();
  }, { once: true });
}

function takeAlong(files: LateFile[], base = platform.base): void {
  // An extension has its files on the PC, and may not start workers from elsewhere.
  if (isExtension) return;
  for (const file of files) {
    const { href } = new URL(file, base);
    if (taken.has(href)) continue;
    taken.set(href, { digest: digests[file] });
    // Whoever needs it tries again.
    placeOf(href).catch(() => {});
  }
}

/** Where a file is. If it should be in memory and is not, this fetches it. */
async function placeOf(address: string): Promise<string> {
  const file = taken.get(address);
  if (!file) return address;
  if (file.place) return file.place;
  file.coming ??= fetchFile(address, file.digest).finally(() => (file.coming = undefined));
  return (file.place = await file.coming);
}

async function fetchFile(address: string, digest: string | undefined): Promise<string> {
  const blob = await (await answerOf(address)).blob();
  if (digest && digest !== (await digestOf(blob))) {
    throw new Error('the server has another version of Cauldron than this page. Load the page again');
  }
  return URL.createObjectURL(blob);
}

async function digestOf(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function startWorker(script: string, { name = script, base = platform.base } = {}): WorkerHandle {
  const { href } = new URL(`./${script}.js`, base);
  let worker: Worker | undefined;
  let isOver = false;
  let onMessage: (message: unknown) => void = () => {};
  let onError: (error: Error) => void = () => {};
  /** Messages from before there is a worker. */
  const early: [unknown, Transferable[]][] = [];
  const start = (place: string) => {
    if (isOver) return;
    worker = new Worker(place, { name, type: 'module' });
    worker.onmessage = ({ data }) => onMessage(data);
    // Without a message, the script could not be loaded.
    worker.onerror = ({ message, filename, lineno }) =>
      onError(message ? new Error(`${message} (${filename}:${lineno})`) : new NotLoaded(`Cannot load ${script}.js from ${base}`));
    worker.postMessage({ taken: [...taken].flatMap(([address, { place }]) => (place ? [[address, place]] : [])) } satisfies Inheritance);
    for (const [message, transfer] of early.splice(0)) worker.postMessage(message, transfer);
  };
  const file = taken.get(href);
  if (!file || file.place) start(file?.place ?? href);
  else placeOf(href).then(start).catch((error) => isOver || onError(new NotLoaded(`Cannot load ${script}.js: ${(error as Error).message}`)));
  return {
    post: (message, transfer = []) => {
      if (worker) worker.postMessage(message, transfer);
      else early.push([message, transfer]);
    },
    listen: (handler) => void (onMessage = handler),
    close: () => {},
    onError: (handler) => void (onError = handler),
    terminate: () => {
      isOver = true;
      worker?.terminate();
    },
  };
}

const parent: Port = {
  post: (message, transfer = []) => (self as unknown as Worker).postMessage(message, transfer),
  listen: (handler) => {
    self.onmessage = ({ data }) => handler(data);
  },
  close: () => self.close(),
};

const open = async (address: string): Promise<Response> => answerOf(await placeOf(address));

async function answerOf(url: string): Promise<Response> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  return response;
}

const isExtension = self.origin.startsWith('chrome-extension:');

const loadScry = () => import('../../scry/src/scry.ts');

async function openScry(): Promise<WebProxy> {
  const { Scry } = await loadScry();
  if (!isExtension) return new Scry(null);
  const { ServiceWorkerHelper } = await import('../../scry/src/extension/helper.ts');
  return new Scry(new ServiceWorkerHelper());
}

const { userAgentData } = navigator as { userAgentData?: { platform: string } };

/** Nothing of the buffer is ever used, and it is gone right after that. */
function canHave(bytes: number): boolean {
  try {
    new ArrayBuffer(bytes).transfer(0);
    return true;
  } catch {
    return false;
  }
}

export const platform: Platform = {
  name: 'browser',
  findMemoryLimit: () => limitOf(userAgentData?.platform, canHave),
  canHave,
  base: import.meta.url,
  startWorker,
  takeAlong,
  parent,
  read: async (url) => new Uint8Array(await (await open(url)).arrayBuffer()),
  compile: (url) => WebAssembly.compileStreaming(open(url)),
  // Only the kernel thread needs it.
  scry: { place: isExtension ? 'extension' : 'page', open: openScry, takeAlong: loadScry },
  ...(!isExtension && { openGitServers: async ({ way = '/git/' }) => new (await import('./git-servers-browser.ts')).PageGitServers(way) }),
  wasmFile: (name, base = import.meta.url) => new URL(`./${name}.wasm`, base).href,
  // Only the pool knows how full the page is.
  freeMemories: (isTight = hasLimit(userAgentData?.platform)) => collectMemories(isTight),
  log: (text) => console.log(text),
};
