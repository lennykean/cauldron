// `fs`: the files of the container. What is here waits for the answers, and files/sync.ts has the rest.

import { Buffer } from 'buffer';
import { Readable, Writable } from 'stream';
import { getHost, systemError } from '../host.ts';
import { FileHandle, handleOf } from '../files/handles.ts';
import { forget, forgetFolder, isMemory, listMemory, readMemory, remember, statMemory } from '../files/memory.ts';
import {
  accessSync, appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, randomName, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync,
} from '../files/sync.ts';
import { constants, decoded, Dirent, encodingOf, pathOf, readFlags, Stats, toBuffer, type Encoding, type PathLike } from '../files/types.ts';
import { FSWatcher, unwatchFile, watch, watchFile } from '../files/watch.ts';

export { constants, Dirent, FSWatcher, Stats, unwatchFile, watch, watchFile };
export {
  accessSync, appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync,
};

export const promises = {
  constants,

  async stat(file: PathLike): Promise<Stats> {
    const name = pathOf(file);
    return statMemory(name) ?? new Stats(await getHost().files.stat(name, true));
  },

  async lstat(file: PathLike): Promise<Stats> {
    const name = pathOf(file);
    return statMemory(name) ?? new Stats(await getHost().files.stat(name, false).catch(during('lstat')));
  },

  async access(file: PathLike): Promise<void> {
    await promises.stat(file).catch(during('access'));
  },

  async realpath(file: PathLike): Promise<string> {
    const name = pathOf(file);
    return statMemory(name) ? name : (await getHost().files.stat(name, true).catch(during('realpath'))).path;
  },

  async readlink(file: PathLike): Promise<string> {
    const { target } = await getHost().files.stat(pathOf(file), false).catch(during('readlink'));
    if (target === undefined) throw systemError('EINVAL', 'readlink', pathOf(file));
    return target;
  },

  async readFile(file: PathLike | FileHandle, options?: Encoding): Promise<Buffer | string> {
    if (file instanceof FileHandle) return file.readFile(options);
    const name = pathOf(file);
    return decoded(readMemory(name) ?? (await getHost().files.read(name)), options);
  },

  async writeFile(file: PathLike | FileHandle, data: unknown): Promise<void> {
    if (file instanceof FileHandle) return file.writeFile(data as string);
    const name = pathOf(file);
    if (isMemory(name)) remember(name, toBuffer(data));
    else await getHost().files.write(name, toBuffer(data));
  },

  async appendFile(file: PathLike, data: unknown): Promise<void> {
    const old = await promises.readFile(file).catch(() => Buffer.alloc(0));
    await promises.writeFile(file, Buffer.concat([old as Buffer, toBuffer(data)]));
  },

  async readdir(folder: PathLike, options?: Encoding | { withFileTypes?: boolean }): Promise<string[] | Dirent[]> {
    const name = pathOf(folder);
    const entries = isMemory(name) ? listMemory(name) : await getHost().files.list(name);
    if (options && typeof options === 'object' && 'withFileTypes' in options && options.withFileTypes) return entries.map((entry) => new Dirent(entry.name, name, entry.type));
    return entries.map((entry) => entry.name);
  },

  async mkdir(folder: PathLike, options?: { recursive?: boolean } | number): Promise<string | undefined> {
    const name = pathOf(folder);
    if (isMemory(name)) return undefined;
    const isRecursive = typeof options === 'object' && options.recursive;
    if (!isRecursive && (await promises.stat(name).then(() => true, () => false))) throw systemError('EEXIST', 'mkdir', name);
    await getHost().files.createFolder(name);
    return isRecursive ? name : undefined;
  },

  async mkdtemp(prefix: string): Promise<string> {
    const name = randomName(prefix);
    await promises.mkdir(name);
    return name;
  },

  async unlink(file: PathLike): Promise<void> {
    const name = pathOf(file);
    if (forget(name)) return;
    if (isMemory(name)) throw systemError('ENOENT', 'unlink', name);
    await getHost().files.remove(name);
  },

  async rm(file: PathLike, { force }: { force?: boolean; recursive?: boolean } = {}): Promise<void> {
    const name = pathOf(file);
    forgetFolder(name);
    if (isMemory(name)) return;
    await getHost().files.remove(name).catch((error) => {
      if (!force) throw error;
    });
  },

  rmdir: (folder: PathLike) => promises.rm(folder),

  async rename(from: PathLike, to: PathLike): Promise<void> {
    const [source, target] = [pathOf(from), pathOf(to)];
    if (!isMemory(source)) return getHost().files.move(source, target);
    await promises.writeFile(target, readMemory(source));
    forget(source);
  },

  async copyFile(from: PathLike, to: PathLike): Promise<void> {
    await promises.writeFile(to, await promises.readFile(from));
  },

  async open(file: PathLike, flags: string | number = 'r'): Promise<FileHandle> {
    const name = pathOf(file);
    const { isNew, isAppending, isWritable } = readFlags(flags);
    const data = isNew ? Buffer.alloc(0) : ((await promises.readFile(name).catch((error) => {
      if (isAppending) return Buffer.alloc(0);
      throw error;
    })) as Buffer);
    return new FileHandle(name, data, isWritable, { save: (data) => promises.writeFile(name, data), saveSync: (data) => writeFileSync(name, data) });
  },

  // Nothing here keeps these.
  async chmod(): Promise<void> {},
  async utimes(): Promise<void> {},
};

/** The host only knows `stat`. This puts the name of what Node calls in its errors. */
const during = (syscall: string) => (error: NodeJS.ErrnoException): never => {
  throw error.code === undefined ? error : Object.assign(systemError(error.code, syscall, error.path), { cause: error });
};

/** Turns a function that returns a promise into one that takes a callback at the end. */
function withCallback<A extends unknown[], T>(run: (...args: A) => Promise<T>) {
  return (...args: unknown[]) => {
    const callback = args.pop() as (error: unknown, value?: T) => void;
    run(...(args as A)).then(
      (value) => callback(null, value),
      (error) => callback(error),
    );
  };
}

export const stat = withCallback(promises.stat);
export const lstat = withCallback(promises.lstat);
export const access = withCallback(promises.access);
export const readFile = withCallback(promises.readFile);
export const writeFile = withCallback(promises.writeFile);
export const appendFile = withCallback(promises.appendFile);
export const readdir = withCallback(promises.readdir);
export const mkdir = withCallback(promises.mkdir);
export const mkdtemp = withCallback(promises.mkdtemp);
export const unlink = withCallback(promises.unlink);
export const rm = withCallback(promises.rm);
export const rmdir = withCallback(promises.rmdir);
export const rename = withCallback(promises.rename);
export const copyFile = withCallback(promises.copyFile);
export const readlink = withCallback(promises.readlink);
export const chmod = withCallback(promises.chmod);
export const utimes = withCallback(promises.utimes);
export const realpath = Object.assign(withCallback(promises.realpath), { native: withCallback(promises.realpath) });

/** The only one that does not tell about errors. */
export function exists(file: PathLike, callback: (isThere: boolean) => void): void {
  promises.stat(file).then(() => callback(true), () => callback(false));
}

export function open(file: PathLike, flags: string | number, ...rest: unknown[]): void {
  const callback = rest.pop() as (error: unknown, descriptor?: number) => void;
  promises.open(file, flags).then((handle) => callback(null, handle.fd), callback);
}
export const close = withCallback(async (descriptor: number) => handleOf(descriptor, 'close').close());
export const fstat = withCallback(async (descriptor: number) => handleOf(descriptor, 'fstat').stat());

export function read(descriptor: number, target: Uint8Array, offset: number, length: number, position: number | null, callback: (error: unknown, bytesRead?: number, buffer?: Uint8Array) => void): void {
  withCallback(async () => readSync(descriptor, target, offset, length, position))((error: unknown, bytesRead?: number) => (error ? callback(error) : callback(null, bytesRead, target)));
}

/** Like `writeSync`, with a callback at the end. */
export function write(descriptor: number, data: Uint8Array | string, ...rest: unknown[]): void {
  const callback = rest.pop() as (error: unknown, written?: number, data?: Uint8Array | string) => void;
  withCallback(async () => writeSync(descriptor, data, ...(rest as number[])))((error: unknown, written?: number) => (error ? callback(error) : callback(null, written, data)));
}

export function createReadStream(file: PathLike, options?: Encoding): Readable {
  const stream = new Readable({ read() {}, encoding: encodingOf(options) as BufferEncoding | undefined });
  promises.readFile(file).then(
    (data) => {
      stream.push(data);
      stream.push(null);
    },
    (error) => stream.destroy(error),
  );
  return stream;
}
export type ReadStream = Readable;

/** The file appears when the stream ends. */
export class WriteStream extends Writable {
  readonly path: string;
  constructor(file: PathLike) {
    const pieces: Buffer[] = [];
    super({
      write(piece, encoding, done) {
        pieces.push(typeof piece === 'string' ? Buffer.from(piece, encoding) : piece);
        done();
      },
      final(done) {
        promises.writeFile(file, Buffer.concat(pieces)).then(() => done(), done);
      },
    });
    this.path = pathOf(file);
  }
}
export const createWriteStream = (file: PathLike) => new WriteStream(file);

const fs = {
  constants, promises, Stats, Dirent, FSWatcher, WriteStream,
  stat, lstat, access, exists, readFile, writeFile, appendFile, readdir, mkdir, mkdtemp, unlink, rm, rmdir, rename, copyFile, readlink, chmod, utimes, realpath, open, close, fstat, read, write,
  accessSync, appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync,
  createReadStream, createWriteStream, watch, watchFile, unwatchFile,
};
/** With `require`, it is an object that everybody can change, as in Node. Packages such as graceful-fs do. */
export { fs as 'module.exports' };
export default fs;
