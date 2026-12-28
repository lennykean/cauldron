// Copies files from this PC into a container, for `run -v`.
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { NewFile } from '../src/files.ts';

export type FilesByPath = [path: string, file: NewFile][];

/** Reads what `FROM:TO` names. `:ro` at the end has no effect, because these are copies. */
export async function readVolume(volume: string): Promise<FilesByPath> {
  const [from, to] = volume.replace(/:(ro|rw)$/, '').split(':');
  if (!to?.startsWith('/')) throw new Error(`-v ${volume}: this has to be FROM:TO, and TO begins with a slash`);
  const files: FilesByPath = [];
  await add(files, resolve(from), to);
  return files;
}

async function add(files: FilesByPath, from: string, to: string): Promise<void> {
  const info = await lstat(from);
  const common = { mode: info.mode & 0o7777, modified: info.mtimeMs };
  if (info.isSymbolicLink()) {
    files.push([to, { ...common, target: await readlink(from) }]);
  } else if (info.isDirectory()) {
    files.push([to, common]);
    for (const name of await readdir(from)) await add(files, join(from, name), join(to, name));
  } else if (info.isFile()) {
    files.push([to, { ...common, content: new Uint8Array(await readFile(from)) }]);
  }
}
