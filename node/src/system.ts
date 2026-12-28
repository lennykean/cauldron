// Linux's calls, with texts and numbers of JavaScript. The numbers of the calls are those of arm64, which the kernel
// uses for all programs.

import { bytes, call, fits, tell } from './door.ts';
import { runAtExit } from './ending.ts';
import { Decoder, Encoder, leave } from './natives.ts';

/** Fixed places in the memory of the process. Every call is over before the next one begins. */
export const STAT = 0x1_0000;
export const SMALL = 0x1_0200;
export const EVENTS = 0x1_0400;
export const VECTORS = 0x1_4400;
export const PATH = 0x1_8400;
export const OTHER_PATH = 0x1_9800;
/** For data on its way between a file and an `ArrayBuffer`, which the kernel cannot reach. */
export const BUFFER = 0x2_0000;
export const BUFFER_SIZE = 0x10_0000;
export const LAYOUT_SIZE = BUFFER + BUFFER_SIZE;

export const AT_FDCWD = -100;

const encoder = new Encoder();
const decoder = new Decoder('utf-8', { ignoreBOM: true });
/** Browsers read and write text only in memory that nobody shares. */
const staging = new Uint8Array(0x1_0000);

/** Room for texts of programs that are started, and for anything else that has no fixed place. */
export function reserve(size: number): number {
  if (!fits(BUFFER + size)) throw new RangeError('Too many arguments and variables for a program');
  return BUFFER;
}

/** Writes a text with a zero behind it, and returns how many bytes it has without that. */
export function putText(at: number, text: string): number {
  const { length } = text;
  let index = 0;
  for (; index < length; index++) {
    const code = text.charCodeAt(index);
    if (code > 127) break;
    bytes[at + index] = code;
  }
  if (index < length) return putBytes(at, encoder.encode(text));
  bytes[at + length] = 0;
  return length;
}

function putBytes(at: number, text: Uint8Array): number {
  bytes.set(text, at);
  bytes[at + text.length] = 0;
  return text.length;
}

/** The longest path, without the zero. */
const MOST_PATH = 4095;

/** Writes a path, which can be a text or bytes. Linux refuses longer ones, so this does it with the same number. */
export function putPath(at: number, path: string | Uint8Array): number {
  if (path.length > MOST_PATH) return -36; // ENAMETOOLONG
  if (typeof path !== 'string') return putBytes(at, path);
  if (path.length > MOST_PATH / 3) {
    const encoded = encoder.encode(path);
    return encoded.length > MOST_PATH ? -36 : putBytes(at, encoded);
  }
  return putText(at, path);
}

/** Reads text of a known length. */
export function getText(at: number, length: number): string {
  if (length < 32) {
    let text = '';
    for (let index = 0; index < length; index++) {
      const code = bytes[at + index]!;
      if (code > 127) return decode(at, length);
      text += String.fromCharCode(code);
    }
    return text;
  }
  return decode(at, length);
}

function decode(at: number, length: number): string {
  if (length > staging.length) return decoder.decode(bytes.slice(at, at + length));
  staging.set(bytes.subarray(at, at + length));
  return decoder.decode(staging.subarray(0, length));
}

/** Reads text up to a zero. */
export function getTextToZero(at: number): string {
  let end = at;
  while (bytes[end]) end++;
  return getText(at, end - at);
}

export const getBytes = (at: number, length: number): Uint8Array<ArrayBuffer> => bytes.slice(at, at + length) as Uint8Array<ArrayBuffer>;

/** The numbers of the calls that more than one part uses. */
export const SYS = {
  getcwd: 17, eventfd2: 19, epoll_create1: 20, epoll_ctl: 21, epoll_pwait: 22, dup: 23, dup3: 24, fcntl: 25,
  inotify_init1: 26, inotify_add_watch: 27, inotify_rm_watch: 28, ioctl: 29, mknodat: 33, mkdirat: 34, unlinkat: 35,
  symlinkat: 36, linkat: 37, renameat: 38, statfs: 43, ftruncate: 46, faccessat: 48, chdir: 49, fchdir: 50, fchmod: 52,
  fchmodat: 53, fchownat: 54, fchown: 55, openat: 56, close: 57, pipe2: 59, getdents64: 61, lseek: 62, read: 63,
  write: 64, readv: 65, writev: 66, pread64: 67, pwrite64: 68, preadv: 69, pwritev: 70, sendfile: 71, ppoll: 73,
  readlinkat: 78, newfstatat: 79, fstat: 80, fsync: 82, fdatasync: 83, utimensat: 88, exit: 93, exit_group: 94,
  waitid: 95, nanosleep: 101, sched_setaffinity: 122, sched_getaffinity: 123, kill: 129, tgkill: 131,
  rt_sigaction: 134, setpriority: 140, getpriority: 141, setregid: 143, setgid: 144,
  setreuid: 145, setuid: 146, setresuid: 147, setresgid: 149, times: 153, setpgid: 154, getpgid: 155, getsid: 156,
  setsid: 157, getgroups: 158, setgroups: 159, uname: 160, getrusage: 165, umask: 166, gettimeofday: 169,
  getpid: 172, getppid: 173, getuid: 174, geteuid: 175, getgid: 176, getegid: 177, gettid: 178, sysinfo: 179,
  rt_sigprocmask: 135, signalfd4: 74, clock_gettime: 113, socket: 198, socketpair: 199, bind: 200, listen: 201, accept: 202, connect: 203, getsockname: 204, getpeername: 205,
  sendto: 206, recvfrom: 207, setsockopt: 208, getsockopt: 209, shutdown: 210, sendmsg: 211, recvmsg: 212,
  execve: 221, accept4: 242, wait4: 260, prlimit64: 261, renameat2: 276, getrandom: 278, copy_file_range: 285,
  statx: 291,
} as const;

let lastWords: string | undefined;
/**
 * What the program says about the error that ends it. It also writes this to its standard error, but nobody can count on
 * that: the bytes come back from the container after this worker is gone.
 */
export function sayAtLast(text: string): void {
  lastWords = text;
  writeAll(2, text);
}

/** Ends the process. Does not return. */
export function exit(status: number): never {
  runAtExit();
  tell(SYS.exit_group, status);
  leave(status, lastWords);
}

const EINTR = -4;

/** Writes a text to an open file, whatever it takes. For messages at the end of the process. */
export function writeAll(fd: number, text: string): void {
  let rest = encoder.encode(text);
  while (rest.length) {
    const part = rest.subarray(0, BUFFER_SIZE);
    bytes.set(part, BUFFER);
    const written = call(SYS.write, fd, BUFFER, part.length);
    if (written === EINTR) continue;
    if (written === -11) call(SYS.nanosleep, zeroTime(), 0);
    else if (written <= 0) return;
    else rest = rest.subarray(written);
  }
}

function zeroTime(): number {
  bytes.fill(0, SMALL, SMALL + 16);
  bytes[SMALL + 10] = 15; // About a millisecond.
  return SMALL;
}
