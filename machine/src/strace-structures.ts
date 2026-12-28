// Structures and values that several groups of calls share, for strace.ts.

import {
  array,
  buffer,
  hex,
  id,
  ipv4,
  ipv6,
  late,
  low,
  octal,
  padded,
  pointer,
  quote,
  quoteHex,
  readAnyway,
  struct,
  type Call,
  type Late,
  type Show,
  type Struct,
} from './strace-print.ts';
import { ERRORS } from './strace-errors.ts';
import * as names from './strace-names.ts';

// --- Time ------------------------------------------------------------------------------

export const timespec = (at: Struct, offset = 0): string =>
  `{tv_sec=${at.i64(offset)}, tv_nsec=${at.u64(offset + 8)}}`;

export const timeval = (at: Struct, offset = 0): string =>
  `{tv_sec=${at.i64(offset)}, tv_usec=${at.u64(offset + 8)}}`;

/** Two times: the interval, then the value. */
const twoTimes = (show: typeof timespec) => (at: Struct) => `{it_interval=${show(at)}, it_value=${show(at, 16)}}`;

export const timespecAt: Show = struct(16, (at) => timespec(at));
/** For time limits, which the kernel only reads. So an error does not matter. */
export const timeLimit: Show = struct(16, (at) => timespec(at), readAnyway);
export const timevalAt: Show = struct(16, (at) => timeval(at));
export const itimerspecAt: Show = struct(32, twoTimes(timespec));
export const itimervalAt: Show = struct(32, twoTimes(timeval));

/** Adds the date of a time as a comment: `2026-12-23T13:21:07.250000000+0000`. */
export function dateComment(seconds: bigint, part = 0n, digits = 9): string {
  if ((seconds === 0n && part === 0n) || part >= 10n ** BigInt(digits)) return '';
  const date = new Date(Number(seconds) * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const fraction = part === 0n ? '' : `.${String(part).padStart(digits, '0')}`;
  // JavaScript gives late years six digits: +013548.
  const day = date.toISOString().replace(/\.\d+Z$/, '').replace(/^\+0/, '+');
  return ` /* ${day}${fraction}+0000 */`;
}

// --- Signals ---------------------------------------------------------------------------

const SIGNALS = [
  '0', 'SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGILL', 'SIGTRAP', 'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGKILL', 'SIGUSR1',
  'SIGSEGV', 'SIGUSR2', 'SIGPIPE', 'SIGALRM', 'SIGTERM', 'SIGSTKFLT', 'SIGCHLD', 'SIGCONT', 'SIGSTOP', 'SIGTSTP',
  'SIGTTIN', 'SIGTTOU', 'SIGURG', 'SIGXCPU', 'SIGXFSZ', 'SIGVTALRM', 'SIGPROF', 'SIGWINCH', 'SIGIO', 'SIGPWR',
  'SIGSYS', 'SIGRTMIN',
];

export const signalName = (signal: number): string | undefined =>
  signal <= 0 ? undefined : (SIGNALS[signal] ?? (signal <= 64 ? `SIGRT_${signal - 32}` : undefined));

export const signal = (number: number): string => signalName(number) ?? String(number);

/** An argument that is a signal. */
export const signalNumber: Show = (value) => signal(low(value) | 0);

/** Programs use the same few sets again and again, above all to block everything for a moment. */
const setTexts = new Map<bigint, string>();

export function signalSet(mask: bigint): string {
  let text = setTexts.get(mask);
  if (text === undefined) {
    if (setTexts.size >= 200) setTexts.clear();
    text = describeSet(mask, 64);
    setTexts.set(mask, text);
  }
  return text;
}

/** `[INT CHLD]`, or what is missing if that is less: `~[KILL STOP]`. */
export function describeSet(mask: bigint, bits: number): string {
  const all = (1n << BigInt(bits)) - 1n;
  const count = mask.toString(2).replaceAll('0', '').length;
  const isInverted = count >= Math.trunc((bits * 2) / 3);
  const shown = isInverted ? ~mask & all : mask;
  const found: string[] = [];
  for (let signal = 1; signal <= bits; signal++) {
    if (shown & (1n << BigInt(signal - 1))) found.push(signalName(signal)!.slice(3));
  }
  return `${isInverted ? '~' : ''}[${found.join(' ')}]`;
}

/** A set of signals whose size is another argument. The kernel only takes 8 bytes. */
export function signalSetAt(call: Call, address: bigint, size: bigint): string {
  if (size !== 8n) return pointer(address);
  return struct(8, (at) => signalSet(at.u64(0)))(address, call)!;
}

export const signalSetOf =
  (size: number): Show =>
  (value, call) =>
    signalSetAt(call, value, call.args[size]);

/** What `pselect6` and `io_pgetevents` have in place of a set: its address and size. */
export const packedSignalSet: Show = struct(16, (at, call) => {
  const size = at.u64(8);
  return `{sigmask=${signalSetAt(call, at.u64(0), size)}, sigsetsize=${size}}`;
}, readAnyway);

const SI_NOINFO = 32767;

/** The codes that mean something else for each signal. */
const codesOf: Record<number, { find(value: number): string | undefined }> = {
  4: names.illegalCodes,
  5: names.trapCodes,
  7: names.busCodes,
  8: names.floatCodes,
  11: names.segmentCodes,
  17: names.childCodes,
  29: names.pollCodes,
  31: names.seccompCodes,
};

export const signalCode = (signal: number, code: number): string =>
  names.signalCodes.find(code >>> 0) ?? codesOf[signal]?.find(code >>> 0) ?? hex(code >>> 0);

/** What is known about a signal. Not every signal has all of it. */
export interface SignalInfo {
  signal: number;
  code: number;
  error: number;
  pid: number;
  uid: number;
  /** For SIGCHLD. */
  status: number;
  userTime: bigint;
  systemTime: bigint;
  /** What `sigqueue` or a timer sends along. */
  value: bigint;
  /** For faults. */
  address: bigint;
  /** For SIGSYS. */
  call: number;
  architecture: number;
}

const readSignalInfo = (at: Struct): SignalInfo => ({
  signal: at.i32(0),
  error: at.i32(4),
  code: at.i32(8),
  pid: at.i32(16),
  uid: at.u32(20),
  status: at.i32(24),
  userTime: at.u64(32),
  systemTime: at.u64(40),
  value: at.u64(24),
  address: at.u64(16),
  call: at.i32(24),
  architecture: at.u32(28),
});

/** Times that count in hundredths of a second. */
export const ticks = (time: bigint): string =>
  time === 0n ? '0' : `${time} /* ${time / 100n}.${String(time % 100n).padStart(2, '0')} s */`;

export function signalInfo(info: SignalInfo, nameOfCall: (number: number) => string = String): string {
  const { signal: number, code, value } = info;
  if (!number) return '{}';
  const fields = [`si_signo=${signal(number)}`, `si_code=${signalCode(number, code)}`];
  const source = [`si_pid=${info.pid}`, `si_uid=${id(info.uid)}`];
  const payload = [`si_int=${low(value) | 0}`, `si_ptr=${pointer(value)}`];
  const address = `si_addr=${pointer(info.address)}`;
  if (info.error) fields.push(`si_errno=${ERRORS[info.error]?.[0] ?? info.error >>> 0}`);
  if (code === SI_NOINFO) return `{${fields.join(', ')}}`;
  if (code === -2) fields.push(`si_timerid=${hex(info.pid >>> 0)}`, `si_overrun=${info.uid | 0}`, ...payload);
  else if (code === -5) fields.push(`si_band=${info.address}`, `si_fd=${info.status}`);
  else if (code <= 0) fields.push(...source, ...(code !== 0 && code !== -6 && value ? payload : []));
  else if (number === 17) {
    fields.push(...source, `si_status=${code === 1 ? info.status : signal(info.status)}`);
    fields.push(`si_utime=${ticks(info.userTime)}`, `si_stime=${ticks(info.systemTime)}`);
  } else if (number === 4 || number === 8) fields.push(address, 'si_trapno=0');
  else if (number === 5 || number === 7 || number === 11) fields.push(address);
  else if (number === 29) fields.push(`si_band=${info.address}`, `si_fd=${info.status}`);
  else if (number === 31) {
    fields.push(`si_call_addr=${pointer(info.address)}`, `si_syscall=__NR_${nameOfCall(info.call)}`);
    fields.push(`si_arch=${names.architectures.show(info.architecture)}`);
  } else {
    if (info.pid || info.uid) fields.push(...source);
    if (value) fields.push(...payload);
  }
  return `{${fields.join(', ')}}`;
}

export const signalInfoAt: Show = struct(128, (at) => signalInfo(readSignalInfo(at)));

export const signalEvent: Show = struct(32, (at) => {
  const value = at.u64(0);
  const number = at.i32(8);
  const kind = at.i32(12);
  const fields = value ? [`sigev_value={sival_int=${low(value) | 0}, sival_ptr=${pointer(value)}}`] : [];
  fields.push(`sigev_signo=${kind === 0 || kind === 2 || kind === 4 ? signal(number) : number >>> 0}`);
  fields.push(`sigev_notify=${names.notifications.show(kind >>> 0)}`);
  if (kind === 4) fields.push(`sigev_notify_thread_id=${at.i32(16)}`);
  if (kind === 2) {
    fields.push(`sigev_notify_function=${pointer(at.u64(16))}`, `sigev_notify_attributes=${pointer(at.u64(24))}`);
  }
  return `{${fields.join(', ')}}`;
});

// --- Processes -------------------------------------------------------------------------

/** What `wait` says about a process. */
export function waitStatus(status: number): string {
  const low7 = status & 0x7f;
  const second = (status >> 8) & 0xff;
  let text: string;
  let rest: number;
  if ((status & 0xff) === 0x7f) {
    text = `{WIFSTOPPED(s) && WSTOPSIG(s) == ${signal(second & 0x7f)}${second & 0x80 ? ' | 0x80' : ''}}`;
    rest = status & ~0xffff;
  } else if ((status & 0xffff) === 0xffff) {
    text = '{WIFCONTINUED(s)}';
    rest = status & ~0xffff;
  } else if (low7 === 0) {
    text = `{WIFEXITED(s) && WEXITSTATUS(s) == ${second}}`;
    rest = status & ~0xff00;
  } else if (second === 0) {
    text = `{WIFSIGNALED(s) && WTERMSIG(s) == ${signal(low7)}${status & 0x80 ? ' && WCOREDUMP(s)' : ''}}`;
    rest = status & ~0xff;
  } else {
    return `[${hex(status >>> 0)}]`;
  }
  const parts = [text];
  if (rest >>> 16) parts.push(`${names.ptraceEvents.show(rest >>> 16)}<<16`);
  if (rest & 0xffff) parts.push(hex(rest & 0xffff));
  return `[${parts.join('|')}]`;
}

export function ioPriority(value: number): string {
  return `IOPRIO_PRIO_VALUE(${names.ioPriorityClasses.show(value >>> 13)}, ${value & 0x1fff})`;
}

const USAGE_FIELDS = [
  'maxrss', 'ixrss', 'idrss', 'isrss', 'minflt', 'majflt', 'nswap', 'inblock', 'oublock', 'msgsnd', 'msgrcv',
  'nsignals', 'nvcsw', 'nivcsw',
];

export const usageAt: Show = struct(144, (at, call) => {
  const times = `{ru_utime=${timeval(at)}, ru_stime=${timeval(at, 16)}`;
  if (!call.verbose) return `${times}, ...}`;
  return `${times}, ${USAGE_FIELDS.map((name, index) => `ru_${name}=${at.u64(32 + 8 * index)}`).join(', ')}}`;
});

/** How the kernel gets a filter, for calls or for packets. strace -v would show the instructions. */
export const filterProgram: Show = struct(16, (at) => `{len=${at.u16(0)}, filter=${pointer(at.u64(8))}}`);

// --- Network addresses -----------------------------------------------------------------

/** What a C program would write: `inet_addr("127.0.0.1")`, `inet_pton(AF_INET6, "::1")`. */
export const internetAddress = (bytes: Uint8Array): string =>
  bytes.length === 4 ? `inet_addr("${ipv4(bytes)}")` : `inet_pton(AF_INET6, "${ipv6(bytes)}")`;

/** The same for a field. */
export const internetField = (name: string, bytes: Uint8Array): string =>
  bytes.length === 4 ? `${name}=${internetAddress(bytes)}` : `inet_pton(AF_INET6, "${ipv6(bytes)}", &${name})`;

/** A file name, or anything at all after a zero. */
function unixAddress(at: Struct): string {
  const path = at.bytes(2, Math.min(at.size, 110) - 2);
  if (path[0] === 0) return `sun_path=@${quote(path.subarray(1))}`;
  const end = path.indexOf(0);
  return `sun_path=${quote(path, end < 0 ? path.length : end)}`;
}

function inetAddress(at: Struct): string {
  return `sin_port=htons(${at.net16(2)}), ${internetField('sin_addr', at.bytes(4, 4))}`;
}

function inet6Address(at: Struct): string {
  const place = `sin6_port=htons(${at.net16(2)}), sin6_flowinfo=htonl(${at.net32(4)})`;
  const scope = at.size >= 28 ? `, sin6_scope_id=${at.u32(24)}` : '';
  return `${place}, ${internetField('sin6_addr', at.bytes(8, 16))}${scope}`;
}

function netlinkAddress(at: Struct): string {
  const pad = at.u16(2) ? `nl_pad=${hex(at.u16(2))}, ` : '';
  return `${pad}nl_pid=${at.i32(4)}, nl_groups=${padded(at.u32(8), 8)}`;
}

function packetAddress(at: Struct): string {
  const length = at.u8(11);
  const bytes = Array.from(at.bytes(12, Math.min(length, at.size - 12)), (byte) => padded(byte, 2));
  if (bytes.length < length) bytes.push('...');
  const fields = [
    `sll_protocol=htons(${names.ethernetProtocols.show(at.net16(2))})`,
    `sll_ifindex=${at.u32(4)}`,
    `sll_hatype=${names.hardwareTypes.show(at.u16(8))}`,
    `sll_pkttype=${names.packetTypes.show(at.u8(10))}`,
    `sll_halen=${length}`,
  ];
  if (length) fields.push(`sll_addr=[${bytes.join(', ')}]`);
  return fields.join(', ');
}

/** For each family the smallest size of its addresses, and how they look. */
const addressesOf: Readonly<Record<number, { size: number; show: (at: Struct) => string }>> = {
  1: { size: 3, show: unixAddress },
  2: { size: 16, show: inetAddress },
  10: { size: 24, show: inet6Address },
  16: { size: 12, show: netlinkAddress },
  17: { size: 20, show: packetAddress },
};

/** `struct sockaddr`, which has another form for each family. */
export function socketAddress(at: Struct): string {
  const family = at.u16(0);
  const start = `{sa_family=${names.families.show(family)}`;
  if (at.size === 2) return `${start}}`;
  const known = addressesOf[family];
  const rest = known && at.size >= known.size ? known.show(at) : `sa_data=${quote(at.bytes(2, at.size - 2))}`;
  return `${start}, ${rest}}`;
}

/** The kernel knows no longer ones. */
const LONGEST_ADDRESS = 128;

export const readSocketAddress = (call: Call, address: bigint, length: number): Struct | null =>
  length < 2 ? null : readAnyway(call, address, Math.min(length, LONGEST_ADDRESS));

/** The same for an address that is an argument or part of a structure. */
export function socketAddressAt(call: Call, address: bigint, length: number): string {
  const at = readSocketAddress(call, address, length);
  return at ? socketAddress(at) : pointer(address);
}

// --- Files -----------------------------------------------------------------------------

/** `O_RDWR|O_CREAT`. The lowest two bits are a number, not flags. */
export function openFlags(value: number | bigint, call: Call): string {
  const flags = call.isArm ? names.openFlags : names.openFlagsX64;
  const rest = BigInt(value) & ~3n;
  const access = names.accessModes.show(Number(BigInt(value) & 3n));
  return rest ? `${access}|${flags.part.show(rest)}` : access;
}

/** Flags of `dup3` and `pipe2`. */
export const descriptorFlags: Show = (value, call) =>
  (call.isArm ? names.openFlags : names.openFlagsX64).show(low(value));

/** `S_IFREG|0644`. */
export function fileMode(mode: number): string {
  const type = mode & 0o170000;
  const name = type ? names.fileTypes.find(type) : undefined;
  if (type && !name) return octal(mode);
  const bits = [name, mode & 0o4000 && 'S_ISUID', mode & 0o2000 && 'S_ISGID', mode & 0o1000 && 'S_ISVTX'];
  return [...bits.filter(Boolean), octal((mode & ~0o177000) >>> 0)].join('|');
}

/** Device numbers are spread over 64 bits. */
export function device(value: bigint): string {
  const major = ((value >> 32n) & 0xffff_f000n) | ((value >> 8n) & 0xfffn);
  const minor = ((value >> 12n) & 0xffff_ff00n) | (value & 0xffn);
  return `makedev(${hex(major)}, ${hex(minor)})`;
}

export const ALL = 2n ** 64n - 1n;

/**
 * A list of buffers. `length` is how many bytes there are in all of them, if that
 * is less than their sizes.
 */
export function vector(
  call: Call,
  address: bigint,
  count: bigint | number,
  length: bigint,
  show: (address: bigint, length: bigint) => string,
): string {
  let left = length;
  const showItem = (item: Struct) => {
    const size = item.u64(8);
    const used = size > left ? left : size;
    if (length !== ALL) left -= used;
    return `{iov_base=${show(item.u64(0), used)}, iov_len=${size}}`;
  };
  // The list was there before the call, so an error does not matter.
  return array(call, address, Number(count), 16, showItem, readAnyway);
}

/** The buffers that a call reads from. The number of them is another argument. */
export const vectorToWrite =
  (count: number): Show =>
  (value, call) =>
    vector(call, value, call.args[count], ALL, (address, length) => buffer(call, address, length));

/** The buffers that a call has filled. */
export const vectorRead = (count: number): Late =>
  late((value, call) =>
    vector(call, value, call.args[count], call.error ? ALL : call.result, (address, length) =>
      call.error ? pointer(address) : buffer(call, address, length),
    ),
  );

/** What a newer kernel would know about: bytes behind the known part of a structure that are not zero. */
export function unknownRest(call: Call, address: bigint, known: number, size: bigint): string {
  const total = Number(size > 4096n ? 4096n : size);
  if (known >= total) return '';
  const rest = call.memory.read(address + BigInt(known), total - known)?.all();
  if (!rest) return ', ???';
  if (rest.every((byte) => byte === 0)) return '';
  const shown = quoteHex(rest.subarray(0, call.strings));
  return `, /* bytes ${known}..${total - 1} */ ${shown}${rest.length > call.strings ? '...' : ''}`;
}
