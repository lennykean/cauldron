// Starts other programs, as `uv_spawn` does, and finds out how they ended.

import { address, bytes, call, fits, spawn, view } from './door.ts';
import { description, environment, SOCKET_VARIABLE } from './environment.ts';
import { setNonblocking } from './handles.ts';
import { Encoder } from './natives.ts';
import { BUFFER, reserve, SMALL, SYS } from './system.ts';

export interface Launch {
  file: string;
  /** With the name of the program. */
  args: string[];
  env: string[];
  cwd?: string;
  /** Does it get a session of its own, and no terminal? */
  isDetached: boolean;
  /** The open files of the new program: those of this one that it gets, or -1 for none. */
  files: number[];
}

const E2BIG = -7;
const ENOENT = -2;
const ENOEXEC = -8;
const EACCES = -13;
const ENOTDIR = -20;

const Flag = { SetSignals: 4, SetBlocked: 8, NewSession: 128 } as const;
const Action = { Dup: 2, Open: 3, Chdir: 4 } as const;
const ACTION_SIZE = 28;
const OPTIONS_SIZE = 56;
const O_RDWR = 2;
const F_DUPFD_CLOEXEC = 1030;

const encoder = new Encoder();

/** Writes the structures for the kernel one after the other. */
class Writer {
  #at: number;

  constructor(size: number) {
    this.#at = reserve(size);
  }

  /** Room for something, at an address that every number likes. */
  take(size: number): number {
    const at = (this.#at + 7) & ~7;
    this.#at = at + size;
    return at;
  }

  /** Writes a text, and where it is. */
  text(pointer: number, text: Uint8Array): void {
    const at = this.#at;
    bytes.set(text, at);
    this.#at += text.length;
    view.setUint32(pointer, address(at), true);
    view.setUint32(pointer + 4, text.length, true);
  }

  /** Everything is in front of this place. */
  get end(): number {
    return this.#at;
  }

  texts(pointer: number, texts: Uint8Array[]): void {
    const list = this.take(8 * texts.length);
    texts.forEach((text, index) => this.text(list + 8 * index, text));
    view.setUint32(pointer, address(list), true);
    view.setUint32(pointer + 4, texts.length, true);
  }
}

const NULL = encoder.encode('/dev/null');

/** Starts exactly this file. Returns the number of the process, or minus an error. */
function start(path: string, { args, env, cwd, isDetached, files }: Launch): number {
  const [name, folder] = [encoder.encode(path), cwd === undefined ? undefined : encoder.encode(cwd)];
  // Also for a child that gets no other variables: `process.execPath` has to work everywhere.
  const socket = `${SOCKET_VARIABLE}${environment.nodeSocket}`;
  const [argTexts, envTexts] = [args.map((text) => encoder.encode(text)), [...env, socket].map((text) => encoder.encode(text))];
  const sizeOf = (texts: Uint8Array[]) => texts.reduce((sum, { length }) => sum + length + 8, 0);
  const size = 4096 + name.length + (folder?.length ?? 0) + sizeOf(argTexts) + sizeOf(envTexts) + files.length * (ACTION_SIZE + 16);
  if (!fits(BUFFER + size)) return E2BIG;
  const writer = new Writer(size);
  const options = writer.take(OPTIONS_SIZE);
  bytes.fill(0, options, options + OPTIONS_SIZE);
  writer.text(options, name);
  writer.texts(options + 8, argTexts);
  writer.texts(options + 16, envTexts);
  const actions = writer.take(ACTION_SIZE * (files.length + 1));
  let count = 0;
  const act = (kind: number, fd: number, source = 0, flags = 0, text?: Uint8Array): void => {
    const at = actions + ACTION_SIZE * count++;
    [kind, fd, source, flags, 0, 0, 0].forEach((value, index) => view.setInt32(at + 4 * index, value, true));
    if (text) writer.text(at + 20, text);
  };
  files.forEach((source, fd) => {
    if (source >= 0) act(Action.Dup, fd, source);
    else if (fd < 3) act(Action.Open, fd, 0, fd ? O_RDWR : 0, NULL);
  });
  if (folder) act(Action.Chdir, 0, 0, 0, folder);
  view.setUint32(options + 24, address(actions), true);
  view.setUint32(options + 28, count, true);
  view.setUint32(options + 32, Flag.SetSignals | Flag.SetBlocked | (isDetached ? Flag.NewSession : 0), true);
  view.setBigUint64(options + 40, 0xffff_ffff_ffff_ffffn, true);
  return spawn(options, OPTIONS_SIZE, writer.end);
}

/** `execvpe`: looks for the program in the folders of the variable PATH, that of the new program. */
function find(launch: Launch): number {
  const run = (path: string): number => {
    const pid = start(path, launch);
    // A script that does not say what runs it.
    return pid === ENOEXEC ? start('/bin/sh', { ...launch, args: ['/bin/sh', path, ...launch.args.slice(1)] }) : pid;
  };
  const { file, env } = launch;
  if (!file) return ENOENT;
  if (file.includes('/')) return run(file);
  const folders = env.find((entry) => entry.startsWith('PATH='))?.slice(5) ?? '/usr/local/bin:/bin:/usr/bin';
  let failure = ENOENT;
  for (const folder of folders.split(':')) {
    const pid = run(folder ? `${folder}/${file}` : file);
    if (pid === EACCES) failure = pid;
    else if (pid !== ENOENT && pid !== ENOTDIR) return pid;
  }
  return failure;
}

/** Starts a program. Returns the number of the process, or minus an error. */
export function launch(options: Launch): number {
  const { files } = options;
  const copies: number[] = [];
  // A file whose number another one gets first has to be out of the way.
  const sources = files.map((source, fd) => {
    if (source < 0 || source >= fd) return source;
    const copy = call(SYS.fcntl, source, F_DUPFD_CLOEXEC, files.length);
    if (copy >= 0) copies.push(copy);
    return copy;
  });
  const failed = sources.find((source, fd) => source < 0 && files[fd]! >= 0);
  // Programs expect that reading their input waits for it.
  sources.slice(0, 3).forEach((source) => source >= 0 && setNonblocking(source, false));
  const pid = failed ?? find({ ...options, files: sources });
  for (const copy of copies) call(SYS.close, copy);
  return pid;
}

/** Two connected sockets: ours, and that of the new program. */
export function makePair(): [own: number, other: number] | number {
  const result = call(SYS.socketpair, 1, 1 | 0x80000, 0, SMALL); // AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC
  return result < 0 ? result : [view.getInt32(SMALL, true), view.getInt32(SMALL + 4, true)];
}

export interface Ending {
  status: number;
  /** The number of the signal, or 0. */
  signal: number;
}

const WNOHANG = 1;

/** Asks whether a child has ended. If yes, the kernel forgets it. */
export function endingOf(pid: number): Ending | undefined {
  const result = call(SYS.wait4, pid, SMALL, WNOHANG, 0);
  if (result === 0 || result === -4) return undefined;
  if (result < 0) return { status: 0, signal: 0 };
  const status = view.getInt32(SMALL, true);
  return { status: (status >> 8) & 0xff, signal: status & 0x7f };
}

const signalNames = new Map(Object.entries(description.constants.os.signals).map(([name, number]) => [number as number, name]));
// Some have two names, and the first one counts.
signalNames.set(6, 'SIGABRT').set(29, 'SIGIO');

export const signalName = (signal: number): string => signalNames.get(signal) ?? '';
