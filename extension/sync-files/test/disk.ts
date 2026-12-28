// The service with a folder of this PC in place of a container. It runs as a thread of its own.

import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { ApiError, type FileEntry, type FileNews } from '@cauldron/api-client';
import { FileService, type EngineFiles } from '../src/service.ts';
import type { Seat } from '../src/protocol.ts';

const { root, news, packed } = workerData as { root: string; news: SharedArrayBuffer; packed?: { folder: string; bytes: Uint8Array } };
const at = (path: string) => join(root, path);

function problem(error: NodeJS.ErrnoException): never {
  if (error.code === 'ENOENT') throw new ApiError(404, 'There is no such file');
  if (error.code === 'ENOTDIR') throw new ApiError(409, `${error.path} is a file`);
  if (error.code === 'EISDIR') throw new ApiError(409, `${error.path} is a folder`);
  throw error;
}

let tell: (news: FileNews) => void = () => {};
/** How often somebody has asked for each thing. */
const asked: string[] = [];
/** Distinguishes unlinked-and-recreated files even when host ext4 recycles st_ino (Babayaga inodes are monotonic). */
const identities = new Map<string, number>();
let nextId = 1;
const fileId = (ino: bigint, birthtimeNs: bigint) => {
  const key = `${ino}:${birthtimeNs}`;
  let id = identities.get(key);
  if (id === undefined) identities.set(key, (id = nextId++));
  return id;
};

const files: EngineFiles = {
  async list(_place, path) {
    asked.push(`list ${path}`);
    const names = await fs.readdir(at(path)).catch(problem);
    const entries = names.map(async (name): Promise<FileEntry | undefined> => {
      const file = join(at(path), name);
      const stat = await fs.lstat(file, { bigint: true }).catch(() => undefined);
      if (!stat) return undefined;
      const type = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'directory' : 'file';
      return { name, type, size: Number(stat.size), mode: Number(stat.mode) & 0o7777, user: Number(stat.uid), group: Number(stat.gid), modified: Number(stat.mtimeMs), ino: fileId(stat.ino, stat.birthtimeNs), target: type === 'symlink' ? await fs.readlink(file) : undefined };
    });
    return (await Promise.all(entries)).filter((entry) => entry !== undefined);
  },
  async read(_place, path) {
    asked.push(`read ${path}`);
    if (path === '/slow') await new Promise((resolve) => setTimeout(resolve, 1500));
    return new Uint8Array(await fs.readFile(at(path)).catch(problem));
  },
  write: (_place, path, data) => fs.writeFile(at(path), data).catch(problem),
  createFolder: async (_place, path) => void (await fs.mkdir(at(path), { recursive: true }).catch(problem)),
  move: (_place, path, to) => fs.rename(at(path), at(to)).catch(problem),
  remove: (_place, path) => fs.rm(at(path), { recursive: true }).catch(problem),
  async changes() {
    return new ReadableStream<FileNews>({
      start(controller) {
        tell = (news) => controller.enqueue(news);
        tell({ paths: [] });
      },
    });
  },
};

const service = new FileService(files, { container: 'x' }, news);
if (packed) service.packs.add(packed.folder, packed.bytes);
parentPort!.on('message', (message: Seat | FileNews | 'asked') => {
  if (message === 'asked') parentPort!.postMessage(asked.splice(0));
  else if ('paths' in message) tell(message);
  else service.serve(message);
});
await service.start();
parentPort!.postMessage('ready');
