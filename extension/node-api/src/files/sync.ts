// The functions of `fs` that do not wait.
//
// They look into memory first, and then ask the host, if it can answer at once. In the page it cannot, and these
// functions only know the files in memory there.

import { Buffer } from 'buffer';
import path from 'path';
import { getHost, systemError, type HostFilesSync } from '../host.ts';
import { FileHandle, handleOf } from './handles.ts';
import { forget, forgetFolder, isMemory, listMemory, readMemory, remember, statMemory } from './memory.ts';
import { constants, decoded, Dirent, encodingOf, pathOf, readFlags, Stats, toBuffer, type Encoding, type PathLike } from './types.ts';

type WriteOptions = Encoding | { encoding?: string | null; flag?: string; mode?: number };

/** Runs something with the files of the host. Its errors get the words of Node. */
function ask<T>(syscall: string, file: string, question: (files: HostFilesSync) => T): T {
  const { filesSync } = getHost();
  if (!filesSync) throw systemError('ENOENT', syscall, file);
  try {
    return question(filesSync);
  } catch (error) {
    throw systemError((error as { code?: string }).code ?? 'EIO', syscall, file);
  }
}

const hasHost = () => {
  try {
    return getHost().filesSync !== undefined;
  } catch {
    return false;
  }
};

function look(file: PathLike, follow: boolean, options?: { throwIfNoEntry?: boolean }): Stats | undefined {
  const name = pathOf(file);
  try {
    return statMemory(name) ?? new Stats(ask(follow ? 'stat' : 'lstat', name, (files) => files.stat(name, follow)));
  } catch (error) {
    const { code } = error as { code: string };
    // Node makes this difference, too.
    if (options?.throwIfNoEntry === false && (code === 'ENOENT' || (follow && code === 'ENOTDIR'))) return undefined;
    throw error;
  }
}

export const statSync = (file: PathLike, options?: { throwIfNoEntry?: boolean }) => look(file, true, options);
export const lstatSync = (file: PathLike, options?: { throwIfNoEntry?: boolean }) => look(file, false, options);

export function existsSync(file: PathLike): boolean {
  try {
    return look(file, true) !== undefined;
  } catch {
    return false;
  }
}

export function accessSync(file: PathLike): void {
  try {
    look(file, true);
  } catch (error) {
    throw systemError((error as { code: string }).code, 'access', pathOf(file));
  }
}

export function readFileSync(file: PathLike | number, options?: Encoding): Buffer | string {
  if (typeof file === 'number') return handleOf(file, 'read').readFileSync(options);
  const name = pathOf(file);
  try {
    return decoded(readMemory(name) ?? ask('open', name, (files) => files.read(name)), options);
  } catch (error) {
    // Linux lets a program open a folder, and only then says that there is nothing to read.
    throw (error as { code: string }).code === 'EISDIR' ? systemError('EISDIR', 'read') : error;
  }
}

export function writeFileSync(file: PathLike | number, data: unknown, options?: WriteOptions): void {
  const bytes = toBuffer(data, encodingOf(options as Encoding));
  if (typeof file === 'number') return void handleOf(file, 'write').writeSync(bytes);
  const name = pathOf(file);
  const { isExclusive, isAppending } = readFlags((typeof options === 'object' && options && 'flag' in options && options.flag) || 'w');
  if (isExclusive && existsSync(name)) throw systemError('EEXIST', 'open', name);
  if (isAppending) return appendFileSync(name, bytes);
  if (isMemory(name) || !hasHost()) remember(name, bytes);
  else ask('open', name, (files) => files.write(name, bytes));
}

export function appendFileSync(file: PathLike, data: unknown, options?: Encoding): void {
  const name = pathOf(file);
  const old = existsSync(name) ? (readFileSync(name) as Buffer) : Buffer.alloc(0);
  writeFileSync(name, Buffer.concat([old, toBuffer(data, encodingOf(options))]));
}

export function readdirSync(folder: PathLike, options?: Encoding | { withFileTypes?: boolean; recursive?: boolean }): string[] | Dirent[] {
  const name = pathOf(folder);
  const { withFileTypes = false, recursive = false } = (typeof options === 'object' && options ? options : {}) as { withFileTypes?: boolean; recursive?: boolean };
  const found = entriesOf(name);
  // Whoever only wants names also gets what is behind links.
  const isFolder = (entry: Dirent) => entry.isDirectory() || (!withFileTypes && entry.isSymbolicLink() && statSync(path.join(entry.parentPath, entry.name), { throwIfNoEntry: false })?.isDirectory());
  // The list grows while this goes through it.
  if (recursive) for (const entry of found) if (isFolder(entry)) found.push(...entriesOf(path.join(entry.parentPath, entry.name)));
  return withFileTypes ? found : found.map((entry) => path.relative(name, path.join(entry.parentPath, entry.name)));
}

function entriesOf(folder: string): Dirent[] {
  const entries = isMemory(folder) || !hasHost() ? listMemory(folder) : [...ask('scandir', folder, (files) => files.list(folder))];
  return entries.map(({ name, type }) => new Dirent(name, folder, type));
}

export function mkdirSync(folder: PathLike, options?: { recursive?: boolean } | number): string | undefined {
  const name = pathOf(folder);
  if (isMemory(name) || !hasHost()) return undefined;
  const isRecursive = typeof options === 'object' && options.recursive;
  const found = statSync(name, { throwIfNoEntry: false });
  if (isRecursive && found?.isDirectory()) return undefined;
  if (found) throw systemError('EEXIST', 'mkdir', name);
  if (!isRecursive) statOf(path.dirname(name), 'mkdir', name);
  const first = isRecursive ? firstMissing(name) : undefined;
  ask('mkdir', name, (files) => files.createFolder(name));
  return first;
}

/** Fails as `syscall` does if this is not there. */
function statOf(file: string, syscall: string, about = file): Stats {
  try {
    return look(file, true)!;
  } catch (error) {
    throw systemError((error as { code: string }).code, syscall, about);
  }
}

/** `mkdir` with `recursive` returns the first folder that it has to create. */
function firstMissing(folder: string): string {
  const above = path.dirname(folder);
  return above === folder || existsSync(above) ? folder : firstMissing(above);
}

export const randomName = (prefix: string) => prefix + Math.random().toString(36).slice(2, 8).padEnd(6, '0');

export function mkdtempSync(prefix: string): string {
  const name = randomName(prefix);
  mkdirSync(name);
  return name;
}

export function unlinkSync(file: PathLike): void {
  const name = pathOf(file);
  if (forget(name)) return;
  if (isMemory(name)) throw systemError('ENOENT', 'unlink', name);
  ask('unlink', name, (files) => {
    if (files.stat(name, false).type === 'directory') throw systemError('EISDIR', 'unlink', name);
    files.remove(name);
  });
}

export function rmdirSync(folder: PathLike): void {
  const name = pathOf(folder);
  if (!hasHost()) return forgetFolder(name);
  ask('rmdir', name, (files) => {
    if ([...files.list(name)].length > 0) throw systemError('ENOTEMPTY', 'rmdir', name);
    files.remove(name);
  });
}

export function rmSync(file: PathLike, { force = false, recursive = false }: { force?: boolean; recursive?: boolean } = {}): void {
  const name = pathOf(file);
  forgetFolder(name);
  if (isMemory(name) || !hasHost()) return;
  const found = lstatSync(name, { throwIfNoEntry: false });
  if (!found && force) return;
  if (found?.isDirectory() && !recursive) throw Object.assign(new Error(`Path is a directory: rm returned EISDIR (is a directory) ${name}`), { name: 'SystemError', code: 'ERR_FS_EISDIR', path: name, syscall: 'rm', errno: 21 });
  ask(found ? 'rm' : 'lstat', name, (files) => files.remove(name));
}

export function renameSync(from: PathLike, to: PathLike): void {
  const [source, target] = [pathOf(from), pathOf(to)];
  const inMemory = isMemory(source) || !hasHost() ? readMemory(source) : undefined;
  if (!inMemory) return ask('rename', source, (files) => files.move(source, target));
  writeFileSync(target, inMemory);
  forget(source);
}

export function copyFileSync(from: PathLike, to: PathLike, mode = 0): void {
  try {
    if (mode & constants.COPYFILE_EXCL && existsSync(to)) throw systemError('EEXIST', 'copyfile');
    writeFileSync(to, readFileSync(from));
  } catch (error) {
    throw systemError((error as { code: string }).code, 'copyfile', pathOf(from), pathOf(to));
  }
}

function realpath(file: PathLike): string {
  const name = pathOf(file);
  return statMemory(name) || !hasHost() ? name : ask('realpath', name, (files) => files.stat(name, true).path);
}
export const realpathSync = Object.assign(realpath, { native: realpath });

export function readlinkSync(file: PathLike): string {
  const name = pathOf(file);
  const { target } = ask('readlink', name, (files) => files.stat(name, false));
  if (target === undefined) throw systemError('EINVAL', 'readlink', name);
  return target;
}

export function openSync(file: PathLike, flags: string | number = 'r'): number {
  const name = pathOf(file);
  const { isNew, isExclusive, isWritable, mayCreate } = readFlags(flags);
  const isThere = existsSync(name);
  if (isExclusive && isThere) throw systemError('EEXIST', 'open', name);
  const data = isNew || (!isThere && mayCreate) ? Buffer.alloc(0) : (readFileSync(name) as Buffer);
  // Whoever opens a new file finds it at once.
  if (isNew || !isThere) writeFileSync(name, data);
  return new FileHandle(name, data, isWritable, { save: async (data) => writeFileSync(name, data), saveSync: (data) => writeFileSync(name, data) }).fd;
}

export const closeSync = (descriptor: number) => handleOf(descriptor, 'close').closeSync();
export const fstatSync = (descriptor: number) => handleOf(descriptor, 'fstat').statSync();
export const fsyncSync = (): void => {};

export function readSync(descriptor: number, target: Uint8Array, offset?: number | { offset?: number; length?: number; position?: number | null }, length?: number, position?: number | null): number {
  if (typeof offset === 'object') return readSync(descriptor, target, offset.offset, offset.length, offset.position);
  return handleOf(descriptor, 'read').readSync(target, offset, length, position);
}

/** Where 1 and 2 lead. A program in a worker has these. */
export const outputs = new Map<number, (data: Uint8Array) => void>();

/** Text, or a part of some bytes: `writeSync(1, 'text')`, `writeSync(1, bytes, offset, length)`. */
export function writeSync(descriptor: number, data: Uint8Array | string, offset?: number, length?: number): number {
  const bytes = typeof data === 'string' ? toBuffer(data) : toBuffer(data).subarray(offset ?? 0, length === undefined ? undefined : (offset ?? 0) + length);
  const output = outputs.get(descriptor);
  if (!output) return handleOf(descriptor, 'write').writeSync(bytes);
  output(bytes);
  return bytes.length;
}

// Nothing here keeps these.
export const chmodSync = (): void => {};
export const utimesSync = (): void => {};
