/** The platform in a browser: web workers, the private file system, and locks. */

import { sayFarewell } from '../../machine/src/farewell.ts';
import { PageGitServers } from '../../machine/src/git-servers-browser.ts';
import { keepMachineCode } from '../../machine/src/packs-page.ts';
import { writeNames } from '../../machine/src/safe-names.ts';
import { openKey, saveKeyAgain } from './key-browser.ts';
import type { Platform, ProbeFolder } from './platform.ts';
import { appear, isThere, whenGone } from './presence.ts';
import { openStorage } from './storage-browser.ts';

/** Where a page notes that somebody has closed it. */
const closing = (folder: string) => `closed ${folder}`;

export const platform: Platform = {
  startWorker() {
    // Otherwise the browser may delete all images, containers and volumes when the disk is full. Chrome does
    // not ask the user. It says no to pages that are new to it, so every start asks again. Only pages can ask.
    navigator.storage.persist?.().catch(() => {});
    // Bundlers look for exactly this expression.
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'engine' });
    let hasStarted = false;
    return {
      post: (message, transfer = []) => worker.postMessage(message, transfer),
      listen: (handler) => {
        worker.onmessage = ({ data }) => {
          hasStarted = true;
          handler(data);
        };
      },
      close: () => {},
      onError: (handler) => {
        // Later errors do not end the worker. It says itself if it cannot go on.
        worker.onerror = ({ message }) => hasStarted || handler(new Error(message || 'The engine does not start'));
      },
      terminate: () => worker.terminate(),
    };
  },
  parent: {
    post: (message, transfer = []) => (self as unknown as Worker).postMessage(message, transfer),
    listen: (handler) => {
      self.onmessage = ({ data }) => handler(data);
    },
    close: () => self.close(),
  },
  compile: (url) => WebAssembly.compileStreaming(fetch(url)),
  async readModule(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Cannot read the engine module (HTTP ${response.status})`);
    return new Uint8Array(await response.arrayBuffer());
  },

  // Without it, programs only start slower.
  keepMachineCode: (base) => void keepMachineCode(base).catch(() => {}),

  whenHidden(action) {
    const check = () => document.visibilityState === 'hidden' && action();
    globalThis.document?.addEventListener('visibilitychange', check);
    return () => globalThis.document?.removeEventListener('visibilitychange', check);
  },

  whenLeaving(farewell) {
    // When somebody goes to another address, `persisted` only says that the browser may keep the page. It keeps none
    // with a machine, but would lose the memories of workers that sleep. So all pages say farewell.
    const leave = () => sayFarewell(farewell);
    // If one does come back, its machine has ended.
    const comeBack = ({ persisted }: PageTransitionEvent) => persisted && location.reload();
    addEventListener('pagehide', leave);
    addEventListener('pageshow', comeBack);
    return () => {
      removeEventListener('pagehide', leave);
      removeEventListener('pageshow', comeBack);
    };
  },

  wasClosed(folder) {
    const raw = localStorage.getItem(closing(folder));
    localStorage.removeItem(closing(folder));
    if (raw === null) return false;
    if (raw.startsWith('opening:')) return raw.slice('opening:'.length).split(',').filter(Boolean);
    return 'ready';
  },
  noteClosed: (folder, opening) => localStorage.setItem(closing(folder), opening ? `opening:${opening.join(',')}` : ''),
  noteClosing(folder, opening) {
    // A page that a browser ends, because it broke or took too much memory, does not get this event.
    const note = () => platform.noteClosed(folder, opening);
    addEventListener('pagehide', note);
    return () => removeEventListener('pagehide', note);
  },

  // Holds an origin-wide per-folder Web Lock across worker lifetime and every stop-marker mutation
  // so no second tab, worker, or offscreen document can race this folder even after worker exit.
  // The returned release function resolves only after Chromium's navigator.locks.request settles
  // so immediate synchronous reopens (e.g. inside onBroken or right after suspend/stop) never race.
  reserve(folder: string): Promise<() => Promise<void>> {
    return new Promise((resolve, reject) => {
      const { promise: released, resolve: release } = Promise.withResolvers<void>();
      let granted = false;
      let done: Promise<unknown> = Promise.resolve();
      done = navigator.locks.request(`cauldron-folder:${folder}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          reject(new Error(`${folder} is already in use`));
          return;
        }
        granted = true;
        resolve(() => {
          release();
          return done.catch(() => {}).then(() => undefined);
        });
        return released;
      });
      void done.catch((error) => {
        if (!granted) reject(error);
      });
    });
  },
  openStorage,
  openKey,
  saveKeyAgain,
  ...(!location.protocol.startsWith('chrome-extension') && { openGitServers: async () => new PageGitServers('/git/') }),
  async subfolder(folder, name) {
    const root = await navigator.storage.getDirectory();
    const outer = await root.getDirectoryHandle(folder, { create: true });
    return outer.getDirectoryHandle(name, { create: true });
  },
  async probeFolder(folder): Promise<ProbeFolder | null> {
    const root = await navigator.storage.getDirectory();
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await root.getDirectoryHandle(folder);
    } catch (error) {
      if (isOpfsMissingError(error)) return null;
      throw error;
    }
    return {
      async hasFile(name) {
        try {
          await dir.getFileHandle(name);
          return true;
        } catch (error) {
          if (isOpfsMissingError(error)) return false;
          throw error;
        }
      },
      async subFolder(name) {
        try {
          return await dir.getDirectoryHandle(name);
        } catch (error) {
          if (isOpfsMissingError(error)) return null;
          throw error;
        }
      },
    };
  },
  async keepCheckpoint(folder, generation) {
    const root = await navigator.storage.getDirectory();
    const dir = await (await root.getDirectoryHandle(folder)).getDirectoryHandle('machine');
    // Creating an empty entry leaves an existing pin and all its contents untouched.
    const name = `suspend-g${generation}.recovery`;
    await dir.getFileHandle(name, { create: true });
    await writeNames(dir);
    await dir.getFileHandle(name);
  },
  async markExplicitStop(folder, marker, stopped) {
    const root = await navigator.storage.getDirectory();
    if (stopped) {
      const dir = await root.getDirectoryHandle(folder, { create: true });
      const handle = await dir.getFileHandle(marker, { create: true });
      const writable = await handle.createWritable();
      try {
        await writable.write('1\n');
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => {});
        throw error;
      }
      return;
    }
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await root.getDirectoryHandle(folder);
    } catch (error) {
      if (isOpfsMissingError(error)) return;
      throw error;
    }
    try {
      await dir.getFileHandle(marker);
    } catch (error) {
      if (isOpfsMissingError(error)) return;
      throw error;
    }
    try {
      await dir.removeEntry(marker);
    } catch (error) {
      if (!isOpfsMissingError(error)) throw error;
    }
    try {
      await dir.getFileHandle(marker);
    } catch (error) {
      if (isOpfsMissingError(error)) return;
      throw error;
    }
    throw new Error(`Stop marker ${marker} is still present after removal`);
  },

  appear,
  isThere,
  whenGone: (connection, side, _port, action) => whenGone(connection, side, action),
};

function isOpfsMissingError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'NotFoundError');
}
