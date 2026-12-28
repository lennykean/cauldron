// What programs do with files, on top of Linux's calls. These do what libuv does, and return minus an error if
// something fails.
//
// Those that begin with `ask` make one call, and something else reads what it has written. So a request can do the first
// now and the second later, see performLater in requests.ts. `open`, `close`, `access` and `stat` are of this kind, too.

import { bytes, call, callLong, fits, LIST, NOT_YET, READ_NOW, RESOLVE, store, view } from './door.ts';
import {
  AT_FDCWD, BUFFER, BUFFER_SIZE, getText, OTHER_PATH, PATH, putPath, SMALL, STAT, SYS,
} from './system.ts';
import { decodeUtf8 } from './text.ts';
import { Encoder } from './natives.ts';

export type Path = string | Uint8Array;

const EINTR = -4;
const AT_SYMLINK_NOFOLLOW = 0x100;
const AT_REMOVEDIR = 0x200;
const AT_EMPTY_PATH = 0x1000;
export const O_CLOEXEC = 0o2000000;
export const O_DIRECTORY = 0o40000; // On arm64.
export const S_IFMT = 0o170000;
export const S_IFDIR = 0o040000;
export const S_IFREG = 0o100000;
export const S_IFLNK = 0o120000;

/** A call with one path. */
function withPath(path: Path, act: () => number): number {
  const length = putPath(PATH, path);
  if (length < 0) return length;
  for (;;) {
    const result = act();
    if (result !== EINTR) return result;
  }
}

function withPaths(first: Path, second: Path, act: () => number): number {
  const length = putPath(OTHER_PATH, second);
  return length < 0 ? length : withPath(first, act);
}

const patiently = (act: () => number): number => {
  for (;;) {
    const result = act();
    if (result !== EINTR) return result;
  }
};

export const open = (path: Path, flags: number, mode: number): number =>
  withPath(path, () => call(SYS.openat, AT_FDCWD, PATH, flags | O_CLOEXEC, mode));
/** Never again after EINTR: the number is free in any case, and can belong to somebody else. */
export const close = (fd: number): number => {
  const result = call(SYS.close, fd);
  return result === EINTR ? 0 : result;
};
export const access = (path: Path, mode: number): number => withPath(path, () => call(SYS.faccessat, AT_FDCWD, PATH, mode));
export const mkdir = (path: Path, mode: number): number => withPath(path, () => call(SYS.mkdirat, AT_FDCWD, PATH, mode));
export const rmdir = (path: Path): number => withPath(path, () => call(SYS.unlinkat, AT_FDCWD, PATH, AT_REMOVEDIR));
export const unlink = (path: Path): number => withPath(path, () => call(SYS.unlinkat, AT_FDCWD, PATH, 0));
export const rename = (from: Path, to: Path): number =>
  withPaths(from, to, () => call(SYS.renameat, AT_FDCWD, PATH, AT_FDCWD, OTHER_PATH));
/** `mask` says what somebody wants to know. */
export const addWatch = (fd: number, path: Path, mask: number): number => withPath(path, () => call(SYS.inotify_add_watch, fd, PATH, mask));
export const link = (from: Path, to: Path): number =>
  withPaths(from, to, () => call(SYS.linkat, AT_FDCWD, PATH, AT_FDCWD, OTHER_PATH, 0));
export const symlink = (target: Path, path: Path): number =>
  withPaths(target, path, () => call(SYS.symlinkat, PATH, AT_FDCWD, OTHER_PATH));
export const chmod = (path: Path, mode: number): number => withPath(path, () => call(SYS.fchmodat, AT_FDCWD, PATH, mode));
export const fchmod = (fd: number, mode: number): number => patiently(() => call(SYS.fchmod, fd, mode));
export const chown = (path: Path, uid: number, gid: number, follow = true): number =>
  withPath(path, () => call(SYS.fchownat, AT_FDCWD, PATH, uid, gid, follow ? 0 : AT_SYMLINK_NOFOLLOW));
export const fchown = (fd: number, uid: number, gid: number): number => patiently(() => call(SYS.fchown, fd, uid, gid));
export const fsync = (fd: number): number => patiently(() => call(SYS.fsync, fd));
export const fdatasync = (fd: number): number => patiently(() => call(SYS.fdatasync, fd));
export const ftruncate = (fd: number, size: number): number => patiently(() => callLong(SYS.ftruncate, fd, size));

/** Fills in a `struct statx` at `STAT`. */
const statx = (fd: number, path: number, flags: number): number => call(SYS.statx, fd, path, flags, 0xfff, STAT);
export const stat = (path: Path): number => withPath(path, () => statx(AT_FDCWD, PATH, 0));
export const lstat = (path: Path): number => withPath(path, () => statx(AT_FDCWD, PATH, AT_SYMLINK_NOFOLLOW));
export function fstat(fd: number): number {
  bytes[PATH] = 0;
  return patiently(() => statx(fd, PATH, AT_EMPTY_PATH));
}

export const statMode = (): number => view.getUint16(STAT + 28, true);
const long = (at: number): number => view.getUint32(at, true) + view.getInt32(at + 4, true) * 0x1_0000_0000;
export const statSize = (): number => long(STAT + 40);

const deviceAt = (at: number): [major: number, minor: number] => [view.getUint32(at, true), view.getUint32(at + 4, true)];
/** `makedev` of the C library. The parts that need more than 32 bits do not occur. */
const deviceNumber = ([major, minor]: [number, number]): number =>
  ((major & 0xfff) * 256 + (minor & 0xff)) + (minor & ~0xff) * 4096;

/** The fields of `FsStatsOffset`, as numbers. */
export function readStat(to: Float64Array | BigInt64Array): void {
  const at = STAT;
  const times = [at + 64, at + 112, at + 96, at + 80]; // Access, change of contents, change of anything, birth.
  if (to instanceof Float64Array) {
    to[0] = deviceNumber(deviceAt(at + 136));
    to[1] = view.getUint16(at + 28, true);
    to[2] = view.getUint32(at + 16, true);
    to[3] = view.getUint32(at + 20, true);
    to[4] = view.getUint32(at + 24, true);
    to[5] = deviceNumber(deviceAt(at + 128));
    to[6] = view.getUint32(at + 4, true);
    to[7] = long(at + 32);
    to[8] = long(at + 40);
    to[9] = long(at + 48);
    for (let index = 0; index < 4; index++) {
      to[10 + 2 * index] = long(times[index]!);
      to[11 + 2 * index] = view.getUint32(times[index]! + 8, true);
    }
    return;
  }
  to[0] = BigInt(deviceNumber(deviceAt(at + 136)));
  to[1] = BigInt(view.getUint16(at + 28, true));
  to[2] = BigInt(view.getUint32(at + 16, true));
  to[3] = BigInt(view.getUint32(at + 20, true));
  to[4] = BigInt(view.getUint32(at + 24, true));
  to[5] = BigInt(deviceNumber(deviceAt(at + 128)));
  to[6] = BigInt(view.getUint32(at + 4, true));
  to[7] = view.getBigInt64(at + 32, true);
  to[8] = view.getBigInt64(at + 40, true);
  to[9] = view.getBigInt64(at + 48, true);
  for (let index = 0; index < 4; index++) {
    to[10 + 2 * index] = view.getBigInt64(times[index]!, true);
    to[11 + 2 * index] = BigInt(view.getUint32(times[index]! + 8, true));
  }
}

/** The fields of `FsStatFsOffset`. */
export function statfs(path: Path, to: Float64Array | BigInt64Array): number {
  const result = withPath(path, () => call(SYS.statfs, PATH, STAT));
  if (result < 0) return result;
  // Their places in `struct statfs`, in units of 64 bits.
  [0, 1, 9, 2, 3, 4, 5, 6].forEach((place, index) => {
    if (to instanceof Float64Array) to[index] = long(STAT + 8 * place);
    else to[index] = view.getBigInt64(STAT + 8 * place, true);
  });
  return 0;
}

/** 0 for a file, 1 for a folder, or minus an error. */
export function kindOf(path: Path): number {
  const result = withPath(path, () => call(SYS.newfstatat, AT_FDCWD, PATH, STAT, 0));
  if (result < 0) return result;
  return (view.getUint32(STAT + 16, true) & S_IFMT) === S_IFDIR ? 1 : 0;
}

/** Reads into `to`. Regular files give as much as there is, everything else what is there now. */
export function read(fd: number, to: Uint8Array, position: number): number {
  let done = 0;
  while (done < to.length || !to.length) {
    const size = Math.min(to.length - done, BUFFER_SIZE);
    const count = patiently(() => (position < 0
      ? call(SYS.read, fd, BUFFER, size)
      : callLong(SYS.pread64, fd, BUFFER, size, position + done)));
    if (count < 0) return done || count;
    to.set(bytes.subarray(BUFFER, BUFFER + count), done);
    done += count;
    if (count < BUFFER_SIZE || count < size) break;
  }
  return done;
}

export function write(fd: number, from: Uint8Array, position: number): number {
  let done = 0;
  do {
    const part = from.subarray(done, done + BUFFER_SIZE);
    bytes.set(part, BUFFER);
    const count = patiently(() => (position < 0
      ? call(SYS.write, fd, BUFFER, part.length)
      : callLong(SYS.pwrite64, fd, BUFFER, part.length, position + done)));
    if (count < 0) return done || count;
    done += count;
    if (count < part.length) break;
  } while (done < from.length);
  return done;
}

/** Asks for so much of a file at most, and does not wait for a file that has nothing yet: see `ownNumber`. */
export const askRead = (fd: number, size: number, position: number): number =>
  callLong(READ_NOW, fd, BUFFER, size, position < 0 ? -1 : position);

/** Another number of the file for which `askRead` would have had to wait. Whoever gets it has to close it. */
export const ownNumber = (result: number): number | undefined => (result <= NOT_YET ? NOT_YET - result : undefined);

/** What `askRead` has read. In the meantime, the program can have given the memory to somebody else. */
export function takeRead(to: Uint8Array, count: number): number {
  if (count <= to.length) to.set(bytes.subarray(BUFFER, BUFFER + count));
  return count;
}

/** Reads everything up to the end. Returns the bytes, or minus an error. */
export function readToEnd(fd: number): Uint8Array<ArrayBuffer> | number {
  const info = fstat(fd);
  if (info < 0) return info;
  if ((statMode() & S_IFMT) === S_IFDIR) return -21; // EISDIR
  const size = (statMode() & S_IFMT) === S_IFREG ? statSize() : 0;
  let content = new Uint8Array(size || 65_536);
  let length = 0;
  for (;;) {
    if (length === content.length) {
      // Most files have the size that they say, so ask before making room for more.
      const count = patiently(() => call(SYS.read, fd, BUFFER, BUFFER_SIZE));
      if (count < 0) return count;
      if (!count) return content;
      const larger = new Uint8Array(Math.max(2 * content.length, length + count));
      larger.set(content);
      larger.set(bytes.subarray(BUFFER, BUFFER + count), length);
      content = larger;
      length += count;
    }
    const count = read(fd, content.subarray(length), -1);
    if (count < 0) return count;
    if (!count) return content.subarray(0, length);
    length += count;
  }
}

/** Reads a whole file, or returns minus an error. */
export function readFile(path: Path, flags = 0): Uint8Array<ArrayBuffer> | number {
  const fd = open(path, flags, 0o666);
  if (fd < 0) return fd;
  const content = readToEnd(fd);
  close(fd);
  return content;
}

/** The text of a file, or nothing if it cannot be read. */
export function readText(path: Path): string | undefined {
  const content = readFile(path);
  return typeof content === 'number' ? undefined : decodeUtf8(content, 0, content.length);
}

export const askReadlink = (path: Path): number => withPath(path, () => call(SYS.readlinkat, AT_FDCWD, PATH, OTHER_PATH, 4096));
/** What `askReadlink` or `askRealpath` have found. */
export const linkText = (length: number): string => getText(OTHER_PATH, length);

export function readlink(path: Path): string | number {
  const length = askReadlink(path);
  return length < 0 ? length : linkText(length);
}

/** The bytes of a link's target, for whoever does not want text. */
export const linkBytes = (length: number): Uint8Array => bytes.slice(OTHER_PATH, OTHER_PATH + length);

/** `uv_dirent_type_t`, by the numbers of Linux. */
const KINDS: Record<number, number> = { 8: 1, 4: 2, 10: 3, 1: 4, 12: 5, 2: 6, 6: 7 };

export interface Entry {
  name: Uint8Array;
  text: string;
  type: number;
}

/** Reads some entries of an open folder. None are left if there are none. */
export function readEntries(fd: number): Entry[] | number {
  const length = patiently(() => call(SYS.getdents64, fd, BUFFER, 65_536));
  if (length < 0) return length;
  const entries = entriesIn(length);
  return typeof entries === 'number' || entries.length || !length ? entries : readEntries(fd);
}

function entriesIn(length: number): Entry[] | number {
  const entries: Entry[] = [];
  for (let at = BUFFER; at < BUFFER + length; ) {
    const size = view.getUint16(at + 16, true);
    // An entry of nothing would never end.
    if (size < 20) return -5; // EIO
    let end = at + 19;
    while (bytes[end]) end++;
    const text = getText(at + 19, end - at - 19);
    if (text !== '.' && text !== '..') {
      entries.push({ name: bytes.slice(at + 19, end), text, type: KINDS[bytes[at + 18]!] ?? 0 });
    }
    at += size;
  }
  return entries;
}

const EOVERFLOW = -75;
const LIST_SIZE = 65_536;

export const askEntries = (path: Path): number => withPath(path, () => call(LIST, PATH, BUFFER, LIST_SIZE));

/** All entries of a folder, sorted as `scandir` does. `length` is what `askEntries` has returned. */
export function readdir(path: Path, length = askEntries(path)): Entry[] | number {
  if (length === EOVERFLOW) return readLargeFolder(path);
  if (length < 0) return length;
  const entries = entriesIn(length);
  return typeof entries === 'number' ? entries : sorted(entries);
}

const sorted = (entries: Entry[]): Entry[] => entries.sort((a, b) => (a.text < b.text ? -1 : a.text > b.text ? 1 : 0));

function readLargeFolder(path: Path): Entry[] | number {
  const fd = open(path, O_DIRECTORY, 0);
  if (fd < 0) return fd;
  const all: Entry[] = [];
  for (;;) {
    const entries = readEntries(fd);
    if (typeof entries === 'number') {
      close(fd);
      return entries;
    }
    if (!entries.length) break;
    all.push(...entries);
  }
  close(fd);
  return sorted(all);
}

/** The path without links, `.` and `..`. */
export const askRealpath = (path: Path): number => withPath(path, () => call(RESOLVE, PATH, OTHER_PATH, 4096));

function putTime(at: number, seconds: number): void {
  // As in libuv: whole nanoseconds, and never a negative part of a second.
  const whole = Math.floor(seconds);
  view.setBigInt64(at, BigInt(whole), true);
  view.setBigInt64(at + 8, BigInt(Math.floor((seconds - whole) * 1e6) * 1000), true);
}

export function utimes(path: Path | number, accessed: number, modified: number, follow = true): number {
  putTime(SMALL, accessed);
  putTime(SMALL + 16, modified);
  if (typeof path === 'number') return patiently(() => call(SYS.utimensat, path, 0, SMALL, 0));
  return withPath(path, () => call(SYS.utimensat, AT_FDCWD, PATH, SMALL, follow ? 0 : AT_SYMLINK_NOFOLLOW));
}

const O_EXCL = 0o200;
const O_CREAT = 0o100;
const O_WRONLY = 1;
const CopyFlag = { Exclusive: 1, Clone: 2, CloneOrFail: 4 } as const;

export function copyFile(from: Path, to: Path, flags: number): number {
  const source = open(from, 0, 0);
  if (source < 0) return source;
  const finish = (result: number, target = -1) => {
    if (target >= 0) close(target);
    close(source);
    return result;
  };
  const info = fstat(source);
  if (info < 0) return finish(info);
  const mode = statMode();
  const identity = [view.getUint32(STAT + 136, true), view.getUint32(STAT + 140, true), long(STAT + 32)];
  // Not O_TRUNC: it could be the same file.
  const target = open(to, O_WRONLY | O_CREAT | (flags & CopyFlag.Exclusive ? O_EXCL : 0), mode & 0o7777);
  if (target < 0) return finish(target);
  const other = fstat(target);
  if (other < 0) return finish(other, target);
  const isSame = [view.getUint32(STAT + 136, true), view.getUint32(STAT + 140, true), long(STAT + 32)]
    .every((part, index) => part === identity[index]);
  if (isSame) return finish(0, target);
  const changed = fchmod(target, mode & 0o7777);
  if (changed < 0 && changed !== -1) return finish(changed, target);
  if (flags & CopyFlag.CloneOrFail) return finish(-95, target); // ENOTSUP
  const cut = ftruncate(target, 0);
  if (cut < 0) return finish(cut, target);
  for (;;) {
    const count = patiently(() => call(SYS.read, source, BUFFER, BUFFER_SIZE));
    if (count <= 0) return finish(count, target);
    for (let done = 0; done < count; ) {
      const written = patiently(() => call(SYS.write, target, BUFFER + done, count - done));
      if (written < 0) return finish(written, target);
      done += written;
    }
  }
}

/** A name in a folder does not have to be text. Then the path is not either. */
function inside(folder: Path, { name, text }: Entry): Path {
  if (typeof folder === 'string') {
    if (!text.includes('\uFFFD')) return `${folder}/${text}`;
    folder = encoder.encode(folder);
  }
  const path = new Uint8Array(folder.length + 1 + name.length);
  path.set(folder);
  path[folder.length] = 47; // A slash.
  path.set(name, folder.length + 1);
  return path;
}

/** Removes a file, or a folder with everything in it. Links are not followed. */
export function removeAll(path: Path): number {
  const result = unlink(path);
  if (result !== -21 && result !== -1) return result === -2 ? 0 : result; // EISDIR, EPERM; ENOENT
  const entries = readdir(path);
  if (typeof entries === 'number') return entries === -20 ? result : entries;
  for (const entry of entries) {
    const removed = removeAll(inside(path, entry));
    if (removed < 0) return removed;
  }
  const removed = rmdir(path);
  return removed === -2 ? 0 : removed;
}

export { O_CREAT, O_EXCL };

export interface WholeFile { path: string; data: Uint8Array; mode: number }

const encoder = new Encoder();

/**
 * Writes files that nobody has yet, and the folders that they need, with one call for all of them. Returns whether it could.
 * If not, some of them can be there, and whoever writes them one by one hears why.
 */
export function storeFiles(files: readonly WholeFile[]): boolean {
  const all = files.map(({ path, data, mode }) => ({ path: encoder.encode(path), data, mode }));
  if (!fits(all.reduce((sum, { path, data }) => sum + 12 + path.length + data.length, BUFFER))) return false;
  let at = BUFFER;
  for (const { path, data, mode } of all) {
    [mode, path.length, data.length].forEach((value, index) => view.setUint32(at + 4 * index, value, true));
    bytes.set(path, at + 12);
    bytes.set(data, at + 12 + path.length);
    at += 12 + path.length + data.length;
  }
  return store(BUFFER, at - BUFFER) === 0;
}
