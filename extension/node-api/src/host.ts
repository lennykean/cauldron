// What Node's modules lead to.

/** A program that runs. */
export interface Program {
  readonly stdin: WritableStream<Uint8Array>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /** Resolves after the last output. Rejects with `code: 'ENOENT'` or `'EACCES'` if there is no such program. */
  readonly ended: Promise<{ code: number | null; signal: string | null }>;
  /** Rejects like `ended`. */
  readonly pid: Promise<number>;
  kill(signal?: string): void;
}

/** A program for Node that can exchange messages with the one that has started it. */
export interface ForkedProgram extends Program {
  send(message: unknown): void;
  /** Called with each message from the program, from the next turn on. */
  onMessage(listener: (message: unknown) => void): void;
}

export interface ForkOptions {
  cwd?: string;
  /** Everything that the program gets. */
  env: Record<string, string>;
  /** Options for Node itself. */
  execArgv: readonly string[];
}

export type EntryType = 'file' | 'directory' | 'symlink' | 'other';

export interface Entry {
  name: string;
  type: EntryType;
  /** Where a link leads. */
  target?: string;
  size: number;
  mode: number;
  user: number;
  group: number;
  /** Milliseconds since 1970. */
  modified: number;
}

/** Files by their absolute paths. Errors have the codes of Node, such as `ENOENT`. */
export interface HostFiles {
  /** With `follow`, it tells about the end of a link. `path` is where that is, without any link on the way. */
  stat(path: string, follow: boolean): Promise<Entry & { path: string }>;
  list(path: string): Promise<Entry[]>;
  read(path: string): Promise<Uint8Array>;
  /** Creates the file, or replaces what is in it. */
  write(path: string, data: Uint8Array): Promise<void>;
  /** Also creates the folders above it. */
  createFolder(path: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  /** A folder goes with everything in it. */
  remove(path: string): Promise<void>;
}

/** The same files for code that does not wait for a promise. Its thread stands still, so the page itself cannot have this. */
export interface HostFilesSync {
  stat(path: string, follow: boolean): Entry & { path: string };
  list(path: string): Iterable<Entry>;
  read(path: string): Uint8Array;
  write(path: string, data: Uint8Array): void;
  createFolder(path: string): void;
  move(from: string, to: string): void;
  remove(path: string): void;
  /** Tells what comes, goes and changes in a folder, and with `recursive` also below it. Returns what ends this. */
  watch(folder: string, recursive: boolean, listener: (event: 'rename' | 'change', path: string) => void): () => void;
  /** Tells what happens to one entry (file, link, or folder itself) through its parent folder. Returns what ends this. */
  watchEntry?(path: string, listener: (event: 'rename' | 'change', path: string) => void): () => void;
  /** Calls this when `path`'s folder changes, or after any change if no `path` is given. */
  poll(look: () => void, path?: string): () => void;
}

/** A connection with a program there. */
export interface Streams {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

/** The computer that code in the page takes for its own: a container. */
export interface Host {
  readonly home: string;
  readonly user: string;
  /** The variables that a program there starts with. */
  readonly env: Readonly<Record<string, string>>;
  /** `env` is everything that the program gets. */
  spawn(command: string, args: readonly string[], options: { cwd?: string; env: Record<string, string> }): Program;
  /** Runs a script for Node. Without this, `fork` fails. */
  fork?(script: string, args: readonly string[], options: ForkOptions): ForkedProgram;
  /** Ends a process and everything that it has started. */
  killTree(pid: number, signal: string): Promise<void>;
  isAlive(pid: number): Promise<boolean>;
  /**
   * A connection to a port on 127.0.0.1 there, or with a name, to that of another computer. Rejects with
   * `code: 'ECONNREFUSED'` if nobody listens, and with `'ENOTFOUND'` if there is no such computer.
   */
  connect(port: number, name?: string): Promise<Streams>;
  /**
   * Opens a socket there, for programs that connect to code in the page: a Unix socket, or a port on 127.0.0.1, where 0
   * means any that is free. Resolves when they can, with their connections, and with the port if it has one. Cancelling
   * closes the socket. Rejects with `code: 'EADDRINUSE'` if somebody has the port. Without this, only code in the page
   * can connect to a server.
   */
  listen?(place: { path: string } | { port: number }): Promise<{ port: number | null; connections: ReadableStream<Streams> }>;
  readonly files: HostFiles;
  readonly filesSync?: HostFilesSync;
}

let current: Host | undefined;

/** Has to be called before the code that uses Node's modules does anything. */
export function setHost(host: Host): void {
  current = host;
}

export function getHost(): Host {
  if (!current) throw new Error('There is no container yet that Node\'s modules could lead to');
  return current;
}

/** An error as Node's system calls have them. */
export function systemError(code: string, syscall: string, path?: string, dest?: string): NodeJS.ErrnoException {
  const text = texts[code] ?? 'unknown error';
  const error: NodeJS.ErrnoException = new Error(`${code}: ${text}, ${syscall}${path === undefined ? '' : ` '${path}'`}${dest === undefined ? '' : ` -> '${dest}'`}`);
  return Object.assign(error, { code, syscall, errno: numbers[code], path, ...(dest !== undefined && { dest }) });
}

const texts: Record<string, string> = {
  EACCES: 'permission denied',
  EADDRINUSE: 'address already in use',
  EBADF: 'bad file descriptor',
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset by peer',
  EEXIST: 'file already exists',
  EINVAL: 'invalid argument',
  EIO: 'i/o error',
  EISDIR: 'illegal operation on a directory',
  ELOOP: 'too many symbolic links encountered',
  ENOENT: 'no such file or directory',
  ENOSYS: 'function not implemented',
  ENOTDIR: 'not a directory',
  ENOTEMPTY: 'directory not empty',
  ESRCH: 'no such process',
};
const numbers: Record<string, number> = {
  EACCES: -13, EADDRINUSE: -98, EBADF: -9, ECONNREFUSED: -111, ECONNRESET: -104, EEXIST: -17, EINVAL: -22, EIO: -5, EISDIR: -21, ELOOP: -40, ENOENT: -2, ENOSYS: -38, ENOTDIR: -20, ENOTEMPTY: -39, ESRCH: -3,
};
