// `internalBinding('fs')` and `internalBinding('fs_dir')`: node_file.cc and node_dir.cc.

import { AsyncWrap } from '../async.ts';
import { call } from '../door.ts';
import { description, environment } from '../environment.ts';
import { codedError, systemError } from '../failures.ts';
import * as files from '../files.ts';
import type { Entry, Path } from '../files.ts';
import { beginRequest, endRequest, EPOLLIN, inThisRound, unwatch, watch, whenReady } from '../loop.ts';
import { fillRandom } from '../natives.ts';
import { askLater, begin, finish, FSReqCallback, isDetached, kUsePromises, perform, performLater } from '../requests.ts';
import { withOwnFrames } from '../stacks.ts';
import { BUFFER_SIZE, SYS } from '../system.ts';
import { bytesOf, decode, encode, Encoding, parseEncoding } from '../text.ts';
import { sleep } from './util.ts';
import { StatWatcher } from './watchers.ts';

export const STAT_FIELDS = 18;
const statValues = new Float64Array(2 * STAT_FIELDS);
const bigintStatValues = new BigInt64Array(2 * STAT_FIELDS);

/** Throws if a call has failed. */
function check(result: number, syscall: string, path?: Path, dest?: Path): number {
  if (result >= 0) return result;
  throw failure(result, syscall, path, dest);
}

const failure = (result: number, syscall: string, path?: Path, dest?: Path): Error => {
  if (!isDetached) return withOwnFrames(() => systemError(result, syscall, path, dest));
  // Nobody was on the stack when it happened.
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  try {
    return systemError(result, syscall, path, dest);
  } finally {
    Error.stackTraceLimit = limit;
  }
};

/** Names are text, or bytes for whoever wants them. */
export function encodeName(name: Uint8Array | string, encoding: unknown): unknown {
  if (encoding === undefined || encoding === 'utf8') {
    return typeof name === 'string' ? name : decode(name, 0, name.length, Encoding.Utf8);
  }
  const bytes = typeof name === 'string' ? encode(name) : name;
  const number = parseEncoding(encoding);
  if (number === Encoding.Buffer) return Object.setPrototypeOf(bytes, BufferPrototype());
  return decode(bytes, 0, bytes.length, number);
}
const BufferPrototype = (): object => (globalThis as any).Buffer.prototype;

type Request = unknown;

const statInto = (isBig: unknown, request: Request): Float64Array | BigInt64Array => {
  // `lib/` copies the shared ones at once. A request needs its own, because others may come in between.
  const to = isBig
    ? request === undefined ? bigintStatValues : new BigInt64Array(STAT_FIELDS)
    : request === undefined ? statValues : new Float64Array(STAT_FIELDS);
  files.readStat(to);
  return to;
};

const statWith = (get: (path: Path) => number, syscall: string) =>
  (path: Path, isBig: boolean, request: Request, throwIfNoEntry = true) =>
    performLater(request, () => get(path), (result) => {
      if (!throwIfNoEntry && (result === -2 || result === -20)) return undefined;
      check(result, syscall, path);
      return statInto(isBig, request);
    });

const twoPaths = (syscall: string, act: (from: Path, to: Path) => number) =>
  (from: Path, to: Path, request: Request) => perform(request, () => void check(act(from, to), syscall, from, to));

/** Creates a folder and those above it. Returns the first one that did not exist. */
function mkdirAll(path: string, mode: number): string | undefined {
  let first: string | undefined;
  const missing = [path];
  /** The folder above these is there. If they still cannot be made, it takes none: in /proc, or after its removal. */
  const tried = new Set<string>();
  while (missing.length) {
    const next = missing.pop()!;
    const result = files.mkdir(next, mode);
    if (result === 0) {
      first ??= next;
      continue;
    }
    if (result === -2) {
      const parent = parentOf(next);
      if (parent === next || tried.has(next)) check(result, 'mkdir', path);
      tried.add(next);
      missing.push(next, parent);
      continue;
    }
    if (result === -17 || result === -30 || result === -13 || result === -1) { // EEXIST, EROFS, EACCES, EPERM
      const kind = files.kindOf(next);
      if (kind === 1) continue;
      if (kind === 0) check(missing.length ? -20 : -17, 'mkdir', path); // ENOTDIR, EEXIST
    }
    check(result, 'mkdir', path);
  }
  return first;
}

function parentOf(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const at = trimmed.lastIndexOf('/');
  return at < 0 ? '.' : at === 0 ? '/' : trimmed.slice(0, at);
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function mkdtemp(prefix: string | Uint8Array): string {
  const start = typeof prefix === 'string' ? prefix : decode(prefix, 0, prefix.length, Encoding.Utf8);
  for (let attempt = 0; attempt < 100; attempt++) {
    const random = new Uint8Array(6);
    fillRandom(random);
    const path = start + Array.from(random, (value) => LETTERS[value % LETTERS.length]).join('');
    const result = files.mkdir(path, 0o700);
    if (result === 0) return path;
    if (result !== -17) check(result, 'mkdtemp', `${start}XXXXXX`);
  }
  throw failure(-17, 'mkdtemp', `${start}XXXXXX`);
}

/** `GetValidatedFd`: `lib/` leaves this to the bindings, and has the same check with the same words. */
const validNumber = (fd: unknown): number => (typeof fd === 'number' && (fd | 0) === fd && fd >= 0
  ? fd : environment.requireBuiltin('internal/fs/utils').getValidatedFd(fd));

/** These get the number of an open file first. */
const WITH_NUMBER = [
  'close', 'read', 'readBuffers', 'writeBuffer', 'writeBuffers', 'writeString', 'ftruncate', 'fsync', 'fdatasync', 'fstat', 'fchmod', 'fchown',
  'futimes',
] as const;

/** `GetValidFileMode`, for modes from 0 to 7. */
function validMode(mode: unknown): number {
  if (mode === undefined || mode === null) return 0;
  if (typeof mode !== 'number') throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'mode must be int32 or null/undefined');
  if (!Number.isFinite(mode)) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', 'mode is out of range');
  const value = Math.trunc(mode);
  if (value < 0 || value > 7) throw codedError(RangeError, 'ERR_OUT_OF_RANGE', 'mode is out of range: >= 0 && <= 7');
  return value;
}

const positionOf = (position: unknown): number =>
  (typeof position === 'bigint' ? Number(position) : typeof position === 'number' ? position : -1);

const part = (buffer: ArrayBufferView, offset: number, length: number): Uint8Array =>
  bytesOf(buffer).subarray(offset, offset + length);

/** Can reading or writing take long? Then the loop has to go on in the meantime. */
function isSlow(fd: number): boolean {
  if (files.fstat(fd) < 0) return false;
  const kind = files.statMode() & files.S_IFMT;
  return kind !== files.S_IFREG && kind !== files.S_IFDIR && kind !== 0o060000;
}

/**
 * Reads as soon as there is something. `own` is a number of the same file that nobody else has: somebody can wait for the
 * other one as well, or close it, and then it belongs to another file.
 */
function readWhenReady(own: number, act: (fd: number) => unknown, end: Parameters<typeof finish>[0]): void {
  beginRequest();
  const goOn = () => {
    unwatch(own);
    endRequest();
    finish(end, whenReady, () => {
      try {
        return act(own);
      } finally {
        files.close(own);
      }
    });
  };
  if (watch(own, EPOLLIN, goOn) < 0) goOn();
}

function slowly(request: Request, fd: number, act: (fd: number) => unknown): unknown {
  const own = request !== undefined && isSlow(fd) ? call(SYS.fcntl, fd, 1030, 0) : -1; // F_DUPFD_CLOEXEC
  if (own < 0) return perform(request, () => act(fd));
  const { promise, end } = begin(request);
  readWhenReady(own, act, end);
  return promise;
}

function read(request: Request, fd: number, to: Uint8Array, position: number): unknown {
  const act = (from: number) => check(files.read(from, to, position), 'read');
  // More than one call can carry. Nothing may come between its parts.
  if (request === undefined || to.length > BUFFER_SIZE) return slowly(request, fd, act);
  const { promise, end } = begin(request);
  askLater(() => files.askRead(fd, to.length, position), (count) => {
    const own = files.ownNumber(count);
    if (own !== undefined) readWhenReady(own, act, end);
    else finish(end, inThisRound, () => files.takeRead(to, check(count, 'read')));
  });
  return promise;
}

function readBuffers(fd: number, buffers: ArrayBufferView[], position: number): number {
  let done = 0;
  for (const buffer of buffers) {
    const to = bytesOf(buffer);
    const count = files.read(fd, to, position < 0 ? -1 : position + done);
    if (count < 0) return done || count;
    done += count;
    if (count < to.length) break;
  }
  return done;
}

function writeBuffers(fd: number, buffers: ArrayBufferView[], position: number): number {
  // One call for all of them, so that nobody else can write in between.
  const all = new Uint8Array(buffers.reduce((sum, { byteLength }) => sum + byteLength, 0));
  let at = 0;
  for (const buffer of buffers) {
    all.set(bytesOf(buffer), at);
    at += buffer.byteLength;
  }
  return files.write(fd, all, position);
}

/** `ctx` gets the error of a synchronous call, and `lib/` throws it. */
interface Context {
  errno?: number;
  code?: string;
  syscall?: string;
}

function write(fd: number, from: Uint8Array, position: number, request: Request, context: Context | undefined): unknown {
  if (request === undefined && context) {
    const written = files.write(fd, from, position);
    if (written >= 0) return written;
    context.errno = written;
    context.syscall = 'write';
    return undefined;
  }
  return perform(request, () => check(files.write(fd, from, position), 'write'));
}

/** The numbers of the names that lib/internal/modules/esm/resolve.js tries. */
const MAINS = ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node'];
const INDEXES = ['.js', '.json', '.node'];

function legacyMainResolve(folder: string, main: string | undefined, base: string | undefined): number {
  const root = folder.replace(/\/+$/, '');
  const path = main && normalize(`${root}/${main}`);
  if (path) {
    const found = MAINS.findIndex((end) => files.kindOf(path + end) === 0);
    if (found >= 0) return found;
  }
  const found = INDEXES.findIndex((end) => files.kindOf(`${root}/index${end}`) === 0);
  if (found >= 0) return MAINS.length + found;
  const from = base === undefined ? '' : ` imported from ${base}`;
  const error = codedError(Error, 'ERR_MODULE_NOT_FOUND', `Cannot find package '${path ?? `${root}/index.js`}'${from}`);
  throw error;
}

/** Removes `.` and `..` from an absolute path. */
export function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}

function rmSync(path: string, maxRetries: number, isRecursive: boolean, retryDelay: number): void {
  const info = files.lstat(path);
  if (info === -2) return;
  if (info >= 0 && (files.statMode() & files.S_IFMT) === files.S_IFDIR && !isRecursive) {
    throw codedError(Error, 'ERR_FS_EISDIR', `Path is a directory: ${path}`);
  }
  const busy = new Set([-16, -24, -23, -39, -1]); // EBUSY, EMFILE, ENFILE, ENOTEMPTY, EPERM
  let result = info < 0 ? info : files.removeAll(path);
  for (let attempt = 1; busy.has(result) && attempt <= maxRetries; attempt++) {
    sleep(Math.floor((attempt * retryDelay) / 1000) * 1000);
    result = files.removeAll(path);
  }
  if (result >= 0) return;
  const texts: Record<number, string> = {
    [-1]: 'Operation not permitted:', [-39]: 'Directory not empty:', [-20]: 'Not a directory:', [-13]: 'Permission denied:',
  };
  throw withOwnFrames(() => systemError(result, 'rm', path, undefined, texts[result]));
}

function closeLater(request: Request, fd: number, syscall: string): unknown {
  if (request === undefined) return void check(files.close(fd), syscall);
  const { promise, end } = begin(request);
  // The number is free in any case, and can belong to somebody else by now.
  askLater(() => files.close(fd), (result) => finish(end, inThisRound, () => void (result === -4 || check(result, syscall))), true);
  return promise;
}

/** An open file that belongs to an object, for `fs/promises`. */
export class FileHandle extends AsyncWrap {
  #fd: number;

  constructor(fd: number) {
    super('FILEHANDLE');
    this.#fd = fd;
  }

  get fd(): number {
    return this.#fd;
  }

  close(): Promise<unknown> {
    const fd = this.#fd;
    this.#fd = -1;
    return closeLater(kUsePromises, fd, 'close') as Promise<unknown>;
  }

  closeSync(): void {
    const fd = this.#fd;
    this.#fd = -1;
    check(files.close(fd), 'close');
  }

  releaseFD(): number {
    const fd = this.#fd;
    this.#fd = -1;
    return fd;
  }
}

/** An open folder. Each call gives a few names and their kinds, one after the other. */
class DirHandle extends AsyncWrap {
  #fd: number;
  #left: Entry[] = [];

  constructor(fd: number) {
    super('DIRHANDLE');
    this.#fd = fd;
  }

  read(encoding: unknown, size: number, request?: Request): unknown {
    return perform(request, () => {
      if (!this.#left.length) {
        const entries = files.readEntries(this.#fd);
        if (typeof entries === 'number') throw failure(entries, 'scandir');
        this.#left = entries;
      }
      const entries = this.#left.splice(0, size);
      return entries.length ? entries.flatMap(({ name, type }) => [encodeName(name, encoding), type]) : null;
    });
  }

  close(request?: Request): unknown {
    const fd = this.#fd;
    this.#fd = -1;
    return closeLater(request, fd, 'closedir');
  }
}

const opendir = (path: Path, _encoding: unknown, request?: Request): unknown =>
  performLater(request, () => files.open(path, files.O_DIRECTORY, 0), (fd) => new DirHandle(check(fd, 'opendir', path)));

export const makeFsDir = () => ({
  opendir,
  opendirSync: (path: Path) => opendir(path, undefined),
});

export function makeFs(): object {
  const all: Record<string, unknown> = makeAll();
  for (const name of WITH_NUMBER) {
    const act = all[name] as (fd: number, ...rest: unknown[]) => unknown;
    all[name] = (fd: unknown, ...rest: unknown[]) => act(validNumber(fd), ...rest);
  }
  return all;
}

const makeAll = () => ({
  ...description.bindings.fs,
  kFsStatsFieldsNumber: STAT_FIELDS,
  kUsePromises,
  statValues,
  bigintStatValues,
  statFsValues: new Float64Array(8),
  bigintStatFsValues: new BigInt64Array(8),
  FSReqCallback,
  FileHandle,
  StatWatcher,

  access(path: Path, wanted: unknown, request: Request): unknown {
    const mode = validMode(wanted);
    return performLater(request, () => files.access(path, mode), (result) => void check(result, 'access', path));
  },
  existsSync: (path: Path) => files.access(path, 0) >= 0,
  open: (path: Path, flags: number, mode: number, request: Request) =>
    performLater(request, () => files.open(path, flags, mode), (fd) => check(fd, 'open', path)),
  openFileHandle: (path: Path, flags: number, mode: number, request: Request) =>
    performLater(request, () => files.open(path, flags, mode), (fd) => new FileHandle(check(fd, 'open', path))),
  close: (fd: number, request: Request) => closeLater(request, fd, 'close'),

  read: (fd: number, buffer: ArrayBufferView, offset: number, length: number, position: unknown, request: Request) =>
    read(request, fd, part(buffer, offset, length), positionOf(position)),
  readBuffers: (fd: number, buffers: ArrayBufferView[], position: unknown, request: Request) =>
    slowly(request, fd, (from) => check(readBuffers(from, buffers, positionOf(position)), 'read')),
  readFileUtf8(path: Path | number, flags: number): string {
    const isOpen = typeof path === 'number';
    const fd = isOpen ? path : check(files.open(path, flags, 0o666), 'open', path);
    const content = files.readToEnd(fd);
    if (!isOpen) files.close(fd);
    if (typeof content === 'number') throw failure(content, 'read');
    return decode(content, 0, content.length, Encoding.Utf8);
  },

  writeBuffer: (
    fd: number, buffer: ArrayBufferView, offset: number, length: number, position: unknown, request: Request, context?: Context,
  ) => write(fd, part(buffer, offset, length), positionOf(position), request, context),
  writeBuffers: (fd: number, buffers: ArrayBufferView[], position: unknown, request: Request) =>
    perform(request, () => check(writeBuffers(fd, buffers, positionOf(position)), 'write')),
  writeString: (fd: number, text: string, position: unknown, encoding: unknown, request: Request, context?: Context) =>
    write(fd, encode(text, parseEncoding(encoding)), positionOf(position), request, context),
  writeFileUtf8(path: Path | number, text: string, flags: number, mode: number): void {
    const isOpen = typeof path === 'number';
    const fd = isOpen ? path : check(files.open(path, flags, mode), 'open', path);
    let content: Uint8Array = encode(text);
    try {
      while (content.length) content = content.subarray(check(files.write(fd, content, -1), 'write', isOpen ? undefined : path));
    } finally {
      if (!isOpen) files.close(fd);
    }
  },

  rename: twoPaths('rename', files.rename),
  link: twoPaths('link', files.link),
  symlink: (target: Path, path: Path, _flags: number, request: Request) =>
    perform(request, () => void check(files.symlink(target, path), 'symlink', target, path)),
  copyFile(from: Path, to: Path, wanted: unknown, request: Request): unknown {
    const mode = validMode(wanted);
    return perform(request, () => void check(files.copyFile(from, to, mode), 'copyfile', from, to));
  },
  ftruncate: (fd: number, size: number, request: Request) => perform(request, () => void check(files.ftruncate(fd, size), 'ftruncate')),
  fsync: (fd: number, request: Request) => perform(request, () => void check(files.fsync(fd), 'fsync')),
  fdatasync: (fd: number, request: Request) => perform(request, () => void check(files.fdatasync(fd), 'fdatasync')),
  rmdir: (path: Path, request: Request) => perform(request, () => void check(files.rmdir(path), 'rmdir', path)),
  unlink: (path: Path, request: Request) => perform(request, () => void check(files.unlink(path), 'unlink', path)),
  rmSync,
  mkdir: (path: string, mode: number, isRecursive: boolean, request: Request) => perform(request, () =>
    (isRecursive ? mkdirAll(path, mode) : void check(files.mkdir(path, mode), 'mkdir', path))),
  mkdtemp: (prefix: string, encoding: unknown, request: Request) => perform(request, () => encodeName(mkdtemp(prefix), encoding)),
  readdir: (path: Path, encoding: unknown, withTypes: boolean, request: Request) => performLater(request, () => files.askEntries(path), (length) => {
    const entries = files.readdir(path, length);
    if (typeof entries === 'number') throw failure(entries, 'scandir', path);
    const names = entries.map(({ name, text }) => (encoding === undefined || encoding === 'utf8' ? text : encodeName(name, encoding)));
    return withTypes ? [names, entries.map(({ type }) => type)] : names;
  }),
  internalModuleStat: (path: string) => files.kindOf(path),
  stat: statWith(files.stat, 'stat'),
  lstat: statWith(files.lstat, 'lstat'),
  fstat: (fd: number, isBig: boolean, request: Request, shouldNotThrow?: boolean) => performLater(request, () => files.fstat(fd), (result) => {
    if (result < 0 && shouldNotThrow) return undefined;
    check(result, 'fstat');
    return statInto(isBig, request);
  }),
  statfs: (path: Path, isBig: boolean, request: Request) => perform(request, () => {
    const to = isBig ? new BigInt64Array(8) : new Float64Array(8);
    check(files.statfs(path, to), 'statfs', path);
    return to;
  }),
  readlink: (path: Path, encoding: unknown, request: Request) => performLater(request, () => files.askReadlink(path), (length) =>
    encodeName(files.linkBytes(check(length, 'readlink', path)), encoding)),
  realpath: (path: Path, encoding: unknown, request: Request) => performLater(request, () => files.askRealpath(path), (length) =>
    encodeName(files.linkBytes(check(length, 'realpath', path)), encoding)),
  chmod: (path: Path, mode: number, request: Request) => perform(request, () => void check(files.chmod(path, mode), 'chmod', path)),
  fchmod: (fd: number, mode: number, request: Request) => perform(request, () => void check(files.fchmod(fd, mode), 'fchmod')),
  chown: (path: Path, uid: number, gid: number, request: Request) =>
    perform(request, () => void check(files.chown(path, uid, gid), 'chown', path)),
  fchown: (fd: number, uid: number, gid: number, request: Request) =>
    perform(request, () => void check(files.fchown(fd, uid, gid), 'fchown')),
  lchown: (path: Path, uid: number, gid: number, request: Request) =>
    perform(request, () => void check(files.chown(path, uid, gid, false), 'lchown', path)),
  utimes: (path: Path, accessed: number, modified: number, request: Request) =>
    perform(request, () => void check(files.utimes(path, accessed, modified), 'utime', path)),
  futimes: (fd: number, accessed: number, modified: number, request: Request) =>
    perform(request, () => void check(files.utimes(fd, accessed, modified), 'futime')),
  lutimes: (path: Path, accessed: number, modified: number, request: Request) =>
    perform(request, () => void check(files.utimes(path, accessed, modified, false), 'lutime', path)),
  legacyMainResolve,
  getFormatOfExtensionlessFile(path: string): number {
    const fd = files.open(path, 0, 0);
    if (fd < 0) return 0;
    const start = new Uint8Array(4);
    files.read(fd, start, 0);
    files.close(fd);
    return start[0] === 0 && start[1] === 0x61 && start[2] === 0x73 && start[3] === 0x6d ? 1 : 0;
  },
});
