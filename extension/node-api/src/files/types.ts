// What the functions of `fs` take and return.

import { Buffer } from 'buffer';
import path from 'path';
import type { Entry, EntryType } from '../host.ts';

/** The questions that `Stats` and `Dirent` both answer. */
class Kind {
  readonly #type: EntryType;

  constructor(type: EntryType) {
    this.#type = type;
  }

  isFile = () => this.#type === 'file';
  isDirectory = () => this.#type === 'directory';
  isSymbolicLink = () => this.#type === 'symlink';
  isBlockDevice = () => false;
  isCharacterDevice = () => false;
  isFIFO = () => false;
  isSocket = () => false;
}

/** The numbers of `st_mode` for each type. */
const formats: Record<EntryType, number> = { file: 0o100000, directory: 0o040000, symlink: 0o120000, other: 0 };

export class Stats extends Kind {
  readonly size: number;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly mtimeMs: number;
  readonly atimeMs: number;
  readonly ctimeMs: number;
  readonly birthtimeMs: number;
  readonly dev = 1;
  readonly ino = 0;
  readonly nlink = 1;

  constructor({ size, mode, user, group, modified, type }: Omit<Entry, 'name'>) {
    super(type);
    this.size = size;
    this.mode = mode | formats[type];
    this.uid = user;
    this.gid = group;
    this.mtimeMs = this.atimeMs = this.ctimeMs = this.birthtimeMs = modified;
  }

  get mtime(): Date {
    return new Date(this.mtimeMs);
  }
  get atime(): Date {
    return new Date(this.atimeMs);
  }
  get ctime(): Date {
    return new Date(this.ctimeMs);
  }
  get birthtime(): Date {
    return new Date(this.birthtimeMs);
  }
}

export class Dirent extends Kind {
  readonly name: string;
  readonly parentPath: string;
  readonly path: string;

  constructor(name: string, folder: string, type: EntryType) {
    super(type);
    this.name = name;
    this.parentPath = this.path = folder;
  }
}

export type PathLike = string | URL | Uint8Array;
export type Encoding = string | { encoding?: string | null } | null | undefined;

export function pathOf(file: PathLike): string {
  if (typeof file === 'string') return path.resolve(file);
  if (file instanceof URL) return decodeURIComponent(file.pathname);
  return Buffer.from(file).toString();
}

export const encodingOf = (options: Encoding) => (typeof options === 'string' ? options : options?.encoding) ?? undefined;

export function toBuffer(data: unknown, encoding?: string): Buffer {
  if (typeof data === 'string') return Buffer.from(data, encoding as BufferEncoding | undefined);
  const { buffer, byteOffset, byteLength } = data as Uint8Array;
  return Buffer.from(buffer, byteOffset, byteLength);
}

export function decoded(data: Uint8Array, options: Encoding): Buffer | string {
  const encoding = encodingOf(options);
  const buffer = toBuffer(data);
  return encoding && encoding !== 'buffer' ? buffer.toString(encoding as BufferEncoding) : buffer;
}

export const constants = {
  F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_EXCL: 128, O_TRUNC: 512, O_APPEND: 1024, S_IFMT: 61440, S_IFREG: 32768, S_IFDIR: 16384, S_IFLNK: 40960,
};

/** What `flags` of `open` ask for. They are letters or a number. */
export function readFlags(flags: string | number): { isNew: boolean; isExclusive: boolean; isAppending: boolean; isWritable: boolean; mayCreate: boolean } {
  if (typeof flags === 'string') {
    const [isNew, isAppending] = [/^w/.test(flags), /^a/.test(flags)];
    return { isNew, isAppending, isExclusive: flags.includes('x'), isWritable: /[wa+]/.test(flags), mayCreate: isNew || isAppending };
  }
  const has = (flag: number) => (flags & flag) !== 0;
  return { isNew: has(constants.O_TRUNC), isAppending: has(constants.O_APPEND), isExclusive: has(constants.O_EXCL), isWritable: (flags & 3) !== 0, mayCreate: has(constants.O_CREAT) };
}
