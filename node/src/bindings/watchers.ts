// `internalBinding('fs_event_wrap')`, and the `StatWatcher` of `internalBinding('fs')`: what `fs.watch` and `fs.watchFile`
// use. fs_event_wrap.cc and node_stat_watcher.cc in Node, and the parts of libuv below them.

import { call } from '../door.ts';
import * as files from '../files.ts';
import { HandleWrap } from '../handle.ts';
import { callAfter, EPOLLIN, inThisRound, loopTime, watch, whenReady } from '../loop.ts';
import { callBack } from '../requests.ts';
import { BUFFER, BUFFER_SIZE, getBytes, SYS } from '../system.ts';
import { encode } from '../text.ts';
import { encodeName, STAT_FIELDS } from './fs.ts';

// --- Told by the kernel -----------------------------------------------------------------------------

const IN = { Modify: 0x2, Attrib: 0x4, MovedFrom: 0x40, MovedTo: 0x80, Create: 0x100, Delete: 0x200, DeleteSelf: 0x400, MoveSelf: 0x800 } as const;
/** Everything else means that a name is new or gone. */
const CHANGES = IN.Modify | IN.Attrib;
const WANTED = Object.values(IN).reduce((all, one) => all | one, 0);
const NONBLOCK_CLOEXEC = 0x80800;
/** Number, mask, cookie and length of the name, which comes next. */
const EVENT_SIZE = 16;
const SLASH = 47;

/** The file that says what has happened, or -1. All watchers share it. */
let notices = -1;
/** By the numbers of the kernel, which gives the same one for the same file. */
const watched = new Map<number, { name: Uint8Array; watchers: Set<FSEvent> }>();

function begin(): number {
  if (notices >= 0) return 0;
  const fd = call(SYS.inotify_init1, NONBLOCK_CLOEXEC);
  if (fd < 0) return fd;
  const result = watch(fd, EPOLLIN, readNotices);
  if (result < 0) {
    files.close(fd);
    return result;
  }
  notices = fd;
  return 0;
}

function readNotices(): boolean {
  const size = call(SYS.read, notices, BUFFER, BUFFER_SIZE);
  if (size <= 0) return false;
  const events = getBytes(BUFFER, size);
  const numbers = new DataView(events.buffer);
  for (let at = 0; at + EVENT_SIZE <= size; ) {
    const [id, mask, length] = [numbers.getInt32(at, true), numbers.getUint32(at + 4, true), numbers.getUint32(at + 12, true)];
    const text = events.subarray(at + EVENT_SIZE, at + EVENT_SIZE + length);
    at += EVENT_SIZE + length;
    const found = watched.get(id);
    if (!found) continue;
    const end = text.indexOf(0);
    const name = length ? text.slice(0, end < 0 ? length : end) : found.name;
    const what = mask & ~CHANGES ? 'rename' : 'change';
    for (const watcher of found.watchers) inThisRound(() => FSEvent.tell(watcher, what, name));
  }
  return true;
}

/** What is told about the file itself. */
function lastPart(path: files.Path): Uint8Array {
  const bytes = typeof path === 'string' ? encode(path) : path;
  let end = bytes.length;
  while (end > 1 && bytes[end - 1] === SLASH) end--;
  return bytes.slice(end > 1 ? bytes.lastIndexOf(SLASH, end - 1) + 1 : 0, end);
}

export class FSEvent extends HandleWrap {
  #id = -1;
  #encoding: unknown;

  constructor() {
    super('FSEVENTWRAP');
  }

  get initialized(): boolean {
    return this.#id >= 0 && this.isOpen;
  }

  start(path: files.Path, isPersistent: boolean, _isRecursive: boolean, encoding: unknown): number {
    const id = begin() || files.addWatch(notices, path, WANTED);
    if (id < 0) {
      this.close();
      return id;
    }
    this.#id = id;
    this.#encoding = encoding;
    const found = watched.get(id) ?? { name: lastPart(path), watchers: new Set() };
    found.watchers.add(this);
    watched.set(id, found);
    this.setActive(true);
    if (!isPersistent) this.unref();
    return 0;
  }

  protected override release(): void {
    const found = watched.get(this.#id);
    if (!found?.watchers.delete(this) || found.watchers.size) return;
    watched.delete(this.#id);
    call(SYS.inotify_rm_watch, notices, this.#id);
  }

  static tell(watcher: FSEvent, what: string, name: Uint8Array): void {
    if (watcher.isOpen) callBack(watcher as any, 'onchange', 0, what, encodeName(name, watcher.#encoding));
  }
}

// --- Looking from time to time ----------------------------------------------------------------------

/** Device, mode, owners, inode, size and times. That somebody has read it does not count, nor do links and blocks. */
const COMPARED = [0, 1, 3, 4, 7, 8, 12, 13, 14, 15, 16, 17];

type State = Float64Array | BigInt64Array;

export class StatWatcher extends HandleWrap {
  readonly #isBig: boolean;
  #path: files.Path = '';
  #interval = 0;
  /** 0 before the first look, 1 after a good one, otherwise the error. */
  #result = 0;
  #last: State;
  #cancel = () => {};

  constructor(isBig: boolean) {
    super('STATWATCHER');
    this.#isBig = isBig;
    this.#last = this.#states(1);
  }

  start(path: files.Path, interval: number): number {
    [this.#path, this.#interval] = [path, Math.max(interval, 1)];
    this.setActive(true);
    whenReady(() => this.#look());
    return 0;
  }

  #states(count: number): State {
    return new (this.#isBig ? BigInt64Array : Float64Array)(count * STAT_FIELDS);
  }

  #look(): void {
    if (!this.isOpen) return;
    const started = loopTime();
    const [now, last, before] = [this.#states(1), this.#last, this.#result];
    const result = files.stat(this.#path);
    if (result < 0) {
      // The last good state stays, for the moment when the file is back.
      this.#result = result;
      if (before !== result) this.#tell(result, now, last);
    } else {
      files.readStat(now);
      this.#last = now;
      this.#result = 1;
      if (before < 0 || (before && COMPARED.some((index) => now[index] !== last[index]))) this.#tell(0, now, last);
    }
    if (this.isOpen) this.#cancel = callAfter(this.#interval - ((loopTime() - started) % this.#interval), () => this.#look());
  }

  #tell(result: number, now: State, last: State): void {
    const both = this.#states(2) as Float64Array;
    both.set(now as Float64Array);
    both.set(last as Float64Array, STAT_FIELDS);
    callBack(this as any, 'onchange', result, both);
  }

  protected override release(): void {
    this.#cancel();
  }
}

export const makeFsEvents = () => ({ FSEvent });
