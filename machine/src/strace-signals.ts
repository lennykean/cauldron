// The Linux calls for signals and time, for strace.ts.

import {
  arg,
  call,
  callBy,
  explained,
  hex,
  indirect,
  int,
  late,
  one,
  pointer,
  readAnyway,
  some,
  struct,
  type Call,
  type Calls,
  type Show,
} from './strace-print.ts';
import * as names from './strace-names.ts';
import {
  describeSet,
  itimerspecAt,
  itimervalAt,
  signalEvent,
  signalInfoAt,
  signalName,
  signalNumber,
  signalSet,
  signalSetOf,
  timespec,
  timespecAt,
  timeval,
  timevalAt,
} from './strace-structures.ts';

const EINTR = 4;

// --- Signals ---------------------------------------------------------------------------

const SA_RESTORER = 0x0400_0000n;

/** The kernel's `struct sigaction`, with the mask at its end. */
const actionAt: Show = struct(32, (at) => {
  const handler = at.u64(0);
  const flags = at.u64(8);
  const fields = [
    `sa_handler=${names.signalHandlers.find(handler) ?? pointer(handler)}`,
    `sa_mask=${signalSet(at.u64(24))}`,
    `sa_flags=${names.actionFlags.show(flags)}`,
  ];
  if (flags & SA_RESTORER) fields.push(`sa_restorer=${pointer(at.u64(16))}`);
  return `{${fields.join(', ')}}`;
});

/** The call itself has no arguments. But the emulator reports where the old mask was. */
const restoredMask: Show = (address, call) => {
  const mask = readAnyway(call, address, 8);
  return mask && `{mask=${signalSet(mask.u64(0))}}`;
};

const stackAt: Show = struct(24, (at) => {
  const flags = names.stackFlags.show(at.u32(8));
  return `{ss_sp=${pointer(at.u64(0))}, ss_flags=${flags}, ss_size=${at.u64(16)}}`;
});

/** This one may be shorter than a whole set. */
const pendingSignals: Show = (address, call) => {
  const size = Number(call.args[1]);
  if (size < 1 || size > 8) return pointer(address);
  return struct(size, (at) => {
    const mask = at.all().reduceRight((sum, byte) => (sum << 8n) | BigInt(byte), 0n);
    return describeSet(mask, 32 * Math.ceil(size / 4));
  })(address, call);
};

// --- Clocks ----------------------------------------------------------------------------

const CLOCK_KINDS = ['CPUCLOCK_PROF', 'CPUCLOCK_VIRT', 'CPUCLOCK_SCHED'];

/** A negative number is the clock of a process, a thread, or a file such as /dev/ptp0. */
const clock: Show = (value) => {
  const number = int(value);
  if (number >= 0) return names.clocks.show(number);
  const kind = number & 7;
  const owner = ~(number >> 3);
  if (kind === 3) return `FD_TO_CLOCKID(${owner})`;
  const name = CLOCK_KINDS[kind & 3] ?? `${hex(kind & 3)} /* CPUCLOCK_??? */`;
  return `${number & 4 ? 'MAKE_THREAD_CPUCLOCK' : 'MAKE_PROCESS_CPUCLOCK'}(${owner}, ${name})`;
};

const timerFlags = some(names.timerFlags);

const zoneAt: Show = struct(8, (at) => `{tz_minuteswest=${at.i32(0)}, tz_dsttime=${at.i32(4)}}`);

/** What is left of the time is only written if a signal came. */
const remaining =
  (isRelative: (call: Call) => boolean): Show =>
  (address, call) => {
    const at = call.error === EINTR && isRelative(call) ? readAnyway(call, address, 16) : null;
    return at ? timespec(at) : pointer(address);
  };

const TIMEX = 208;

const timexAt: Show = struct(TIMEX, (at) => {
  const numbers = ['ppsfreq', 'jitter', 'shift', 'stabil', 'jitcnt', 'calcnt', 'errcnt', 'stbcnt'];
  const offsets = [96, 104, 112, 120, 128, 136, 144, 152];
  const fields = [
    `modes=${names.adjustModes.show(at.u32(0))}`,
    `offset=${at.i64(8)}`,
    `freq=${at.i64(16)}`,
    `maxerror=${at.i64(24)}`,
    `esterror=${at.i64(32)}`,
    `status=${names.adjustStatus.show(at.u32(40))}`,
    `constant=${at.i64(48)}`,
    `precision=${at.i64(56)}`,
    `tolerance=${at.i64(64)}`,
    `time=${timeval(at, 72)}`,
    `tick=${at.i64(88)}`,
    ...numbers.map((name, index) => `${name}=${name === 'shift' ? at.i32(offsets[index]) : at.i64(offsets[index])}`),
    `tai=${at.i32(160)}`,
  ];
  return `{${fields.join(', ')}}`;
});

/** The state of the clock, if there was a place to write it. */
const clockState =
  (timex: number) =>
  (call: Call): string =>
    explained(call, readAnyway(call, call.args[timex], TIMEX) && names.adjustStates.find(call.result));

// --- The table ---------------------------------------------------------------------------

export const signals: Calls = {
  74: call('signalfd4', arg.fd, signalSetOf(2), arg.size, some(names.signalfdFlags)),
  85: call('timerfd_create', clock, some(names.timerfdFlags)),
  86: call('timerfd_settime', arg.fd, some(names.timerfdFlags), itimerspecAt, late(itimerspecAt)),
  87: call('timerfd_gettime', arg.fd, late(itimerspecAt)),
  101: call('nanosleep', timespecAt, late(remaining(() => true))).waiting(),
  102: call('getitimer', one(names.intervalTimers), late(itimervalAt)),
  103: call('setitimer', one(names.intervalTimers), itimervalAt, late(itimervalAt)),
  107: call('timer_create', clock, signalEvent, late(indirect(4, (at) => String(at.i32(0))))),
  108: call('timer_gettime', arg.int, late(itimerspecAt)),
  109: call('timer_getoverrun', arg.int),
  110: call('timer_settime', arg.int, timerFlags, itimerspecAt, late(itimerspecAt)),
  111: call('timer_delete', arg.int),
  112: call('clock_settime', clock, timespecAt),
  113: call('clock_gettime', clock, late(timespecAt)),
  114: call('clock_getres', clock, late(timespecAt)),
  115: call(
    'clock_nanosleep',
    clock,
    timerFlags,
    timespecAt,
    late(remaining(({ args: [, flags] }) => flags === 0n)),
  ).waiting(),
  128: call('restart_syscall', () => '<... resuming interrupted system call ...>').waiting(),
  129: call('kill', arg.int, signalNumber),
  130: call('tkill', arg.int, signalNumber),
  131: call('tgkill', arg.int, arg.int, signalNumber),
  132: call('sigaltstack', stackAt, late(stackAt)),
  133: call('rt_sigsuspend', signalSetOf(1), arg.size).waiting(),
  134: call('rt_sigaction', signalNumber, actionAt, late(actionAt), arg.size),
  135: call('rt_sigprocmask', one(names.maskCommands), signalSetOf(3), late(signalSetOf(3)), arg.size),
  136: call('rt_sigpending', late(pendingSignals), arg.size),
  137: callBy('rt_sigtimedwait', ({ args: [, info], kept }) => [
    signalSetOf(3),
    info ? late(signalInfoAt) : pointer,
    // The kernel may have changed this memory since then.
    () => kept as string,
    arg.size,
  ])
    .keeping((call) => timespecAt(call.args[2], call))
    .returns((call) => explained(call, call.result ? signalName(Number(call.result)) : undefined))
    .waiting(),
  138: call('rt_sigqueueinfo', arg.int, signalNumber, signalInfoAt),
  139: call('rt_sigreturn', restoredMask),
  169: call('gettimeofday', late(timevalAt), zoneAt),
  170: call('settimeofday', timevalAt, zoneAt),
  171: call('adjtimex', late(timexAt)).returns(clockState(0)),
  240: call('rt_tgsigqueueinfo', arg.int, arg.int, signalNumber, signalInfoAt),
  266: call('clock_adjtime', clock, late(timexAt)).returns(clockState(1)),
  424: call('pidfd_send_signal', arg.fd, signalNumber, signalInfoAt, some(names.pidfdSignalFlags)),
};
