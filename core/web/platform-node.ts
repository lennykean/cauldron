/** The platform in Node: threads, ordinary files, and ports that tell when they are closed. */

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker, parentPort } from 'node:worker_threads';
import type { Platform, ProbeFolder } from './platform.ts';
import { openKey, openStorage, reserve } from './storage-node.ts';

/** This file says that somebody has ended the last engine of a folder. */
const closing = (folder: string) => join(folder, 'closed');

export const platform: Platform = {
  startWorker() {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { name: 'engine' });
    return {
      post: (message, transfer = []) => worker.postMessage(message, transfer as never),
      listen: (handler) => {
        worker.removeAllListeners('message');
        worker.on('message', handler);
      },
      close: () => {},
      onError: (handler) => {
        worker.removeAllListeners('error');
        worker.on('error', (error) => handler(error instanceof Error ? error : new Error(String(error))));
      },
      terminate: () => void worker.terminate(),
    };
  },
  parent: {
    post: (message, transfer = []) => parentPort!.postMessage(message, transfer as never),
    listen: (handler) => {
      parentPort!.removeAllListeners('message');
      parentPort!.on('message', handler);
    },
    close: () => parentPort!.close(),
  },
  compile: async (url) => WebAssembly.compile(await readFile(url)),
  readModule: (url) => readFile(url),
  whenHidden: () => () => {},
  wasClosed(folder) {
    if (!existsSync(closing(folder))) return false;
    const raw = readFileSync(closing(folder), 'utf8');
    rmSync(closing(folder), { force: true });
    if (raw.startsWith('opening:')) return raw.slice('opening:'.length).split(',').filter(Boolean);
    return 'ready';
  },
  noteClosed: (folder, opening) => writeFileSync(closing(folder), opening ? `opening:${opening.join(',')}` : ''),
  noteClosing: () => () => {},

  reserve,
  openStorage,
  openKey,
  openGitServers: async () => {
    const [{ NodeGitServers }, { HostSockets }] = await Promise.all([import('../../machine/src/git-servers-node.ts'), import('../../machine/src/way-out-node.ts')]);
    return new NodeGitServers({ sockets: new HostSockets() });
  },
  subfolder: async (folder, name) => join(folder, name),
  async probeFolder(folder): Promise<ProbeFolder | null> {
    if (typeof navigator?.storage?.getDirectory === 'function') {
      return probeOpfsFolder(folder);
    }
    let rootStat;
    try {
      rootStat = await stat(folder);
    } catch (error) {
      if (isNodeMissingError(error)) return null;
      throw error;
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`Environment path ${folder} is not a directory`);
    }
    return {
      async hasFile(name) {
        let entryStat;
        try {
          entryStat = await stat(join(folder, name));
        } catch (error) {
          if (isNodeMissingError(error)) return false;
          throw error;
        }
        if (!entryStat.isFile()) {
          throw new Error(`Expected ${name} to be a file`);
        }
        return true;
      },
      async subFolder(name) {
        const sub = join(folder, name);
        let subStat;
        try {
          subStat = await stat(sub);
        } catch (error) {
          if (isNodeMissingError(error)) return null;
          throw error;
        }
        if (!subStat.isDirectory()) {
          throw new Error(`Expected ${name} to be a directory`);
        }
        return sub;
      },
    };
  },
  async keepCheckpoint(folder, generation) {
    const path = join(folder, 'machine', `suspend-g${generation}.recovery`);
    try {
      await writeFile(path, '', { flag: 'wx', flush: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !(await lstat(path)).isFile()) throw error;
    }
  },
  async markExplicitStop(folder, marker, stopped) {
    if (typeof navigator?.storage?.getDirectory === 'function') {
      return markOpfsExplicitStop(folder, marker, stopped);
    }
    const markerPath = join(folder, marker);
    if (stopped) {
      await mkdir(folder, { recursive: true });
      await writeFile(markerPath, '1\n', 'utf8');
      return;
    }
    let entryStat;
    try {
      entryStat = await lstat(markerPath);
    } catch (error) {
      if (isNodeMissingError(error)) return;
      throw error;
    }
    if (!entryStat.isFile()) {
      throw new Error(`Stop marker ${marker} is not a file`);
    }
    try {
      await unlink(markerPath);
    } catch (error) {
      if (!isNodeMissingError(error)) throw error;
    }
    try {
      await lstat(markerPath);
    } catch (error) {
      if (isNodeMissingError(error)) return;
      throw error;
    }
    throw new Error(`Stop marker ${marker} is still present after removal`);
  },

  // Node closes both ends of a port when one side closes it, or when its thread ends.
  appear: async () => () => {},
  isThere: async () => true,
  whenGone: (_connection, _side, port, action) => port.addEventListener('close', action, { once: true }),
};

function isNodeMissingError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT');
}

function isOpfsMissingError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'NotFoundError');
}

async function probeOpfsFolder(folder: string): Promise<ProbeFolder | null> {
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
}

async function markOpfsExplicitStop(folder: string, marker: string, stopped: boolean): Promise<void> {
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
}
