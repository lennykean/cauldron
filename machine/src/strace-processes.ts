// The Linux calls for processes and threads, for strace.ts: how they start, end and
// wait for each other, who they are, and what they may do.

import {
  arg,
  array,
  buffer,
  call,
  callBy,
  explained,
  hex,
  hexBuffer,
  id,
  indirect,
  int,
  late,
  low,
  octal,
  one,
  pointer,
  quote,
  quoteField,
  readAnyway,
  readStruct,
  some,
  someLong,
  struct,
  text,
  unlessFailed,
  written,
  type Argument,
  type Call,
  type Calls,
  type Flags,
  type Names,
  type Show,
  type Struct,
} from './strace-print.ts';
import { ERRORS } from './strace-errors.ts';
import * as names from './strace-names.ts';
import {
  ALL,
  filterProgram,
  ioPriority,
  signal,
  signalNumber,
  signalSetAt,
  signalInfoAt,
  ticks,
  timespec,
  timespecAt,
  unknownRest,
  usageAt,
  vectorToWrite,
  waitStatus,
} from './strace-structures.ts';

const unsignedAt = indirect(4, (at) => String(at.u32(0)));

/** A process number that the call writes. After an error, it is only an address. */
const processAt = indirect(4, (at) => String(at.i32(0)));

const pointerAt = indirect(8, (at) => pointer(at.u64(0)));

// --- Start -----------------------------------------------------------------------------

const CLONE_PIDFD = 0x1000n;
const CLONE_PARENT_SETTID = 0x10_0000n;
const CLONE_SETTLS = 0x8_0000n;
const CLONE_CHILD_CLEARTID = 0x20_0000n;
const CLONE_CHILD_SETTID = 0x100_0000n;
const CLONE_INTO_CGROUP = 0x2_0000_0000n;

/** The lowest byte is the signal for the end of the child. */
function cloneFlags(value: bigint): string {
  const number = Number(value & 0xffn);
  const flags = value & ~0xffn;
  if (!flags) return signal(number);
  return names.cloneFlags.show(flags) + (number ? `|${signal(number)}` : '');
}

const clone = callBy('clone', ({ args: [flags, stack, parent, fourth, fifth], isArm }) => {
  const [local, child] = isArm ? [fourth, fifth] : [fifth, fourth];
  const args: Argument[] = [() => `child_stack=${pointer(stack)}`, () => `flags=${cloneFlags(flags)}`];
  if (flags & (CLONE_PARENT_SETTID | CLONE_PIDFD)) {
    args.push(late((_, call) => `parent_tid=${processAt(parent, call)}`));
  }
  if (flags & CLONE_SETTLS) args.push(late(() => `tls=${pointer(local)}`));
  if (flags & (CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID)) args.push(late(() => `child_tidptr=${pointer(child)}`));
  return args;
}).waiting();

/** Older programs pass a structure that ends before `cgroup`, or even before `set_tid`. */
const CLONE3_SIZE = 88;
const CLONE3_FIRST_SIZE = 64;

function readCloneRequest(call: Call): Struct | null {
  const [address, size] = call.args;
  if (size < CLONE3_FIRST_SIZE) return null;
  return readAnyway(call, address, size < CLONE3_SIZE ? Number(size) : CLONE3_SIZE);
}

function cloneRequest(address: bigint, call: Call): string {
  const at = readCloneRequest(call);
  if (!at) return pointer(address);
  const flags = at.u64(0);
  const end = at.u64(32);
  const fields = [`flags=${names.clone3Flags.show(flags)}`];
  if (flags & CLONE_PIDFD) fields.push(`pidfd=${pointer(at.u64(8))}`);
  if (flags & (CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID)) fields.push(`child_tid=${pointer(at.u64(16))}`);
  if (flags & CLONE_PARENT_SETTID) fields.push(`parent_tid=${pointer(at.u64(24))}`);
  fields.push(`exit_signal=${end < 0x7fff_ffffn ? signal(Number(end)) : end}`);
  fields.push(`stack=${pointer(at.u64(40))}`, `stack_size=${hex(at.u64(48))}`);
  if (flags & CLONE_SETTLS) fields.push(`tls=${pointer(at.u64(56))}`);
  if (at.size >= 80) fields.push(...chosenNumbers(at.u64(64), at.u64(72), call));
  if (at.size >= CLONE3_SIZE && (at.u64(80) || flags & CLONE_INTO_CGROUP)) fields.push(`cgroup=${at.u64(80)}`);
  return `{${fields.join(', ')}${unknownRest(call, address, CLONE3_SIZE, call.args[1])}}`;
}

/** The process numbers that the child wants to have, one for each namespace. */
function chosenNumbers(start: bigint, count: bigint, call: Call): string[] {
  if (!start && !count) return [];
  const canShow = start && count && count <= 32n;
  const numbers = canShow ? array(call, start, Number(count), 4, (item) => String(item.i32(0))) : pointer(start);
  return [`set_tid=${numbers}`, `set_tid_size=${count}`];
}

/** Whether the kernel writes something that the request asks for. */
const hasCloneAnswer = (call: Call): boolean => {
  const flags = readCloneRequest(call)?.u64(0) ?? 0n;
  return (flags & (CLONE_PIDFD | CLONE_PARENT_SETTID)) !== 0n;
};

/** What `clone3` has written, as an addition to the request. */
const cloneAnswer: Show = (address, call) => {
  const at = call.error ? null : readCloneRequest(call);
  if (!at) return '';
  const flags = at.u64(0);
  const fields: string[] = [];
  if (flags & CLONE_PIDFD) fields.push(`pidfd=${processAt(at.u64(8), call)}`);
  if (flags & CLONE_PARENT_SETTID) fields.push(`parent_tid=${processAt(at.u64(24), call)}`);
  return fields.length ? ` => {${fields.join(', ')}}` : '';
};

/** The arguments of a program. */
const programArguments: Show = (start, call) => {
  if (start === 0n) return 'NULL';
  const items: string[] = [];
  for (let index = 0; ; index++) {
    const address = start + BigInt(8 * index);
    const word = call.memory.read(address, 8)?.u64(0);
    if (word === undefined) {
      if (index === 0) return pointer(start);
      items.push(`... /* ${pointer(address)} */`);
      break;
    }
    if (word === 0n) break;
    if (index >= call.strings && !call.verbose) {
      items.push('...');
      break;
    }
    items.push(text(call, word));
  }
  return `[${items.join(', ')}]`;
};

/** Nobody wants to see all variables, so this only counts them. */
const environment: Show = (start, call) => {
  if (start === 0n) return 'NULL';
  if (call.verbose) return programArguments(start, call);
  let count = 0;
  let isEnded = true;
  for (; ; count++) {
    const word = call.memory.read(start + BigInt(8 * count), 8)?.u64(0);
    if (word === undefined) {
      if (count === 0) return pointer(start);
      isEnded = false;
    }
    if (!word) break;
  }
  return `${pointer(start)} /* ${count} var${count === 1 ? '' : 's'}${isEnded ? '' : ', unterminated'} */`;
};

// --- End -------------------------------------------------------------------------------

const status: Show = (address, call) => {
  const at = call.result === 0n ? null : readStruct(call, address, 4);
  return at ? waitStatus(at.i32(0)) : pointer(address);
};

const usageOfChild: Show = (address, call) => (call.result > 0n ? usageAt(address, call) : pointer(address));

// --- Waiting for memory: futex -----------------------------------------------------------

const FUTEX_COMMAND = 127n;
const FUTEX_WAIT = 0;
const FUTEX_WAKE = 1;
const FUTEX_FD = 2;
const FUTEX_REQUEUE = 3;
const FUTEX_CMP_REQUEUE = 4;
const FUTEX_WAKE_OP = 5;
const FUTEX_LOCK_PI = 6;
const FUTEX_UNLOCK_PI = 7;
const FUTEX_TRYLOCK_PI = 8;
const FUTEX_WAIT_BITSET = 9;
const FUTEX_WAKE_BITSET = 10;
const FUTEX_WAIT_REQUEUE_PI = 11;
const FUTEX_CMP_REQUEUE_PI = 12;
const FUTEX_LOCK_PI2 = 13;

/** The change to the second address, and the comparison with what was there. */
const wakeOperation: Show = (value) => {
  const code = low(value);
  const operation = (code >>> 28) & 7;
  const comparison = (code >>> 24) & 15;
  const known = names.futexWakeOperations.find(operation);
  const knownComparison = names.futexWakeComparisons.find(comparison);
  const parts = [
    known ? `${known}<<28` : `${hex(operation)}<<28 /* FUTEX_OP_??? */`,
    `${hex((code >>> 12) & 0xfff)}<<12`,
    knownComparison ? `${knownComparison}<<24` : `${hex(comparison)}<<24 /* FUTEX_OP_CMP_??? */`,
    hex(code & 0xfff),
  ];
  if ((code >>> 28) & 8) parts.unshift('FUTEX_OP_OPARG_SHIFT<<28');
  return parts.join('|');
};

const futexBits = one(names.futexBits);
const NOTHING: Show = () => null;

/** What the arguments from the third on mean, for each command. */
const futexArguments: Record<number, readonly Argument[]> = {
  [FUTEX_WAIT]: [arg.unsigned, timespecAt],
  [FUTEX_WAKE]: [arg.unsigned],
  [FUTEX_FD]: [arg.unsigned],
  [FUTEX_REQUEUE]: [arg.unsigned, arg.unsigned, arg.pointer],
  [FUTEX_CMP_REQUEUE]: [arg.unsigned, arg.unsigned, arg.pointer, arg.unsigned],
  [FUTEX_WAKE_OP]: [arg.unsigned, arg.unsigned, arg.pointer, wakeOperation],
  [FUTEX_LOCK_PI]: [NOTHING, timespecAt],
  [FUTEX_UNLOCK_PI]: [],
  [FUTEX_TRYLOCK_PI]: [],
  [FUTEX_WAIT_BITSET]: [arg.unsigned, timespecAt, NOTHING, futexBits],
  [FUTEX_WAKE_BITSET]: [arg.unsigned, NOTHING, NOTHING, futexBits],
  [FUTEX_WAIT_REQUEUE_PI]: [arg.unsigned, timespecAt, arg.pointer],
  [FUTEX_CMP_REQUEUE_PI]: [arg.unsigned, arg.unsigned, arg.pointer, arg.unsigned],
  [FUTEX_LOCK_PI2]: [NOTHING, timespecAt],
};
const unknownFutex: readonly Argument[] = [arg.unsigned, arg.pointer, arg.pointer, arg.hex32];
const WAITING_FUTEXES = [FUTEX_WAIT, FUTEX_LOCK_PI, FUTEX_WAIT_BITSET, FUTEX_WAIT_REQUEUE_PI, FUTEX_LOCK_PI2];

const futexCommand = ({ args }: Call): number => Number(args[1] & FUTEX_COMMAND);

const futex = callBy('futex', (call) => [
  arg.pointer,
  one(names.futexCommands),
  ...(futexArguments[futexCommand(call)] ?? unknownFutex),
]).waiting((call) => WAITING_FUTEXES.includes(futexCommand(call)));

function futex2Flags(value: number): string {
  const rest = value & ~3;
  return names.futex2Sizes.show(value & 3) + (rest ? `|${names.futex2Flags.show(rest >>> 0)}` : '');
}

/** The most that `futex_waitv` takes. */
const FUTEX_WAITERS = 128;

function futexWaiters(address: bigint, count: number, call: Call): string {
  const show = (at: Struct, index: number) => {
    if (index >= FUTEX_WAITERS) return '...';
    const fields = [`val=${hex(at.u64(0))}`, `uaddr=${pointer(at.u64(8))}`, `flags=${futex2Flags(at.u32(16))}`];
    if (at.u32(20)) fields.push(`__reserved=${hex(at.u32(20))}`);
    return `{${fields.join(', ')}}`;
  };
  return array(call, address, Math.min(count, FUTEX_WAITERS + 1), 24, show);
}

const futex2FlagsArgument: Show = (value) => futex2Flags(low(value));
const futexMask: Show = (value) => names.futexBits.show(value);

// --- Who a process is ------------------------------------------------------------------

const groups = (call: Call, address: bigint, count: number): string =>
  count > 65536 ? pointer(address) : array(call, address, count, 4, (item) => id(item.u32(0)));

const idAt = late(indirect(4, (at) => id(at.u32(0))));

// --- Capabilities ----------------------------------------------------------------------

interface CapabilityHeader {
  version: number;
  pid: number;
}

const readCapabilityHeader = (call: Call): CapabilityHeader | null => {
  const at = readAnyway(call, call.args[0], 8);
  return at && { version: at.u32(0), pid: at.i32(4) };
};

const capabilityHeader: Show = (address, call) => {
  const header = readCapabilityHeader(call);
  if (!header) return pointer(address);
  return `{version=${names.capabilityVersions.show(header.version)}, pid=${header.pid}}`;
};

function capabilities(lower: number, upper: number): string {
  const [first, second] = names.capabilitySet;
  if (!upper) return first.show(lower);
  return (lower ? `${first.show(lower)}|` : '') + second.show(upper);
}

const FIRST_VERSION = 0x1998_0330;

const capabilityData: Show = (address, call) => {
  const header = call.error ? null : readCapabilityHeader(call);
  const isShort = header?.version === FIRST_VERSION || !names.capabilityVersions.find(header?.version ?? 0);
  const at = header && readStruct(call, address, isShort ? 12 : 24);
  if (!at) return pointer(address);
  const sets = ['effective', 'permitted', 'inheritable'].map(
    (name, index) => `${name}=${capabilities(at.u32(4 * index), isShort ? 0 : at.u32(12 + 4 * index))}`,
  );
  return `{${sets.join(', ')}}`;
};

// --- Scheduling ------------------------------------------------------------------------

const SCHED_RESET_ON_FORK = 0x4000_0000;

function policy(value: number): string | undefined {
  if (value < 0) return undefined;
  const rest = value & ~SCHED_RESET_ON_FORK;
  const name = names.schedulers.find(rest);
  return value & SCHED_RESET_ON_FORK ? `SCHED_RESET_ON_FORK|${name ?? hex(rest)}` : name;
}

const policyArgument: Show = (value) => policy(int(value)) ?? names.schedulers.comment(hex(low(value)));

const priorityAt: Show = struct(4, (at) => `{sched_priority=${at.i32(0)}}`);

const SCHED_FLAG_KEEP_POLICY = 8n;
const SCHED_FLAG_KEEP_PARAMS = 16n;

/** `isSet` leaves out what the kernel does not look at. */
function schedulerAttributes(at: Struct, isSet: boolean, hasMore: boolean): string {
  const fields = [`size=${at.u32(0)}`];
  if (at.size >= 48) {
    const flags = at.u64(8);
    const keepsPolicy = flags & (SCHED_FLAG_KEEP_POLICY | SCHED_FLAG_KEEP_PARAMS);
    if (!isSet || at.i32(4) < 0 || !keepsPolicy) fields.push(`sched_policy=${names.schedulers.show(at.u32(4))}`);
    fields.push(`sched_flags=${names.schedulerFlags.show(flags)}`);
    if (!isSet || !(flags & SCHED_FLAG_KEEP_PARAMS)) {
      fields.push(`sched_nice=${at.i32(16)}`, `sched_priority=${at.u32(20)}`, `sched_runtime=${at.u64(24)}`);
      fields.push(`sched_deadline=${at.u64(32)}`, `sched_period=${at.u64(40)}`);
    }
  }
  if (at.size >= 56) fields.push(`sched_util_min=${at.u32(48)}`, `sched_util_max=${at.u32(52)}`);
  if (hasMore) fields.push('...');
  return `{${fields.join(', ')}}`;
}

const attributesToSet: Show = (address, call) => {
  const size = readAnyway(call, address, 4)?.u32(0);
  if (size === undefined) return pointer(address);
  const at = readAnyway(call, address, size === 0 ? 48 : Math.min(Math.max(size, 4), 56));
  return at ? schedulerAttributes(at, true, size > 56) : pointer(address);
};

const attributesRead: Show = (address, call) => {
  const space = Math.min(low(call.args[2]), 56);
  const at = space ? readStruct(call, address, space)?.padded(56) : null;
  // The kernel has written how much of it is there.
  return at ? schedulerAttributes(at.part(0, Math.min(Math.max(at.u32(0), 4), 56)), false, false) : pointer(address);
};

/** The largest set of processors that is common. */
const PROCESSOR_BYTES = 128;

function processors(call: Call, address: bigint, length: number): string {
  if (call.error || address === 0n) return pointer(address);
  if (length === 0) return '[]';
  const at = call.memory.read(address, Math.min(length, PROCESSOR_BYTES));
  if (!at) return pointer(address);
  const found: (number | string)[] = [];
  at.all().forEach((byte, index) => {
    for (let bit = 0; bit < 8; bit++) if (byte & (1 << bit)) found.push(8 * index + bit);
  });
  if (length > PROCESSOR_BYTES) found.push('...');
  return `[${found.join(' ')}]`;
}

// --- Limits ----------------------------------------------------------------------------

function limit(value: bigint): string {
  if (value === ALL) return 'RLIM64_INFINITY';
  return value > 1024n && value % 1024n === 0n ? `${value / 1024n}*1024` : String(value);
}

const limitsAt: Show = struct(16, (at) => `{rlim_cur=${limit(at.u64(0))}, rlim_max=${limit(at.u64(8))}}`);

// --- prctl -----------------------------------------------------------------------------

/** Arguments without a meaning, up to the last one. */
const rest = (count: number): Argument[] => Array.from({ length: count }, () => arg.hex);

/** The length of a vector has flags in its upper half. */
const vectorLength = (value: bigint, constants: Flags): string => {
  const flags = value & ~0xffffn;
  return `${flags ? `${constants.part.show(flags)}|` : ''}${hex(value & 0xffffn)}`;
};

/** Pointers with a tag in their upper byte. */
function taggedAddresses(value: bigint): string {
  const tags = (value >> 3n) & 0xffffn;
  const unknown = value & ~0x7_ffffn;
  const parts = [names.taggedAddressFlags.show(value & 1n), names.taggedAddressChecks.show(value & 6n)];
  if (tags) parts.push(`${hex(tags)}<<PR_MTE_TAG_SHIFT`);
  if (unknown) parts.push(hex(unknown));
  return parts.join('|');
}

const named = (constants: Names): Show => (value) => constants.show(value);
const namedAt = (constants: Names) => late(indirect(4, (at) => constants.show(at.u32(0))));
const flagsAt = (constants: Flags) => late(indirect(4, (at) => constants.show(at.u32(0))));

const PR_SPEC_L1D_FLUSH = 2n;

const seccompMode = ({ args: [, mode] }: Call): Argument[] => {
  if (mode === 1n) return [named(names.seccompModes)];
  return [named(names.seccompModes), ...(mode === 2n ? [filterProgram] : rest(3))];
};

const ambient = ({ args: [, command] }: Call): Argument[] => {
  const hasCapability = command === 1n || command === 2n || command === 3n;
  return [named(names.ambientCommands), ...(hasCapability ? [named(names.capabilities), ...rest(2)] : rest(3))];
};

const schedulerCore = ({ args: [, command] }: Call): Argument[] => {
  const type: Show = (value) => {
    const known = names.schedulerCoreTypes.find(low(value));
    return known ? names.schedulerCoreTypes.explain(low(value)) : names.schedulerCoreTypes.show(low(value));
  };
  const cookie = late(unlessFailed(indirect(8, (at) => hex(at.u64(0)))));
  return [one(names.schedulerCoreCommands), arg.int, type, command === 0n ? cookie : arg.hex];
};

const memoryName = ({ args: [, what] }: Call): Argument[] => [
  named(names.setVmaFields),
  ...(what === 0n ? [arg.pointer, arg.size, arg.text] : rest(3)),
];

/** The kernel takes 15 characters. Of a name with that many, strace does not say if it was longer. */
const newThreadName: Show = (value, call) => {
  const found = call.memory.readText(value, 15);
  if (!found) return pointer(value);
  return found.ended ? quote(found.bytes) : `${quote(found.bytes)}...`;
};

/** What follows the option. Options that are missing here get all arguments as numbers. */
const prctlArguments: Record<string, readonly Argument[] | ((call: Call) => Argument[])> = {
  PR_GET_KEEPCAPS: [],
  PR_GET_TIMING: [],
  PR_GET_SECCOMP: [],
  PR_GET_TIMERSLACK: [],
  PR_TASK_PERF_EVENTS_DISABLE: [],
  PR_TASK_PERF_EVENTS_ENABLE: [],
  PR_GET_DUMPABLE: [],
  PR_GET_SECUREBITS: [],
  PR_GET_FP_MODE: [],
  PR_SVE_GET_VL: [],
  PR_SME_GET_VL: [],
  PR_GET_FPEMU: [late(unsignedAt)],
  PR_GET_FPEXC: [late(unsignedAt)],
  PR_GET_ENDIAN: [late(unsignedAt)],
  PR_GET_CHILD_SUBREAPER: [late(unsignedAt)],
  PR_SET_KEEPCAPS: [arg.size],
  PR_SET_FPEMU: [arg.size],
  PR_SET_FPEXC: [arg.size],
  PR_SET_TIMING: [arg.size],
  PR_SET_ENDIAN: [arg.size],
  PR_SET_CHILD_SUBREAPER: [arg.size],
  PR_SET_NO_NEW_PRIVS: [arg.size, ...rest(3)],
  PR_SET_THP_DISABLE: [arg.size, ...rest(3)],
  PR_SET_IO_FLUSHER: [arg.size, ...rest(3)],
  PR_GET_PDEATHSIG: [late(indirect(4, (at) => signal(at.i32(0))))],
  PR_SET_PDEATHSIG: [(value) => (value > 128n ? String(value) : signal(Number(value)))],
  PR_SET_DUMPABLE: [named(names.dumpable)],
  PR_GET_UNALIGN: [flagsAt(names.unalignedFlags)],
  PR_SET_UNALIGN: [some(names.unalignedFlags)],
  PR_SET_NAME: [newThreadName],
  PR_GET_NAME: [late(unlessFailed((value, call) => text(call, value, 16)))],
  PR_SET_SECCOMP: seccompMode,
  PR_CAPBSET_READ: [named(names.capabilities)],
  PR_CAPBSET_DROP: [named(names.capabilities)],
  PR_GET_TSC: [namedAt(names.timestampModes)],
  PR_SET_TSC: [one(names.timestampModes)],
  PR_SET_SECUREBITS: [someLong(names.secureBits)],
  PR_SET_TIMERSLACK: [arg.long],
  PR_MCE_KILL: ({ args: [, command] }) =>
    command === 1n
      ? [named(names.machineCheckCommands), named(names.machineCheckPolicies), ...rest(2)]
      : [named(names.machineCheckCommands), ...rest(3)],
  PR_SET_MM: [one(names.setMmFields), ...rest(3)],
  PR_GET_TID_ADDRESS: [late(pointerAt)],
  PR_SET_FP_MODE: [some(names.floatModes)],
  PR_CAP_AMBIENT: ambient,
  PR_SVE_SET_VL: [(value) => vectorLength(value, names.sveFlags)],
  PR_SME_SET_VL: [(value) => vectorLength(value, names.smeFlags)],
  PR_GET_SPECULATION_CTRL: [named(names.speculationFeatures)],
  PR_SET_SPECULATION_CTRL: [
    named(names.speculationFeatures),
    (value, call) => (call.args[1] <= PR_SPEC_L1D_FLUSH ? names.speculationSettings.show(value) : hex(value)),
  ],
  PR_SET_TAGGED_ADDR_CTRL: [taggedAddresses, ...rest(3)],
  PR_SET_SYSCALL_USER_DISPATCH: [named(names.dispatchCommands), arg.hex, arg.hex, arg.pointer],
  PR_PAC_RESET_KEYS: [some(names.pointerKeys), ...rest(3)],
  PR_PAC_SET_ENABLED_KEYS: [someLong(names.pointerKeys), someLong(names.pointerKeys), ...rest(2)],
  PR_SCHED_CORE: schedulerCore,
  PR_SET_MDWE: [some(names.mdweFlags), ...rest(3)],
  PR_SET_VMA: memoryName,
  PR_SET_PTRACER: [(value) => (int(value) === -1 ? 'PR_SET_PTRACER_ANY' : String(int(value)))],
};

const asFlags = (constants: Flags) => (result: bigint) => constants.show(result);

/** What a result means, for the options where it is not just a number. */
const prctlResults: Record<string, (result: bigint) => string | undefined> = {
  PR_GET_DUMPABLE: (result) => names.dumpable.find(result),
  PR_MCE_KILL_GET: (result) => names.machineCheckPolicies.find(result),
  PR_GET_SECUREBITS: asFlags(names.secureBits),
  PR_GET_FP_MODE: asFlags(names.floatModes),
  PR_PAC_GET_ENABLED_KEYS: asFlags(names.pointerKeys),
  PR_GET_MDWE: asFlags(names.mdweFlags),
  PR_SVE_SET_VL: (result) => (result & ~0xffffn ? vectorLength(result, names.sveFlags) : undefined),
  PR_SVE_GET_VL: (result) => (result & ~0xffffn ? vectorLength(result, names.sveFlags) : undefined),
  PR_SME_SET_VL: (result) => (result & ~0xffffn ? vectorLength(result, names.smeFlags) : undefined),
  PR_SME_GET_VL: (result) => (result & ~0xffffn ? vectorLength(result, names.smeFlags) : undefined),
  PR_GET_TAGGED_ADDR_CTRL: taggedAddresses,
};
const DECIMAL_RESULTS = ['PR_GET_DUMPABLE', 'PR_MCE_KILL_GET'];

const prctlOption = ({ args }: Call): string => names.prctlOptions.find(low(args[0])) ?? '';

function prctlResult(call: Call): string {
  const { result } = call;
  const option = prctlOption(call);
  if (option === 'PR_GET_SPECULATION_CTRL' && call.args[1] <= PR_SPEC_L1D_FLUSH) {
    return `${hex(result)} (${names.speculationState.show(result)})`;
  }
  const show = prctlResults[option];
  if (!show) return String(result);
  if (DECIMAL_RESULTS.includes(option)) return explained(call, show(result));
  const meaning = result || option === 'PR_GET_TAGGED_ADDR_CTRL' ? show(result) : undefined;
  return meaning ? `${hex(result)} (${meaning})` : hex(result);
}

const prctl = callBy('prctl', (call) => {
  const args = prctlArguments[prctlOption(call)] ?? rest(4);
  return [one(names.prctlOptions), ...(typeof args === 'function' ? args(call) : args)];
}).returns(prctlResult);

// --- Debugging -------------------------------------------------------------------------

const PTRACE_WITH_SIGNAL = [7n, 9n, 17n, 24n, 31n, 32n];
const PTRACE_WITH_OPTIONS = [0x4200n, 0x4206n];
const PTRACE_ALONE = [8n, 16n, 0x4207n, 0x4208n];
const PTRACE_PEEK = [1n, 2n, 3n];

/** Only what most programs use. The rest is shown as addresses. */
const ptrace = callBy('ptrace', ({ args: [request] }) => {
  const command = named(names.ptraceCommands);
  if (request === 0n) return [command];
  if (PTRACE_ALONE.includes(request)) return [command, arg.int];
  if (PTRACE_PEEK.includes(request)) return [command, arg.int, arg.pointer, late(pointerAt)];
  if (request === 0x4201n) return [command, arg.int, arg.pointer, late(indirect(8, (at) => String(at.u64(0))))];
  if (request === 0x4202n) return [command, arg.int, arg.pointer, late(signalInfoAt)];
  if (PTRACE_WITH_SIGNAL.includes(request)) return [command, arg.int, arg.pointer, signalNumber];
  if (PTRACE_WITH_OPTIONS.includes(request)) return [command, arg.int, arg.pointer, someLong(names.ptraceOptions)];
  return [command, arg.int, arg.pointer, arg.pointer];
});

const SECCOMP_SET_MODE_FILTER = 1n;
const SECCOMP_GET_ACTION_AVAIL = 2n;
const SECCOMP_GET_NOTIF_SIZES = 3n;

const seccomp = callBy('seccomp', ({ args: [command] }) => {
  const name = one(names.seccompCommands);
  if (command === SECCOMP_SET_MODE_FILTER) return [name, some(names.seccompFlags), filterProgram];
  if (command === SECCOMP_GET_ACTION_AVAIL) {
    return [name, arg.hex32, struct(4, (at) => `[${names.seccompActions.show(at.u32(0))}]`, readAnyway)];
  }
  if (command !== SECCOMP_GET_NOTIF_SIZES) return [name, arg.hex32, arg.pointer];
  const sizes = written(
    6,
    (at) => `{seccomp_notif=${at.u16(0)}, seccomp_notif_resp=${at.u16(2)}, seccomp_data=${at.u16(4)}}`,
  );
  return [name, arg.hex32, sizes];
});

const kcmp = callBy('kcmp', ({ args: [, , type] }) => {
  const args: Argument[] = [arg.int, arg.int, one(names.kcmpTypes)];
  const kind = names.kcmpTypes.find(low(type));
  if (kind === 'KCMP_FILE') args.push(arg.fd, arg.fd);
  else if (kind === 'KCMP_EPOLL_TFD') {
    args.push(arg.fd, struct(12, (at) => `{efd=${at.u32(0)}, tfd=${at.u32(4)}, toff=${at.u32(8)}}`));
  } else if (!kind) args.push(arg.hex, arg.hex);
  return args;
});

// --- The kernel itself -----------------------------------------------------------------

const UNAME_FIELDS = ['sysname', 'nodename', 'release', 'version', 'machine', 'domainname'];

const unameAt = written(390, (at, call) => {
  const fields = UNAME_FIELDS.map((name, index) => `${name}=${quoteField(at.bytes(65 * index, 65))}`);
  return `{${(call.verbose ? fields : [...fields.slice(0, 2), '...']).join(', ')}}`;
});

const sysinfoAt = written(112, (at) => {
  const memory = ['totalram', 'freeram', 'sharedram', 'bufferram', 'totalswap', 'freeswap'];
  const fields = [
    `uptime=${at.i64(0)}`,
    `loads=[${[8, 16, 24].map((offset) => at.u64(offset)).join(', ')}]`,
    ...memory.map((name, index) => `${name}=${at.u64(32 + 8 * index)}`),
    `procs=${at.u16(80)}`,
    `totalhigh=${at.u64(88)}`,
    `freehigh=${at.u64(96)}`,
    `mem_unit=${at.u32(104)}`,
  ];
  return `{${fields.join(', ')}}`;
});

const timesAt = written(32, (at) => {
  const times = ['tms_utime', 'tms_stime', 'tms_cutime', 'tms_cstime'];
  return `{${times.map((name, index) => `${name}=${ticks(at.i64(8 * index))}`).join(', ')}}`;
});

/** Names have at most 64 characters. */
const hostName: Show = (value, call) =>
  low(call.args[1]) > 64 ? pointer(value) : buffer(call, value, low(call.args[1]));

const SYSLOG_READING = [2, 3, 4];
const SYSLOG_CONSOLE_LEVEL = 8;
const LOG_LEVELS = ['EMERG', 'ALERT', 'CRIT', 'ERR', 'WARNING', 'NOTICE', 'INFO', 'DEBUG'];

const syslog = callBy('syslog', ({ args: [type] }) => {
  const action: Show = (value) => names.syslogActions.explain(int(value));
  const number = int(type);
  if (SYSLOG_READING.includes(number)) {
    return [action, late(unlessFailed((value, call) => buffer(call, value, call.result))), arg.int];
  }
  if (number === SYSLOG_CONSOLE_LEVEL) {
    return [action, arg.pointer, (value) => `${int(value)} /* LOGLEVEL_${LOG_LEVELS[int(value)] ?? '???'} */`];
  }
  return names.syslogActions.find(number) ? [action] : [action, arg.pointer, arg.int];
});

const LINUX_REBOOT_CMD_RESTART2 = 0xa1b2_c3d4;

const reboot = callBy('reboot', ({ args: [, , command] }) => {
  const args: Argument[] = [one(names.rebootMagic1), one(names.rebootMagic2), one(names.rebootCommands)];
  if (low(command) === LINUX_REBOOT_CMD_RESTART2) args.push((value, call) => text(call, value, 255));
  return args;
});

const PER_MASK = 0xff;

function personality(value: number): string {
  const flags = value & ~PER_MASK;
  const name = names.personalities.show(value & PER_MASK);
  return flags ? `${name}|${names.personalityFlags.show(flags >>> 0)}` : name;
}

const kexecSegments: Show = (address, call) => {
  const [, count] = call.args;
  if (count > 16n) return pointer(address);
  const show = (at: Struct) =>
    `{buf=${pointer(at.u64(0))}, bufsz=${at.u64(8)}, mem=${pointer(at.u64(16))}, memsz=${at.u64(24)}}`;
  return array(call, address, Number(count), 32, show);
};

const KEXEC_ARCHITECTURES: Record<number, string> = {
  0: 'KEXEC_ARCH_DEFAULT',
  3: 'KEXEC_ARCH_386',
  40: 'KEXEC_ARCH_ARM',
  62: 'KEXEC_ARCH_X86_64',
  183: 'KEXEC_ARCH_AARCH64',
};

const kexecFlags: Show = (value) => {
  const architecture = Number((value >> 16n) & 0xffffn);
  const flags = value & ~0xffff_0000n;
  const name = KEXEC_ARCHITECTURES[architecture] ?? `${hex(value & 0xffff_0000n)} /* KEXEC_ARCH_??? */`;
  return flags ? `${name}|${names.kexecFlags.show(flags)}` : name;
};

// --- Restartable sequences ---------------------------------------------------------------

const processorNumber = (value: number): string => {
  if (value === 0xffff_ffff) return 'RSEQ_CPU_ID_UNINITIALIZED';
  return value === 0xffff_fffe ? 'RSEQ_CPU_ID_REGISTRATION_FAILED' : String(value);
};

function criticalSection(address: bigint, call: Call): string {
  const at = readStruct(call, address, 32);
  if (!at) return pointer(address);
  const start = `version=${at.u32(0)}, flags=${names.rseqCsFlags.show(at.u32(4))}, start_ip=${hex(at.u64(8))}`;
  return `{${start}, post_commit_offset=${hex(at.u64(16))}, abort_ip=${hex(at.u64(24))}} /* ${pointer(address)} */`;
}

const restartable: Show = (address, call) => {
  const length = low(call.args[1]);
  const at = length < 32 || address % 32n ? null : readAnyway(call, address, Math.min(length, 64));
  if (!at) return pointer(address);
  const slice = `{request=${at.u8(28)}, granted=${at.u8(29)}, __reserved=${hex(at.u16(30))}}`;
  const fields = [
    `cpu_id_start=${processorNumber(at.u32(0))}`,
    `cpu_id=${processorNumber(at.u32(4))}`,
    `rseq_cs=${criticalSection(at.u64(8), call)}`,
    `flags=${names.rseqCsFlags.show(at.u32(16))}`,
    `node_id=${at.u32(20)}`,
    `mm_cid=${at.u32(24)}`,
    `slice_ctrl=${slice}`,
    `__reserved=${hex(length > 32 ? at.u8(32) : 0)}`,
  ];
  return `{${fields.join(', ')}}`;
};

// --- Keys, bpf, performance, io_uring ------------------------------------------------------

const key: Show = (value) => {
  const number = int(value);
  return names.specialKeys.find(number) ?? String(number);
};

const errorName: Show = (value) => ERRORS[low(value)]?.[0] ?? String(low(value));
const payload = (length: number): Show => (value, call) => buffer(call, value, call.args[length]);

/** What has been read, without the zero at its end. */
const keyText = late((value, call) => {
  const [, , , size] = call.args;
  const length = call.result > size ? size : call.result;
  if (value && !length) return '""';
  const bytes = call.error ? null : call.memory.read(value, Math.min(Number(length), call.strings + 1))?.all();
  if (!value || !bytes) return pointer(value);
  const shown = Math.min(bytes.length, call.strings);
  const isEnded = bytes[shown - 1] === 0;
  return `${quote(bytes, isEnded ? shown - 1 : shown)}${bytes.length > shown && !isEnded ? '...' : ''}`;
});

const keyCapabilities = late(
  unlessFailed((value, call) => {
    const count = Number(call.result > call.args[2] ? call.args[2] : call.result);
    return array(call, value, count, 1, (at, index) => names.keyCapabilities[index]?.show(at.u8(0)) ?? hex(at.u8(0)));
  }),
);

/** The arguments after the command. A command that is missing here shows numbers. */
const keyArguments: Readonly<Record<string, readonly Argument[]>> = {
  KEYCTL_GET_KEYRING_ID: [key, arg.int],
  KEYCTL_JOIN_SESSION_KEYRING: [arg.text],
  KEYCTL_UPDATE: [key, payload(3), arg.size],
  KEYCTL_REVOKE: [key],
  KEYCTL_CHOWN: [key, arg.id, arg.id],
  KEYCTL_SETPERM: [key, some(names.keyPermissions)],
  KEYCTL_DESCRIBE: [key, keyText, arg.size],
  KEYCTL_CLEAR: [key],
  KEYCTL_LINK: [key, key],
  KEYCTL_UNLINK: [key, key],
  KEYCTL_SEARCH: [key, arg.text, arg.text, key],
  KEYCTL_READ: [key, late(unlessFailed((value, call) => buffer(call, value, call.result))), arg.size],
  KEYCTL_INSTANTIATE: [key, payload(3), arg.size, key],
  KEYCTL_NEGATE: [key, arg.unsigned, key],
  KEYCTL_SET_REQKEY_KEYRING: [(value) => names.defaultKeyrings.showDecimal(int(value))],
  KEYCTL_SET_TIMEOUT: [key, arg.unsigned],
  KEYCTL_ASSUME_AUTHORITY: [key],
  KEYCTL_GET_SECURITY: [key, keyText, arg.size],
  KEYCTL_SESSION_TO_PARENT: [],
  KEYCTL_INSTANTIATE_IOV: [key, vectorToWrite(3), arg.size, key],
  KEYCTL_REJECT: [key, arg.unsigned, errorName, key],
  KEYCTL_INVALIDATE: [key],
  KEYCTL_GET_PERSISTENT: [arg.id, key],
  KEYCTL_RESTRICT_KEYRING: [key, arg.text, arg.text],
  KEYCTL_CAPABILITIES: [keyCapabilities, arg.size],
};

const keyctl = callBy('keyctl', ({ args: [command] }) => [
  one(names.keyCommands),
  ...(keyArguments[names.keyCommands.find(low(command)) ?? ''] ?? rest(4)),
]);

const RING_FIELDS = ['head', 'tail', 'ring_mask', 'ring_entries'];

function ringOffsets(at: Struct, start: number, fields: readonly string[]): string {
  const shown = fields.map((name, index) => `${name}=${at.u32(start + 4 * index)}`);
  if (at.u32(start + 28)) shown.push(`resv1=${hex(at.u32(start + 28))}`);
  return `{${shown.join(', ')}, user_addr=${hex(at.u64(start + 32))}}`;
}

const ringRequest: Show = (address, call) => {
  const at = readAnyway(call, address, 120);
  if (!at) return pointer(address);
  const flags = at.u32(8);
  const fields = [`flags=${names.uringSetupFlags.show(flags)}`, `sq_thread_cpu=${hex(at.u32(12))}`];
  fields.push(`sq_thread_idle=${at.u32(16)}`);
  if (flags & 0x20) fields.push(`wq_fd=${at.i32(24)}`);
  const reserved = [28, 32, 36].map((offset) => at.u32(offset));
  if (reserved.some(Boolean)) fields.push(`resv=[${reserved.map(hex).join(', ')}]`);
  return `{${fields.join(', ')}`;
};

const ringAnswer: Show = (address, call) => {
  if (!readAnyway(call, address, 120)) return '';
  const at = readStruct(call, address, 120);
  if (!at) return '}';
  const submission = ringOffsets(at, 40, [...RING_FIELDS, 'flags', 'dropped', 'array']);
  const completion = ringOffsets(at, 80, [...RING_FIELDS, 'overflow', 'cqes', 'flags']);
  const features = names.uringFeatures.show(at.u32(20));
  const entries = `sq_entries=${at.u32(0)}, cq_entries=${at.u32(4)}`;
  return `, ${entries}, features=${features}, sq_off=${submission}, cq_off=${completion}}`;
};

/** The highest bit says that the first argument is not a file descriptor. */
const ringCommand: Show = (value) => {
  const command = names.uringRegisterCommands.show(low(value & 0x7fff_ffffn));
  return value & 0x8000_0000n ? `${command}|IORING_REGISTER_USE_REGISTERED_RING` : command;
};

const ringSignals: Show = (address, call) => {
  const EXTENDED = 8;
  if (!(low(call.args[3]) & EXTENDED)) return signalSetAt(call, address, call.args[5]);
  const show = struct(24, (at) => {
    const mask = signalSetAt(call, at.u64(0), BigInt(at.u32(8)));
    const time = readStruct(call, at.u64(16), 16);
    const fields = `sigmask=${mask}, sigmask_sz=${at.u32(8)}, min_wait_usec=${at.u32(12)}`;
    return `{${fields}, ts=${time ? timespec(time) : pointer(at.u64(16))}}`;
  });
  return show(address, call);
};

// --- The table ---------------------------------------------------------------------------

const quoted: Show = (value, call) => text(call, value);

export const processes: Calls = {
  30: call('ioprio_set', one(names.ioPriorityOf), arg.int, (value) => ioPriority(low(value))),
  31: call('ioprio_get', one(names.ioPriorityOf), arg.int).returns((call) =>
    explained(call, ioPriority(Number(call.result))),
  ),
  42: call('nfsservctl', arg.hex, arg.hex, arg.hex),
  89: call('acct', arg.path),
  90: call('capget', capabilityHeader, late(capabilityData)),
  91: call('capset', capabilityHeader, capabilityData),
  92: call('personality', (value) => (low(value) === 0xffff_ffff ? '0xffffffff' : personality(low(value)))).returns(
    ({ result }) => `${hex(result)} (${personality(Number(result))})`,
  ),
  93: call('exit', arg.int).waiting(),
  94: call('exit_group', arg.int).waiting(),
  95: call('waitid', one(names.waitTypes), arg.int, late(signalInfoAt), some(names.waitOptions), usageAt).waiting(),
  96: call('set_tid_address', arg.pointer),
  97: call('unshare', someLong(names.unshareFlags)),
  98: futex,
  99: call('set_robust_list', arg.pointer, arg.size),
  100: call('get_robust_list', arg.int, late(pointerAt), indirect(8, (at) => String(at.u64(0)))),
  104: call('kexec_load', arg.pointer, arg.size, kexecSegments, kexecFlags),
  105: call('init_module', arg.pointer, arg.size, quoted),
  106: call('delete_module', quoted, some(names.deleteModuleFlags)),
  116: syslog,
  117: ptrace.returns(({ args, result }) => (PTRACE_PEEK.includes(args[0]) ? hex(result) : String(result))),
  118: call('sched_setparam', arg.int, priorityAt),
  119: call('sched_setscheduler', arg.int, policyArgument, priorityAt),
  120: call('sched_getscheduler', arg.int).returns(({ result }) => {
    const name = policy(Number(result));
    return name ? `${hex(result)} (${name})` : hex(result);
  }),
  121: call('sched_getparam', arg.int, late(priorityAt)),
  122: call('sched_setaffinity', arg.int, arg.unsigned, (value, call) => processors(call, value, low(call.args[1]))),
  123: call(
    'sched_getaffinity',
    arg.int,
    arg.unsigned,
    late((value, call) => processors(call, value, Number(call.result))),
  ),
  124: call('sched_yield'),
  125: call('sched_get_priority_max', one(names.schedulers)),
  126: call('sched_get_priority_min', one(names.schedulers)),
  127: call('sched_rr_get_interval', arg.int, late(timespecAt)),
  140: call('setpriority', one(names.priorityOf), arg.int, arg.int),
  141: call('getpriority', one(names.priorityOf), arg.int),
  142: reboot,
  143: call('setregid', arg.id, arg.id),
  144: call('setgid', arg.id),
  145: call('setreuid', arg.id, arg.id),
  146: call('setuid', arg.id),
  147: call('setresuid', arg.id, arg.id, arg.id),
  148: call('getresuid', idAt, idAt, idAt),
  149: call('setresgid', arg.id, arg.id, arg.id),
  150: call('getresgid', idAt, idAt, idAt),
  151: call('setfsuid', arg.id),
  152: call('setfsgid', arg.id),
  153: call('times', timesAt),
  154: call('setpgid', arg.int, arg.int),
  155: call('getpgid', arg.int),
  156: call('getsid', arg.int),
  157: call('setsid'),
  158: call('getgroups', arg.int, late(unlessFailed((value, call) => groups(call, value, Number(call.result))))),
  159: call('setgroups', arg.int, (value, call) => groups(call, value, low(call.args[0]))),
  160: call('uname', unameAt),
  161: call('sethostname', hostName, arg.unsigned),
  162: call('setdomainname', hostName, arg.unsigned),
  163: call('getrlimit', one(names.resources), late(limitsAt)),
  164: call('setrlimit', one(names.resources), limitsAt),
  165: call('getrusage', one(names.usageOf), late(usageAt)),
  166: call('umask', (value) => octal(low(value) & 0xffff)).returns(({ result }) => octal(Number(result))),
  167: prctl,
  168: call('getcpu', late(unsignedAt), unsignedAt, arg.pointer),
  172: call('getpid'),
  173: call('getppid'),
  174: call('getuid'),
  175: call('geteuid'),
  176: call('getgid'),
  177: call('getegid'),
  178: call('gettid'),
  179: call('sysinfo', sysinfoAt),
  217: call('add_key', quoted, quoted, (value, call) => buffer(call, value, call.args[3]), arg.size, key),
  218: call('request_key', quoted, quoted, quoted, key),
  219: keyctl,
  220: clone,
  221: call('execve', arg.path, programArguments, environment).waiting(),
  241: call('perf_event_open', arg.pointer, arg.int, arg.int, arg.fd, someLong(names.perfFlags)),
  260: call('wait4', arg.int, late(status), some(names.waitOptions), usageOfChild).waiting(),
  261: call('prlimit64', arg.int, one(names.resources), limitsAt, late(limitsAt)),
  268: call('setns', arg.fd, some(names.namespaceTypes)),
  272: kcmp,
  273: call('finit_module', arg.fd, quoted, some(names.moduleFlags)),
  274: call('sched_setattr', arg.int, attributesToSet, arg.hex32),
  275: call('sched_getattr', arg.int, late(attributesRead), arg.unsigned, some(names.schedulerAttributeFlags)),
  277: seccomp,
  278: call(
    'getrandom',
    late(unlessFailed((value, call) => hexBuffer(call, value, call.result))),
    arg.size,
    some(names.randomFlags),
  ),
  280: call('bpf', one(names.bpfCommands), arg.pointer, arg.unsigned),
  281: call(
    'execveat',
    arg.directory,
    arg.path,
    programArguments,
    environment,
    some(names.execveatFlags),
  ).waiting(),
  283: callBy('membarrier', ({ args: [, flags] }) => [
    one(names.membarrierCommands),
    some(names.membarrierFlags),
    ...(low(flags) & 1 ? [arg.int] : []),
  ]).returns(({ args: [command], result }) =>
    low(command) === 0 && result ? `${hex(result)} (${names.membarrierKinds.show(result)})` : String(result),
  ),
  293: call('rseq', restartable, arg.unsigned, some(names.rseqFlags), arg.hex32),
  294: call(
    'kexec_file_load',
    arg.fd,
    arg.fd,
    arg.size,
    (value, call) => buffer(call, value, call.args[2]),
    someLong(names.kexecFileFlags),
  ),
  425: call('io_uring_setup', arg.unsigned, late(ringAnswer, ringRequest)),
  426: call(
    'io_uring_enter',
    arg.fd,
    arg.unsigned,
    arg.unsigned,
    some(names.uringEnterFlags),
    ringSignals,
    arg.size,
  ).waiting(),
  427: call('io_uring_register', arg.fd, ringCommand, arg.pointer, arg.unsigned),
  434: call('pidfd_open', arg.int, some(names.pidfdFlags)),
  435: callBy('clone3', (call) => {
    return [hasCloneAnswer(call) ? late(cloneAnswer, cloneRequest) : cloneRequest, arg.size];
  }).waiting(),
  438: call('pidfd_getfd', arg.fd, arg.int, arg.hex32),
  449: call(
    'futex_waitv',
    (value, call) => futexWaiters(value, low(call.args[1]), call),
    arg.unsigned,
    arg.hex32,
    timespecAt,
    one(names.clocks),
  ).waiting(),
  454: call('futex_wake', arg.pointer, futexMask, arg.int, futex2FlagsArgument),
  455: call(
    'futex_wait',
    arg.pointer,
    arg.size,
    futexMask,
    futex2FlagsArgument,
    timespecAt,
    one(names.clocks),
  ).waiting(),
  456: call('futex_requeue', (value, call) => futexWaiters(value, 2, call), arg.hex32, arg.int, arg.int),
  471: call('rseq_slice_yield'),
};
