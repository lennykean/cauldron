// The Linux calls for memory, and those with which processes share data without files
// (System V IPC and message queues), for strace.ts.

import {
  arg,
  array,
  asPointer,
  buffer,
  bytesOf,
  bytesRead,
  call,
  callBy,
  hex,
  id,
  indirect,
  late,
  low,
  octal,
  one,
  padded,
  pointer,
  readStruct,
  some,
  someLong,
  struct,
  text,
  type Argument,
  type Call,
  type Calls,
  type Names,
  type Show,
  type Struct,
} from './strace-print.ts';
import { ERRORS } from './strace-errors.ts';
import * as names from './strace-names.ts';
import { ALL, openFlags, signalEvent, timeLimit, timespecAt, vector } from './strace-structures.ts';

/** In flags for memory, the size of huge pages is a number of its own. */
const HUGE_SHIFT = 26n;
const HUGE_MASK = 0x3fn << HUGE_SHIFT;

// --- Maps ------------------------------------------------------------------------------

const MAP_TYPE = 0xfn;

const mapFlags: Show = (value) => {
  const huge = value & HUGE_MASK;
  const rest = BigInt(low(value)) & ~MAP_TYPE & ~HUGE_MASK;
  const parts = [names.mapTypes.show(value & MAP_TYPE)];
  if (rest) parts.push(names.mapFlags.show(rest));
  if (huge) parts.push(`${huge >> HUGE_SHIFT}<<MAP_HUGE_SHIFT`);
  return parts.join('|');
};

const protection = someLong(names.protections);

const MREMAP_MAYMOVE = 1n;
/** MREMAP_FIXED and MREMAP_DONTUNMAP. */
const HAS_NEW_ADDRESS = 6n;

const mremap = callBy('mremap', ({ args: [, , , flags] }) => {
  const args: Argument[] = [arg.pointer, arg.size, arg.size, someLong(names.remapFlags)];
  if (flags & MREMAP_MAYMOVE && flags & HAS_NEW_ADDRESS) args.push(arg.pointer);
  return args;
}).returns(asPointer);

const PAGE = 4096n;

/** One byte for each page. */
const residentPages: Show = (address, call) => {
  const count = Number((call.args[1] + PAGE - 1n) / PAGE);
  return array(call, address, count, 1, (item) => String(item.u8(0) & 1));
};

const memfdFlags: Show = (value) => {
  const flags = BigInt(low(value));
  const huge = flags & HUGE_MASK;
  const rest = flags & ~HUGE_MASK;
  if (!flags) return '0';
  const parts = rest ? [names.memfdFlags.show(rest)] : [];
  if (huge) parts.push(`${huge >> HUGE_SHIFT}<<MFD_HUGE_SHIFT`);
  return parts.join('|');
};

/** The longest name of such a file. */
const MEMFD_NAME = 250;

// --- Which processor's memory --------------------------------------------------------------

/** A bit for each node, in words of 64. */
const nodeMask =
  (highest: number): Show =>
  (address, call) => {
    const most = call.args[highest];
    const count = BigInt.asUintN(64, most + 62n) / 64n;
    if (count < most / 64n || (most && !count)) return pointer(address);
    return array(call, address, Number(count), 8, (item) => padded(item.u64(0), 16));
  };

const MODE_FLAGS = 0xe000n;

const policy = (value: bigint): string => {
  const flags = value & MODE_FLAGS;
  const mode = value & ~MODE_FLAGS;
  if (!flags) return names.memoryPolicies.show(mode);
  const name = names.memoryPolicies.find(mode);
  return name ? `${name}|${names.memoryPolicyFlags.show(flags)}` : names.memoryPolicyFlags.show(value);
};

const policyAt = late(indirect(4, (at) => names.memoryPolicies.show(at.u32(0))));

const pageAddresses: Show = (address, call) =>
  array(call, address, Number(call.args[1]), 8, (item) => pointer(item.u64(0)));

const pageNodes: Show = (address, call) =>
  array(call, address, Number(call.args[1]), 4, (item) => String(item.i32(0)));

/** For each page its node, or what went wrong. */
const pageStatus: Show = (address, call) =>
  array(call, address, Number(call.args[1]), 4, (item) => {
    const status = item.i32(0);
    return status < 0 ? `-${ERRORS[-status]?.[0] ?? -status}` : String(status);
  });

// --- The memory of other processes -----------------------------------------------------------

/** Buffers in another process: nothing can be read there. */
const otherVector =
  (count: number): Show =>
  (address, call) =>
    vector(call, address, call.args[count], ALL, pointer);

const ownVector =
  (length: (call: Call) => bigint): Show =>
  (address, call) =>
    vector(call, address, call.args[2], length(call), (start, size) =>
      call.error ? pointer(start) : buffer(call, start, size),
    );

// --- Permissions of System V objects ---------------------------------------------------------

const IPC_64 = 0x100;
const IPC_SET = 1;
const IPC_STAT = 2;
const IPC_INFO = 3;

const ipcKey: Show = (value) => names.ipcKeys.show(low(value));

/** `IPC_CREAT|0600` */
const ipcFlags: Show = (value) => {
  const flags = names.ipcFlags.show(low(value & ~0o777n));
  return `${flags && `${flags}|`}${octal(Number(value & 0o777n))}`;
};

const ipcCommand =
  (commands: Names): Show =>
  (value) =>
    `${value & BigInt(IPC_64) ? 'IPC_64|' : ''}${commands.show((low(value) & ~IPC_64) >>> 0)}`;

/** `IPC_SET` only looks at a part of the structures. */
function permissions(at: Struct, isSet: boolean): string {
  const fields = [`uid=${id(at.u32(4))}`, `gid=${id(at.u32(8))}`, `mode=${octal(at.u32(20))}`];
  if (!isSet) fields.push(`key=${at.u32(0)}`, `cuid=${id(at.u32(12))}`, `cgid=${id(at.u32(16))}`);
  return `{${fields.join(', ')}}`;
}

/** Numbers one after the other, with their names. */
const numbers = (fields: string, size: number, read: (at: Struct, offset: number) => number | bigint) =>
  struct(size * fields.split(' ').length, (at) => {
    const shown = fields.split(' ').map((name, index) => `${name}=${read(at, size * index)}`);
    return `{${shown.join(', ')}}`;
  });

/** How a command prints its last argument. Commands that are missing here do not use it. */
interface IpcStructures {
  /** Before the call for IPC_SET, otherwise after it. */
  state: Show;
  stateCommands: readonly number[];
  information: Readonly<Record<number, Show>>;
}

function ipcArgument(command: number, { state, stateCommands, information }: IpcStructures): Argument {
  if (command === IPC_SET) return state;
  if (stateCommands.includes(command)) return late(state);
  return information[command] ? late(information[command]) : arg.pointer;
}

const commandOf = (value: bigint): number => low(value) & ~IPC_64;

// --- System V message queues ---------------------------------------------------------------

const message =
  (size: number): Show =>
  (address, call) => {
    const at = readStruct(call, address, 8);
    if (!at) return pointer(address);
    return `{mtype=${at.i64(0)}, mtext=${buffer(call, address + 8n, call.args[size])}}`;
  };

const messageQueue: Show = struct(120, (at, call) => {
  const isSet = commandOf(call.args[1]) === IPC_SET;
  const fields = [`msg_perm=${permissions(at, isSet)}`];
  if (!isSet) {
    fields.push(`msg_stime=${at.u64(48)}`, `msg_rtime=${at.u64(56)}`, `msg_ctime=${at.u64(64)}`);
    fields.push(`msg_qnum=${at.u64(80)}`);
  }
  fields.push(`msg_qbytes=${at.u64(88)}`);
  if (!isSet) fields.push(`msg_lspid=${at.i32(96)}`, `msg_lrpid=${at.i32(100)}`);
  return `{${fields.join(', ')}}`;
});

const messageLimits: Show = struct(32, (at) => {
  const fields = ['msgpool', 'msgmap', 'msgmax', 'msgmnb', 'msgmni', 'msgssz', 'msgtql'];
  return `{${fields.map((name, index) => `${name}=${at.i32(4 * index)}`).join(', ')}, msgseg=${at.u16(28)}}`;
});

const messageStructures: IpcStructures = {
  state: messageQueue,
  stateCommands: [IPC_STAT, 11, 13],
  information: { [IPC_INFO]: messageLimits, 12: messageLimits },
};

// --- System V semaphores ---------------------------------------------------------------------

const semaphores: Show = (address, call) => {
  const size = call.isArm ? 88 : 104;
  const show = struct(size, (at) => {
    const isSet = commandOf(call.args[2]) === IPC_SET;
    const fields = [`sem_perm=${permissions(at, isSet)}`];
    if (!isSet) {
      fields.push(`sem_otime=${at.u64(48)}`, `sem_ctime=${at.u64(call.isArm ? 56 : 64)}`);
      fields.push(`sem_nsems=${at.u64(call.isArm ? 64 : 80)}`);
    }
    return `{${fields.join(', ')}}`;
  });
  return show(address, call);
};

const SEMAPHORE_LIMITS = 'semmap semmni semmns semmnu semmsl semopm semume semusz semvmx semaem';
const semaphoreLimits = numbers(SEMAPHORE_LIMITS, 4, (at, offset) => at.i32(offset));

const semaphoreStructures: IpcStructures = {
  state: semaphores,
  stateCommands: [IPC_STAT, 18, 20],
  information: { [IPC_INFO]: semaphoreLimits, 19: semaphoreLimits },
};

const semaphoreOperations: Show = (address, call) =>
  array(call, address, low(call.args[2]), 6, (item) => {
    const flags = names.semopFlags.show(item.u16(4));
    return `{sem_num=${item.u16(0)}, sem_op=${item.i16(2)}, sem_flg=${flags}}`;
  });

// --- System V shared memory --------------------------------------------------------------------

const shmgetFlags: Show = (value) => {
  const all = BigInt(low(value));
  const huge = all & HUGE_MASK;
  const parts = [names.shmgetFlags.show(all & ~HUGE_MASK & ~0o777n)];
  if (huge) parts.push(`${huge >> HUGE_SHIFT}<<SHM_HUGE_SHIFT`);
  parts.push(octal(Number(all & 0o777n)));
  return parts.filter(Boolean).join('|');
};

const sharedMemory: Show = struct(112, (at, call) => {
  const isSet = commandOf(call.args[1]) === IPC_SET;
  const fields = [`shm_perm=${permissions(at, isSet)}`];
  if (!isSet) {
    fields.push(`shm_segsz=${at.u64(48)}`, `shm_cpid=${at.i32(80)}`, `shm_lpid=${at.i32(84)}`);
    fields.push(`shm_nattch=${at.u64(88)}`, `shm_atime=${at.u64(56)}`, `shm_dtime=${at.u64(64)}`);
    fields.push(`shm_ctime=${at.u64(72)}`);
  }
  return `{${fields.join(', ')}}`;
});

const sharedMemoryUse: Show = struct(48, (at) => {
  const fields = ['shm_tot', 'shm_rss', 'shm_swp', 'swap_attempts', 'swap_successes'];
  return `{used_ids=${at.i32(0)}, ${fields.map((name, index) => `${name}=${at.u64(8 + 8 * index)}`).join(', ')}}`;
});

const sharedMemoryStructures: IpcStructures = {
  state: sharedMemory,
  stateCommands: [IPC_STAT, 13, 15],
  information: {
    [IPC_INFO]: numbers('shmmax shmmin shmmni shmseg shmall', 8, (at, offset) => at.u64(offset)),
    14: sharedMemoryUse,
  },
};

// --- POSIX message queues --------------------------------------------------------------------

const queueAttributes = (showFlags: (value: bigint) => string): Show =>
  struct(64, (at) => {
    const sizes = `mq_maxmsg=${at.i64(8)}, mq_msgsize=${at.i64(16)}, mq_curmsgs=${at.i64(24)}`;
    return `{mq_flags=${showFlags(at.u64(0))}, ${sizes}}`;
  });

const queueState = queueAttributes((flags) => names.queueFlags.show(flags));

const O_CREAT = 0o100n;

const openQueue = callBy('mq_open', ({ args: [, flags] }) => {
  const args: Argument[] = [arg.path, (value, call) => openFlags(low(value), call)];
  if (flags & O_CREAT) args.push((value) => octal(low(value) & 0xffff), queueAttributes(hex));
  return args;
});

const unsignedAt = indirect(4, (at) => String(at.u32(0)));

// --- The table -----------------------------------------------------------------------------------

export const memory: Calls = {
  180: openQueue,
  181: call('mq_unlink', arg.path),
  182: call('mq_timedsend', arg.fd, bytesOf(2), arg.size, arg.unsigned, timespecAt).waiting(),
  183: call('mq_timedreceive', arg.fd, bytesRead, arg.size, unsignedAt, timeLimit).waiting(),
  184: call('mq_notify', arg.fd, signalEvent),
  185: call('mq_getsetattr', arg.fd, queueState, late(queueState)),

  186: call('msgget', ipcKey, ipcFlags),
  187: callBy('msgctl', ({ args }) => [
    arg.int,
    ipcCommand(names.msgctlCommands),
    ipcArgument(commandOf(args[1]), messageStructures),
  ]),
  188: call('msgrcv', arg.int, late(message(2)), arg.size, arg.long, some(names.messageFlags)).waiting(),
  189: call('msgsnd', arg.int, message(2), arg.size, some(names.messageFlags)).waiting(),
  190: call('semget', ipcKey, arg.int, ipcFlags),
  191: callBy('semctl', ({ args }) => [
    arg.int,
    arg.int,
    ipcCommand(names.semctlCommands),
    ipcArgument(commandOf(args[2]), semaphoreStructures),
  ]),
  192: call('semtimedop', arg.int, semaphoreOperations, arg.unsigned, timespecAt).waiting(),
  193: call('semop', arg.int, semaphoreOperations, arg.unsigned).waiting(),
  194: call('shmget', ipcKey, arg.size, shmgetFlags),
  195: callBy('shmctl', ({ args }) => [
    arg.int,
    ipcCommand(names.shmctlCommands),
    ipcArgument(commandOf(args[1]), sharedMemoryStructures),
  ]),
  196: call('shmat', arg.int, arg.pointer, some(names.shmFlags)).returns(asPointer),
  197: call('shmdt', arg.pointer),

  214: call('brk', arg.pointer).returns(asPointer),
  215: call('munmap', arg.pointer, arg.size),
  216: mremap,
  222: call('mmap', arg.pointer, arg.size, protection, mapFlags, arg.fd, arg.hex).returns(asPointer),
  226: call('mprotect', arg.pointer, arg.size, protection),
  227: call('msync', arg.pointer, arg.size, some(names.syncMapFlags)).waiting(),
  228: call('mlock', arg.pointer, arg.size),
  229: call('munlock', arg.pointer, arg.size),
  230: call('mlockall', some(names.lockAllFlags)),
  231: call('munlockall'),
  232: call('mincore', arg.pointer, arg.size, late(residentPages)),
  233: call('madvise', arg.pointer, arg.size, one(names.memoryAdvice)),
  234: call('remap_file_pages', arg.pointer, arg.size, protection, arg.size, mapFlags),
  235: call('mbind', arg.pointer, arg.size, policy, nodeMask(4), arg.size, some(names.bindFlags)),
  236: call('get_mempolicy', policyAt, late(nodeMask(2)), arg.size, arg.pointer, someLong(names.getPolicyFlags)),
  237: call('set_mempolicy', (value) => policy(BigInt(low(value))), nodeMask(2), arg.size),
  238: call('migrate_pages', arg.int, arg.size, nodeMask(1), nodeMask(1)),
  239: call(
    'move_pages',
    arg.int,
    arg.size,
    pageAddresses,
    pageNodes,
    late(pageStatus),
    some(names.movePagesFlags),
  ),
  270: call(
    'process_vm_readv',
    arg.int,
    late(ownVector(({ result, error }) => (error ? ALL : result))),
    arg.size,
    otherVector(4),
    arg.size,
    arg.size,
  ),
  271: call('process_vm_writev', arg.int, ownVector(() => ALL), arg.size, otherVector(4), arg.size, arg.size),
  279: call('memfd_create', (value, call) => text(call, value, MEMFD_NAME), memfdFlags),
  282: call('userfaultfd', some(names.userfaultFlags)),
  284: call('mlock2', arg.pointer, arg.size, some(names.lockFlags)),
  288: call('pkey_mprotect', arg.pointer, arg.size, protection, arg.int),
  289: call('pkey_alloc', arg.hex, someLong(names.keyAccess)),
  290: call('pkey_free', arg.int),
  440: call('process_madvise', arg.fd, otherVector(2), arg.size, one(names.memoryAdvice), arg.hex32),
  447: call('memfd_secret', (value) => names.secretFlags.show(low(value)) || '0'),
  448: call('process_mrelease', arg.fd, arg.hex32),
  450: call('set_mempolicy_home_node', arg.pointer, arg.size, arg.size, arg.hex),
  453: call('map_shadow_stack', arg.pointer, arg.size, some(names.shadowStackFlags)),
  462: call('mseal', arg.pointer, arg.size, arg.hex),
};
