// Node's `fs`: the files of the open container, as far as Git's extension uses them.
//
// The engine has a request for the contents of a folder, and none for a single file. One refresh of Git asks for
// ten files in `.git`, all in the same moment, so `entryOf` asks once for all files of a folder.

import { Readable } from 'stream';
import { ApiError, type FileEntry } from '@cauldron/api-client';
import { environment } from '../environment.ts';
import { dirname, basename } from 'path';

type Callback<T> = (error: NodeJS.ErrnoException | null, result: T) => void;

class Stats {
  readonly size: number;
  readonly mode: number;
  readonly mtimeMs: number;
  readonly mtime: Date;
  readonly name: string;
  readonly #type: FileEntry['type'] | null | undefined;

  constructor(entry: FileEntry, type: FileEntry['type'] | null | undefined) {
    this.name = entry.name;
    this.size = entry.size;
    this.mode = entry.mode;
    this.mtimeMs = entry.modified;
    this.mtime = new Date(entry.modified);
    this.#type = type;
  }

  isDirectory = (): boolean => this.#type === 'directory';
  isFile = (): boolean => this.#type === 'file';
  isSymbolicLink = (): boolean => this.#type === 'symlink';
}

const codes: Record<number, string> = { 403: 'EACCES', 404: 'ENOENT', 409: 'ENOTDIR' };

function errorOf(error: unknown, call: string, path: string): NodeJS.ErrnoException {
  const code = error instanceof ApiError ? (codes[error.status] ?? 'EIO') : 'EIO';
  return failure(code, call, path, (error as Error).message);
}

function failure(code: string, call: string, path: string, reason: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${reason}, ${call} '${path}'`), { code, syscall: call, path });
}

/** Requests of this moment. Later ones have to ask again, because the folder can have changed. */
const asking = new Map<string, Promise<FileEntry[]>>();

function list(folder: string): Promise<FileEntry[]> {
  const known = asking.get(folder);
  if (known) return known;
  const answer = Promise.resolve().then(() => {
    asking.delete(folder);
    const { files, place } = environment();
    return files.list(place, folder);
  });
  asking.set(folder, answer);
  return answer;
}

async function entryOf(path: string, call: string): Promise<FileEntry> {
  const folder = dirname(path);
  try {
    if (folder === path) {
      await list(path);
      return { name: '', type: 'directory', size: 0, mode: 0o755, user: 0, group: 0, modified: 0 };
    }
    const entry = (await list(folder)).find(({ name }) => name === basename(path));
    if (entry) return entry;
  } catch (error) {
    throw errorOf(error, call, path);
  }
  throw failure('ENOENT', call, path, 'no such file or directory');
}

/** Runs a small program for what the engine has no request for. */
async function run(call: string, path: string, command: string, ...args: string[]): Promise<string> {
  const { stdin, stdout, stderr, ended } = environment().spawn(command, args);
  stdin.close().catch(() => {});
  const [output, errors, { code }] = await Promise.all([new Response(stdout).text(), new Response(stderr).text(), ended]);
  if (code !== 0) throw failure(/no such file/i.test(errors) ? 'ENOENT' : 'EIO', call, path, errors.trim());
  return output;
}

const encodingOf = (options?: BufferEncoding | { encoding?: BufferEncoding | null } | null) => (typeof options === 'string' ? options : options?.encoding);

export const promises = {
  async readFile(path: string, options?: BufferEncoding | { encoding?: BufferEncoding | null }): Promise<string | Buffer> {
    const { files, place } = environment();
    let bytes;
    try {
      bytes = await files.read(place, path);
    } catch (error) {
      throw errorOf(error, 'open', path);
    }
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const encoding = encodingOf(options);
    return encoding ? buffer.toString(encoding) : buffer;
  },

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    const { files, place } = environment();
    await files.write(place, path, typeof data === 'string' ? new TextEncoder().encode(data) : data).catch((error) => {
      throw errorOf(error, 'open', path);
    });
  },

  async stat(path: string): Promise<Stats> {
    const entry = await entryOf(path, 'stat');
    if (entry.type === 'symlink' && !entry.targetType) throw failure('ENOENT', 'stat', path, 'the link leads nowhere');
    return new Stats(entry, entry.type === 'symlink' ? entry.targetType : entry.type);
  },

  async lstat(path: string): Promise<Stats> {
    const entry = await entryOf(path, 'lstat');
    return new Stats(entry, entry.type);
  },

  async access(path: string): Promise<void> {
    await promises.stat(path);
  },

  async readdir(path: string, options?: { withFileTypes?: boolean }): Promise<unknown[]> {
    const entries = await list(path).catch((error) => {
      throw errorOf(error, 'scandir', path);
    });
    return options?.withFileTypes ? entries.map((entry) => new Stats(entry, entry.type)) : entries.map(({ name }) => name);
  },

  /** Only starts a program if there is a link in the path. That is rare. */
  async realpath(path: string): Promise<string> {
    const folders = path.split('/').filter(Boolean);
    const entries = await Promise.all(folders.map((_, at) => entryOf('/' + folders.slice(0, at + 1).join('/'), 'realpath')));
    if (!entries.some(({ type }) => type === 'symlink')) return '/' + folders.join('/');
    return (await run('realpath', path, 'readlink', '-f', path)).replace(/\n$/, '');
  },

  async mkdir(path: string, options?: number | { recursive?: boolean }): Promise<void> {
    const recursive = typeof options === 'object' && options.recursive;
    if (!recursive) {
      if (await isThere(path)) throw failure('EEXIST', 'mkdir', path, 'file already exists');
      await promises.stat(dirname(path));
    }
    const { files, place } = environment();
    await files.createFolder(place, path).catch((error) => {
      throw errorOf(error, 'mkdir', path);
    });
  },

  async mkdtemp(prefix: string): Promise<string> {
    const path = prefix + Math.random().toString(36).slice(2, 8).padEnd(6, '0');
    await promises.mkdir(path);
    return path;
  },

  async rm(path: string, { force }: { recursive?: boolean; force?: boolean } = {}): Promise<void> {
    const { files, place } = environment();
    await files.remove(place, path).catch((error) => {
      const problem = errorOf(error, 'rm', path);
      if (!force || problem.code !== 'ENOENT') throw problem;
    });
  },

  unlink: (path: string) => promises.rm(path),
  rmdir: (path: string) => promises.rm(path),

  async symlink(target: string, path: string): Promise<void> {
    await run('symlink', path, 'ln', '-s', target, path);
  },
};

const isThere = (path: string) => promises.stat(path).then(() => true, () => false);

export function exists(path: string, callback: (isThere: boolean) => void): void {
  void isThere(path).then(callback);
}

export function readFile(path: string, options: BufferEncoding, callback: Callback<string>): void {
  promises.readFile(path, options).then((text) => callback(null, text as string), (error) => callback(error, ''));
}

export function stat(path: string, callback: Callback<Stats>): void {
  promises.stat(path).then((stats) => callback(null, stats), (error) => callback(error, undefined as never));
}

export function realpath(path: string, callback: Callback<string>): void {
  promises.realpath(path).then((real) => callback(null, real), (error) => callback(error, ''));
}
realpath.native = realpath;

/**
 * Nothing in the page can wait for the container. VS Code asks this in one place, for the version of a file in the
 * main worktree. If the file is not there, the comparison says so.
 */
export const existsSync = () => true;
export const unlinkSync = (path: string) => void promises.unlink(path).catch(() => {});

export function createReadStream(path: string, { encoding }: { encoding?: BufferEncoding } = {}): Readable {
  let hasStarted = false;
  const stream = new Readable({
    read() {
      if (hasStarted) return;
      hasStarted = true;
      promises.readFile(path).then(
        (bytes) => {
          this.push(bytes);
          this.push(null);
        },
        (error) => this.destroy(error),
      );
    },
  });
  if (encoding) stream.setEncoding(encoding);
  return Object.assign(stream, { close: () => stream.destroy() });
}

export const { writeFile, lstat, access, readdir, mkdir, mkdtemp, rm, unlink, symlink } = promises;

/** From VS Code's package `@vscode/fs-copyfile`. Links stay as they are. */
export async function cp(source: string, target: string): Promise<void> {
  await run('cp', target, 'cp', '-a', source, target);
}
