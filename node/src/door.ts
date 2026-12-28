// The way out of this worker: a program in the container that makes Linux's calls for it, cli/tools/programs/src/calls.rs.
//
// `bytes` is a copy of that program's memory. Each call takes along what it reads, and brings back what it has written.
// The thread sleeps until the answer is there: a second worker, porter.ts, writes everything that comes into memory that
// both share. For `later` it does not sleep, and other calls can be on their way at the same time. `calls` makes them one
// after the other, and answers in the order in which they were sent.
//
// Everything that comes back can be a lie, because other programs of the same user can take the place of ours. So
// nothing here believes a length without looking, and a door that closes ends every call with an error.

import { listenTo, wait, waitAsync } from './natives.ts';
import { decodeUtf8 } from './text.ts';
import { IS_CLOSED, READ, REASON, RING_HEADER, RING_SIZE, TEXT, WRITTEN } from './ring.ts';

/** What the worker needs to begin. */
export interface DoorEnds {
  /** Takes the bytes for the program, and says how many it has taken. There are never too many, see MOST_IN. */
  input: MessagePort;
  /** What comes from it. */
  ring: SharedArrayBuffer;
}

let ring: Int32Array;
let ringBytes: Uint8Array;
let input: MessagePort;

// --- The copy of the program's memory ----------------------------------------------------------

/** The same as in calls.rs. */
const MEMORY = 0x32_0000;
export const bytes: Uint8Array<ArrayBuffer> = new Uint8Array(MEMORY);
export const words = new Int32Array(bytes.buffer);
export const view = new DataView(bytes.buffer);
let base = 0;

/** What a structure has to say so that the program finds this place of the memory. */
export const address = (at: number): number => base + at;
/** Whether so many bytes fit into the memory. */
export const fits = (size: number): boolean => size <= MEMORY;

// --- What comes ----------------------------------------------------------------------------------

const HELLO = 1;
const ANSWER = 2;
const EVENTS = 3;
/** No frame is longer: the largest piece of a file, and a bit more. */
const MOST = MEMORY + 4096;

/** What has come and is not a whole frame yet. */
let incoming = new Uint8Array(1 << 16);
let incomingLength = 0;
const answers: Uint8Array[] = [];
let events: Uint8Array | undefined;
let isClosed = false;
/** Answers all calls if there is no container. */
let answerItself: ((number: number, values: readonly number[]) => number) | undefined;
let onEnd = () => {};

/** Takes everything out of the ring. Returns whether there was something. */
function fetchAll(): boolean {
  const [written, read] = [Atomics.load(ring, WRITTEN), Atomics.load(ring, READ)];
  const count = Math.min((written - read) >>> 0, RING_SIZE);
  if (!count) {
    // The last bytes come before this does.
    if (Atomics.load(ring, IS_CLOSED) && Atomics.load(ring, WRITTEN) === written) close();
    return false;
  }
  if (incomingLength + count > incoming.length) {
    const larger = new Uint8Array(2 * (incomingLength + count));
    larger.set(incoming.subarray(0, incomingLength));
    incoming = larger;
  }
  const at = (read >>> 0) % RING_SIZE;
  const first = Math.min(count, RING_SIZE - at);
  incoming.set(ringBytes.subarray(at, at + first), incomingLength);
  incoming.set(ringBytes.subarray(0, count - first), incomingLength + first);
  incomingLength += count;
  Atomics.store(ring, READ, written);
  Atomics.notify(ring, READ);
  sort();
  return true;
}

function sort(): void {
  const lengths = new DataView(incoming.buffer);
  let at = 0;
  while (incomingLength - at >= 8) {
    const length = lengths.getUint32(at, true);
    if (length < 4 || length > MOST) return close();
    if (incomingLength - at < 4 + length) break;
    const kind = lengths.getUint32(at + 4, true);
    const content = incoming.slice(at + 8, at + 4 + length);
    if (kind === ANSWER || kind === HELLO) answers.push(content);
    else if (kind === EVENTS) events = content;
    at += 4 + length;
  }
  incoming.copyWithin(0, at, incomingLength);
  incomingLength -= at;
}

function close(): void {
  if (isClosed) return;
  isClosed = true;
  // Chrome does not tell the other side that a port has been closed.
  input.postMessage(null);
  input.close();
  onEnd();
}

/** The next answer. The thread sleeps until it is there. Undefined if the door closes. */
function nextAnswer(): Uint8Array | undefined {
  for (;;) {
    const frame = answers.shift();
    if (frame) return frame;
    if (isClosed) return undefined;
    const written = Atomics.load(ring, WRITTEN);
    if (!fetchAll() && !isClosed) wait(ring, WRITTEN, written, 1000);
  }
}

/**
 * Waits for the program. `onClose` is called when the door closes: the program or its container have ended, or somebody
 * does not want this worker any more.
 */
export function open(ends: DoorEnds, onClose: () => void): void {
  // Otherwise the answers would pile up.
  listenTo(ends.input, 'message', () => {});
  ends.input.start();
  ring = new Int32Array(ends.ring, 0, RING_HEADER / 4);
  ringBytes = new Uint8Array(ends.ring, RING_HEADER, RING_SIZE);
  input = ends.input;
  const hello = nextAnswer();
  if (!hello || hello.length < 8) {
    const length = Atomics.load(ring, REASON);
    const reason = decodeUtf8(new Uint8Array(ring.buffer, TEXT, length).slice(), 0, length).trim();
    throw new Error(`The program that makes calls in the container does not start${reason && `: ${reason}`}`);
  }
  onEnd = onClose;
  base = new DataView(hello.buffer).getUint32(0, true);
}

/** Instead of `open`, where there is no container: see nowhere.ts. */
export function openNothing(answers: NonNullable<typeof answerItself>): void {
  ring = new Int32Array(new SharedArrayBuffer(RING_HEADER));
  answerItself = answers;
}

// --- What goes ------------------------------------------------------------------------------------

/**
 * How long a piece of memory is: a number, that of an argument, or so many bytes for each one of the result, which can
 * be as large as this argument at most.
 */
type Size = number | { argument: number } | { each: number; most: number };
interface Piece {
  /** Which argument has its address. */
  at: number;
  /** What the call reads. `text` ends with a zero. */
  in?: Size | 'text';
  /** What it writes. */
  out?: Size;
}

const path = (at: number): Piece => ({ at, in: 'text' });
const reads = (at: number, size: Size): Piece => ({ at, in: size });
const writes = (at: number, size: Size): Piece => ({ at, out: size });
const result = (most: number): Size => ({ each: 1, most });
const SPAWN = 0xffff_ffff;

/** The calls with addresses, by their numbers. All others only have numbers. */
const pieces: Record<number, Piece[]> = {
  17: [writes(0, result(1))], // getcwd
  21: [reads(3, 16)], // epoll_ctl
  27: [path(1)], // inotify_add_watch
  34: [path(1)], // mkdirat
  35: [path(1)], // unlinkat
  36: [path(0), path(2)], // symlinkat
  37: [path(1), path(3)], // linkat
  38: [path(1), path(3)], // renameat
  43: [path(0), writes(1, 120)], // statfs
  48: [path(1)], // faccessat
  49: [path(0)], // chdir
  53: [path(1)], // fchmodat
  54: [path(1)], // fchownat
  56: [path(1)], // openat
  61: [writes(1, result(2))], // getdents64
  63: [writes(1, result(2))], // read
  64: [reads(1, { argument: 2 })], // write
  67: [writes(1, result(2))], // pread64
  68: [reads(1, { argument: 2 })], // pwrite64
  73: [{ at: 0, in: { argument: 1 }, out: { argument: 1 } }, reads(2, 16)], // ppoll
  74: [reads(1, 8)], // signalfd4
  78: [path(1), writes(2, result(3))], // readlinkat
  79: [path(1), writes(2, 128)], // newfstatat
  88: [path(1), reads(2, 32)], // utimensat
  101: [reads(0, 16)], // nanosleep
  113: [writes(1, 16)], // clock_gettime
  134: [reads(1, 32)], // rt_sigaction
  135: [reads(1, 8)], // rt_sigprocmask
  158: [writes(1, { each: 4, most: 0 })], // getgroups
  159: [reads(1, { argument: 0 })], // setgroups
  160: [writes(0, 390)], // uname
  165: [writes(1, 144)], // getrusage
  167: [path(1)], // prctl, only for the name
  179: [writes(0, 112)], // sysinfo
  199: [writes(3, 8)], // socketpair
  200: [reads(1, { argument: 2 })], // bind
  203: [reads(1, { argument: 2 })], // connect
  204: [writes(1, 128), { at: 2, in: 4, out: 4 }], // getsockname
  205: [writes(1, 128), { at: 2, in: 4, out: 4 }], // getpeername
  208: [reads(3, { argument: 4 })], // setsockopt
  209: [writes(3, 16), { at: 4, in: 4, out: 4 }], // getsockopt
  260: [writes(1, 4)], // wait4
  291: [path(1), writes(4, 256)], // statx
  // Our own ones, see calls.rs.
  0xffff_fffd: [path(0), writes(1, result(2))], // LIST
  0xffff_fffc: [path(0), writes(1, result(2))], // RESOLVE
  0xffff_fffb: [writes(1, result(2))], // READ_NOW
};
/** Those that count something longer than bytes in an argument. */
const UNITS: Record<number, number> = { 73: 8, 159: 4 };

const IOCTL = 29;
const SIOCGIFCONF = 0x8912;
/** What the third argument of `ioctl` is depends on the second. */
function piecesOfIoctl(request: number): Piece[] {
  if (request === SIOCGIFCONF) return [{ at: 2, in: 16, out: 64 + 4096 }];
  if (request >> 8 === 0x89) return [{ at: 2, in: 40, out: 40 }];
  // TCGETS, TCSETS and so on: a terminal's settings, or its size.
  if (request === 0x5401) return [writes(2, 36)];
  if (request >= 0x5402 && request <= 0x5404) return [reads(2, 36)];
  if (request === 0x5413) return [writes(2, 8)];
  if (request === 0x5414) return [reads(2, 8)];
  return [writes(2, 4)];
}

/** Those whose result is a part of a number of bytes, which is this argument. */
const PARTS: Record<number, number> = { 64: 2, 68: 2 }; // write, pwrite64

const CALL = 1;
const WATCH = 2;
const HEADER = 24 + 48;
const EACH = 0x8000_0000;

const sizeOf = (size: Size, number: number, values: readonly number[]): number =>
  (typeof size === 'number' ? size : 'argument' in size ? Math.max(values[size.argument]!, 0) * (UNITS[number] ?? 1) : EACH + size.each);

function textLength(at: number): number {
  const end = bytes.indexOf(0, at);
  return (end < 0 ? MEMORY : end) - at + 1;
}

/** A piece of the memory that the answer brings back. */
interface Written {
  at: number;
  size: number;
}

/** Sends a call. `onAnswer` gets its result later, and nobody does if nobody wants to know how it has ended. */
function send(number: number, values: readonly number[], more: readonly Written[], onAnswer?: Sent['onAnswer']): void {
  const ins: Written[] = [...more];
  const outs: Written[] = [];
  let addresses = 0;
  for (const piece of number === IOCTL ? piecesOfIoctl(values[1]!) : pieces[number] ?? []) {
    const at = values[piece.at]!;
    // Linux takes 0 for no address.
    if (!at) continue;
    addresses |= 1 << piece.at;
    if (piece.in !== undefined) ins.push({ at, size: piece.in === 'text' ? textLength(at) : sizeOf(piece.in, number, values) });
    if (piece.out !== undefined) outs.push({ at, size: sizeOf(piece.out, number, values) });
  }
  if (number === SPAWN) addresses = 1;
  const length = ins.reduce((sum, { size }) => sum + 8 + size, HEADER + 8 * outs.length);
  const most = mostOf(number, values);
  if (sent.length >= MOST_SENT || sentIn + length > MOST_IN || sentOut + most > MOST_OUT) receiveAll();
  const frame = new Uint8Array(length);
  const to = new DataView(frame.buffer);
  [length - 4, CALL, number, addresses, ins.length, outs.length].forEach((value, index) => to.setUint32(4 * index, value, true));
  values.forEach((value, index) => {
    to.setInt32(24 + 8 * index, value, true);
    to.setInt32(28 + 8 * index, Math.floor(value / 0x1_0000_0000), true);
  });
  let at = HEADER;
  for (const piece of ins) {
    to.setUint32(at, piece.at, true);
    to.setUint32(at + 4, piece.size, true);
    frame.set(bytes.subarray(piece.at, piece.at + piece.size), at + 8);
    at += 8 + piece.size;
  }
  for (const piece of outs) {
    to.setUint32(at, piece.at, true);
    to.setUint32(at + 4, piece.size, true);
    at += 8;
  }
  outgoing.push(frame);
  sent.push({ number, values, outs, length, most, onAnswer });
  sentIn += length;
  sentOut += most;
}

/** How many bytes the answer to a call can have. */
const mostOf = (number: number, values: readonly number[]): number => (pieces[number] ?? []).reduce((sum, { out }) => {
  if (out === undefined) return sum;
  return sum + (typeof out === 'object' && 'each' in out ? out.each * values[out.most]! : sizeOf(out, number, values));
}, 0);

/** Frames that have not gone out yet. Many at once cost hardly more than one. */
let outgoing: Uint8Array<ArrayBuffer>[] = [];

function flush(): void {
  if (!outgoing.length) return;
  let all = outgoing[0]!;
  if (outgoing.length > 1) {
    all = new Uint8Array(outgoing.reduce((sum, { length }) => sum + length, 0));
    let at = 0;
    for (const frame of outgoing) {
      all.set(frame, at);
      at += frame.length;
    }
  }
  outgoing = [];
  input.postMessage(all, [all.buffer]);
}

const EIO = -5;
const EINTR = -4;
/** How often a call can be interrupted at once. Nobody sends so many signals. */
const MOST_INTERRUPTIONS = 1000;
let interruptions = 0;

/** Can a kernel have answered this? If not, somebody else is behind the door. */
function isPossible(number: number, values: readonly number[], result: number): boolean {
  interruptions = result === EINTR ? interruptions + 1 : 0;
  if (interruptions > MOST_INTERRUPTIONS) return false;
  if (result < -4096) return number === READ_NOW && result <= NOT_YET && result >= NOT_YET - 0x7fff_ffff;
  const part = PARTS[number];
  if (part !== undefined) return result <= values[part]! && (result !== 0 || !values[part]);
  return (pieces[number] ?? []).every(({ out }) => typeof out !== 'object' || !('most' in out) || result <= values[out.most]!);
}

/** A call on its way. */
interface Sent {
  number: number;
  values: readonly number[];
  outs: readonly Written[];
  /** How many bytes it has, and how many its answer can have. */
  length: number;
  most: number;
  onAnswer?: (result: number) => void;
}

/** The answers come in the same order. */
const sent: Sent[] = [];
let sentIn = 0;
let sentOut = 0;

/**
 * So many are on their way at most. For one more, the thread sleeps until all of them have an answer. The other side
 * of the door ends a program that sends 4 MB which nobody has taken yet, and one call alone can have MEMORY.
 */
const MOST_SENT = 128;
const MOST_IN = 1 << 19;
const MOST_OUT = 1 << 22;

/** Who can go on. */
const arrived: (() => void)[] = [];

/** This is the answer to the first one, or nothing if the door has closed. */
function receive(frame: Uint8Array | undefined): [Sent, Uint8Array | undefined] {
  const one = sent.shift()!;
  sentIn -= one.length;
  sentOut -= one.most;
  if (!frame || frame.length < 8) return [one, undefined];
  if (isPossible(one.number, one.values, resultIn(frame))) return [one, frame];
  close();
  return [one, undefined];
}

/** Nothing gets into the memory before `goOnWithAnswers`: all calls use the same places there. */
function keep([one, frame]: [Sent, Uint8Array | undefined]): void {
  if (one.onAnswer) arrived.push(() => one.onAnswer!(take(one, frame)));
}

function receiveAll(): void {
  flush();
  while (sent.length) keep(receive(nextAnswer()));
}

function resultIn(frame: Uint8Array): number {
  const numbers = new DataView(frame.buffer);
  return numbers.getUint32(0, true) + numbers.getInt32(4, true) * 0x1_0000_0000;
}

/** Puts what the call has written into the memory, and returns its result. */
function take({ outs }: Sent, frame: Uint8Array | undefined): number {
  if (!frame) return EIO;
  const result = resultIn(frame);
  let at = 8;
  if (result >= 0) {
    for (const { at: to, size } of outs) {
      // Lengths over EACH depend on the result.
      const length = size < EACH ? size : (size - EACH) * result;
      const part = frame.subarray(at, at + Math.min(length, MEMORY - to));
      bytes.set(part, to);
      at += part.length;
    }
  }
  return result;
}

/** Throws if the stack is nearly full. Otherwise that could happen in the middle of a call, and nobody would wait for the right answer any more. */
function needRoom(frames = 60): number {
  return frames ? needRoom(frames - 1) + 1 : 0;
}

function make(number: number, values: readonly number[], more: readonly Written[] = []): number {
  if (answerItself) return answerItself(number, values);
  needRoom();
  if (isClosed) return EIO;
  if (asking) {
    send(number, values, more, asking);
    asking = undefined;
    return 0;
  }
  send(number, values, more);
  flush();
  while (sent.length > 1) keep(receive(nextAnswer()));
  return take(...receive(nextAnswer()));
}

/** Who gets the result of the next call. */
let asking: Sent['onAnswer'];

/**
 * Does not wait for the call that `ask` makes, and there can only be one. `onAnswer` gets what `ask` would have returned,
 * in the next round of the loop at the earliest, and finds in the memory what the call has written.
 */
export function later(ask: () => number, onAnswer: (result: number) => void): void {
  asking = onAnswer;
  let result: number;
  let isAnswered: boolean;
  try {
    result = ask();
  } finally {
    isAnswered = asking !== undefined;
    asking = undefined;
  }
  // Without a container, or with a path that is too long, no call goes out.
  if (isAnswered) arrived.push(() => onAnswer(result));
  // The others can go together, at the end of this step.
  else if (sent.length === 1) flush();
}

/** Whoever has an answer now goes on. */
export function goOnWithAnswers(): void {
  flush();
  if (!answerItself) fetchAll();
  while (sent.length && answers.length) keep(receive(answers.shift()));
  if (isClosed) receiveAll();
  for (let goOn = arrived.shift(); goOn; goOn = arrived.shift()) goOn();
}

/** A Linux call, with the numbers of arm64. Returns minus an error if it fails. */
export const call = (number: number, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0): number => make(number, [a, b, c, d, e, f]);
/** The same. Here, all numbers may have more than 32 bits. */
export const callLong = call;

/** Makes a call without waiting for it, if nobody wants to know how it has ended. */
export function tell(number: number, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0): void {
  if (isClosed || answerItself) return;
  needRoom();
  send(number, [a, b, c, d, e, f], []);
  flush();
}

/** Starts a program, with structures between two places of the memory. Returns its number, or minus an error. */
export const spawn = (options: number, size: number, end: number): number => make(SPAWN, [options, size, 0, 0, 0, 0], [{ at: options, size: end - options }]);

/** Not a call of Linux: `calls` writes whole files, which are in this piece of the memory. See calls.rs. */
const STORE = 0xffff_fffe;
/** Nor these: see `pieces` and calls.rs. */
export const LIST = 0xffff_fffd;
export const RESOLVE = 0xffff_fffc;
export const READ_NOW = 0xffff_fffb;
/** What READ_NOW returns if there is nothing to read yet: this less another number of the same file. */
export const NOT_YET = -65_536;
export const store = (at: number, size: number): number => make(STORE, [at, size, 0, 0, 0, 0], [{ at, size }]);

// --- Events ------------------------------------------------------------------------------------------

let isWatching = false;

/** From now on, the program tells what happens to the files of this epoll. */
export function watchEvents(epoll: number): void {
  if (isWatching || isClosed || answerItself) return;
  isWatching = true;
  flush();
  const frame = new Uint32Array([8, WATCH, epoll]);
  input.postMessage(new Uint8Array(frame.buffer), [frame.buffer]);
}

/** What has happened since the last time, as `epoll_pwait` writes it. Does not wait. */
export function takeEvents(): Uint8Array | undefined {
  fetchAll();
  const found = events;
  if (!found) return undefined;
  events = undefined;
  isWatching = false;
  return found;
}

/**
 * Waits until something comes, somebody calls `wake`, or so many milliseconds are over. Meanwhile, the browser can do
 * other things in this thread.
 */
export async function sleep(milliseconds: number): Promise<void> {
  flush();
  const written = Atomics.load(ring, WRITTEN);
  // It may have come already. Whoever has fetched something may have looked for something else: nobody would wake this
  // thread for an answer that is not in the ring any more.
  if (written !== Atomics.load(ring, READ) || (sent.length && answers.length) || events || arrived.length || isClosed) return;
  const news = [waitAsync(ring, WRITTEN, written, milliseconds).value];
  if (mail) news.push(waitAsync(mail.words, mail.index, 0, milliseconds).value);
  await Promise.race(news);
  // Nobody waits for the other one any more.
  if (mail) for (const [words, index] of [[ring, WRITTEN], [mail.words, mail.index]] as const) Atomics.notify(words, index);
}

/** A number that is not 0 when another thread has something for this one. See threads.ts. */
let mail: { words: Int32Array; index: number } | undefined;
export const setMail = (place: typeof mail): void => void (mail = place);
export const doorHasMail = (): boolean => mail !== undefined && Atomics.load(mail.words, mail.index) !== 0;

export const wake = (): void => void Atomics.notify(ring, WRITTEN);
