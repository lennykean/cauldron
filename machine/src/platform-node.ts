// The platform in Node: threads from node:worker_threads, files from the disk.
import { writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Worker, parentPort } from 'node:worker_threads';
import type { Platform, Port, WasmFile, WorkerHandle } from './platform.ts';

/** Where the builds of the other parts put their files, seen from here. */
const WASM_FILES: Record<WasmFile, string> = {
  babayaga: '../../kernel/build/babayaga.wasm',
  emulator: '../../cpu/dist/emulator.wasm',
  'emulator-96m': '../../cpu/dist/emulator-96m.wasm',
  'emulator-1g': '../../cpu/dist/emulator-1g.wasm',
  'emulator-3g': '../../cpu/dist/emulator-3g.wasm',
  translator: '../../cpu/dist/translator.wasm',
  images: '../../images/dist/images.wasm',
  'bridge-client': '../../bridge/client/build/bridge-client.wasm',
};

/**
 * Where Node keeps our files without their types. Otherwise each worker does that again for every file,
 * which takes 60 ms of CPU time.
 */
const CACHE = process.env.NODE_COMPILE_CACHE ?? fileURLToPath(new URL('../../.cache/node-compiled', import.meta.url));

/** What a worker begins with. It is in JavaScript, because the cache is not there yet. */
const BOOT = `
  const { enableCompileCache, flushCompileCache } = require('node:module');
  const { script, cache } = require('node:worker_threads').workerData;
  enableCompileCache(cache);
  import(script).then(() => flushCompileCache());
`;

function startWorker(script: string, { name = script, base = platform.base } = {}): WorkerHandle {
  const workerData = { script: new URL(`./${script}.ts`, base).href, cache: CACHE };
  const worker = new Worker(BOOT, { eval: true, name, workerData });
  return {
    post: (message, transfer = []) => worker.postMessage(message, transfer as never),
    listen: (handler) => {
      worker.removeAllListeners('message');
      worker.on('message', handler);
    },
    close: () => {},
    onError: (handler) => {
      worker.on('error', (error) => handler(error instanceof Error ? error : new Error(String(error))));
    },
    terminate: () => void worker.terminate(),
  };
}

const parent: Port = {
  post: (message, transfer = []) => parentPort!.postMessage(message, transfer as never),
  listen: (handler) => {
    parentPort!.removeAllListeners('message');
    parentPort!.on('message', handler);
  },
  close: () => parentPort!.close(),
};

const read = async (url: string) => new Uint8Array(await readFile(fileURLToPath(url)));

export const platform: Platform = {
  name: 'node',
  base: import.meta.url,
  startWorker,
  // There is no server.
  takeAlong: () => {},
  parent,
  read,
  // Only the kernel thread needs it, and it takes some time to load.
  openWayOut: async (rules) => new (await import('./way-out-node.ts')).NodeWayOut(rules),
  openGitServers: async ({ rules, servers }) => {
    const [{ NodeGitServers }, { HostSockets }] = await Promise.all([import('./git-servers-node.ts'), import('./way-out-node.ts')]);
    return new NodeGitServers({ sockets: new HostSockets(rules), servers });
  },
  compile: async (url) => WebAssembly.compile(await read(url)),
  wasmFile: (name, base = import.meta.url) => new URL(WASM_FILES[name], base).href,
  // Memories that are not shared do count. A buffer does as well, but Node would fill it with zeros.
  freeMemories: () => void new WebAssembly.Memory({ initial: 4096 }).buffer,
  cpuTime: () => {
    const { user, system } = process.threadCpuUsage();
    return (user + system) / 1000;
  },
  log: (text) => void writeSync(2, `${text}\n`),
};
