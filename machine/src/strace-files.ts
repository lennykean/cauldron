// How strace.ts shows the calls for files, file systems and waiting for files.

import {
  arg,
  array,
  buffer,
  bytesOf,
  bytesRead,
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
  quoteHex,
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
  type Late,
  type Show,
  type Struct,
} from './strace-print.ts';
import * as names from './strace-names.ts';
import {
  ALL,
  dateComment,
  descriptorFlags,
  device,
  fileMode,
  ioPriority,
  openFlags,
  packedSignalSet,
  signalName,
  signalNumber,
  signalSetOf,
  timeLimit,
  timespec,
  timespecAt,
  unknownRest,
  vector,
  vectorRead,
  vectorToWrite,
} from './strace-structures.ts';

const mode: Show = (value) => octal(low(value) & 0xffff);
const flagsOfOpen: Show = (value, call) => openFlags(low(value), call);

// --- Opening ---------------------------------------------------------------------------

const O_CREAT = 0o100;
const O_TMPFILE = 0o20000000;

const createsFile = (flags: number) => (flags & (O_CREAT | O_TMPFILE)) !== 0;

function openHow(address: bigint, call: Call): string {
  const size = call.args[3];
  if (size < 24n) return pointer(address);
  const at = readStruct(call, address, 24);
  if (!at) return pointer(address);
  const fields = [`flags=${openFlags(at.u64(0), call)}`];
  if (createsFile(at.u32(0)) || at.u64(8)) fields.push(`mode=${at.u64(8) ? `0${at.u64(8).toString(8)}` : '000'}`);
  fields.push(`resolve=${names.resolveFlags.show(at.u64(16))}`);
  return `{${fields.join(', ')}${unknownRest(call, address, 24, size)}}`;
}

// --- What is known about a file --------------------------------------------------------

/** The fields of `struct stat`, which is laid out differently on each kind of processor. */
const readStat = (at: Struct, isArm: boolean) => ({
  device: at.u64(0),
  inode: at.u64(8),
  mode: at.u32(isArm ? 16 : 24),
  links: isArm ? at.u32(20) : at.u64(16),
  user: at.u32(isArm ? 24 : 28),
  group: at.u32(isArm ? 28 : 32),
  special: at.u64(isArm ? 32 : 40),
  size: at.u64(48),
  blockSize: at.u32(56),
  blocks: at.u64(64),
});

function stat(address: bigint, call: Call): string {
  const at = readStruct(call, address, call.isArm ? 128 : 144);
  if (!at) return pointer(address);
  const file = readStat(at, call.isArm);
  const mode = `st_mode=${fileMode(file.mode)}`;
  const type = file.mode & 0o170000;
  const isDevice = type === 0o020000 || type === 0o060000;
  const size = isDevice ? `st_rdev=${device(file.special)}` : `st_size=${file.size}`;
  if (!call.verbose) return `{${mode}, ${size}, ...}`;
  const times = ['atime', 'mtime', 'ctime'].map((name, index) => {
    const seconds = at.i64(72 + 16 * index);
    const part = at.u64(80 + 16 * index);
    return `st_${name}=${seconds}${dateComment(seconds, part)}, st_${name}_nsec=${part}`;
  });
  const fields = [
    `st_dev=${device(file.device)}, st_ino=${file.inode}`,
    mode,
    `st_nlink=${file.links}, st_uid=${file.user}, st_gid=${file.group}`,
    `st_blksize=${file.blockSize}, st_blocks=${file.blocks}`,
    size,
    ...times,
  ];
  return `{${fields.join(', ')}}`;
}

const STATX_TIMES = [
  ['atime', 0x20, 64],
  ['btime', 0x800, 80],
  ['ctime', 0x80, 96],
  ['mtime', 0x40, 112],
] as const;

/** Only shows what the kernel says that it has filled in. */
const statx = struct(256, (at, call) => {
  const mask = at.u32(0);
  const has = (flag: number) => (mask & flag) !== 0;
  const fields = [`stx_mask=${names.statxMasks.show(mask)}`];
  if (call.verbose) fields.push(`stx_blksize=${at.u32(4)}`);
  fields.push(`stx_attributes=${names.statxAttributes.show(at.u64(8))}`);
  if (call.verbose) {
    if (has(4)) fields.push(`stx_nlink=${at.u32(16)}`);
    if (has(8)) fields.push(`stx_uid=${id(at.u32(20))}`);
    if (has(0x10)) fields.push(`stx_gid=${id(at.u32(24))}`);
  }
  if (has(3)) fields.push(`stx_mode=${fileMode(at.u16(28))}`);
  if (call.verbose && has(0x100)) fields.push(`stx_ino=${at.u64(32)}`);
  if (has(0x200)) fields.push(`stx_size=${at.u64(40)}`);
  if (!call.verbose) return `{${fields.join(', ')}, ...}`;
  if (has(0x400)) fields.push(`stx_blocks=${at.u64(48)}`);
  fields.push(`stx_attributes_mask=${names.statxAttributes.show(at.u64(56))}`);
  for (const [name, flag, offset] of STATX_TIMES) {
    if (!has(flag)) continue;
    const seconds = at.i64(offset);
    const part = at.u32(offset + 8);
    fields.push(`stx_${name}={tv_sec=${seconds}, tv_nsec=${part}}${dateComment(seconds, BigInt(part))}`);
  }
  fields.push(`stx_rdev_major=${at.u32(128)}`, `stx_rdev_minor=${at.u32(132)}`);
  fields.push(`stx_dev_major=${at.u32(136)}`, `stx_dev_minor=${at.u32(140)}`);
  if (has(0x1000)) fields.push(`stx_mnt_id=${hex(at.u64(144))}`);
  if (has(0x2000)) fields.push(`stx_dio_mem_align=${at.u32(152)}`, `stx_dio_offset_align=${at.u32(156)}`);
  if (has(0x8000)) fields.push(`stx_subvol=${hex(at.u64(160))}`);
  return `{${fields.join(', ')}}`;
});

const SYNC_TYPE = 0x6000;

const statxFlags: Show = (value) => {
  const flags = low(value);
  const sync = names.statxSyncTypes.show(flags & SYNC_TYPE);
  const rest = flags & ~SYNC_TYPE;
  return rest ? `${sync}|${names.atFlags.part.show(rest >>> 0)}` : sync;
};

const fileSystem = struct(120, (at) => {
  const numbers = ['bsize', 'blocks', 'bfree', 'bavail', 'files', 'ffree'];
  const fields = [
    `f_type=${names.fileSystems.show(at.u64(0))}`,
    ...numbers.map((name, index) => `f_${name}=${at.u64(8 + 8 * index)}`),
    `f_fsid={val=[${hex(at.u32(56))}, ${hex(at.u32(60))}]}`,
    `f_namelen=${at.u64(64)}`,
    `f_frsize=${at.u64(72)}`,
  ];
  const flags = at.u64(80);
  // This flag says that the kernel has filled in the others.
  if (flags & 0x20n) fields.push(`f_flags=${names.statfsFlags.show(flags)}`);
  return `{${fields.join(', ')}}`;
});

/** The names in a directory, or only how many there are. */
function directoryEntries(address: bigint, call: Call): string {
  const HEADER = 19;
  const end = Number(call.result);
  if (call.error || end > low(call.args[2])) return pointer(address);
  if (call.verbose && end && !readStruct(call, address, 1)) return pointer(address);
  const entries: string[] = [];
  let count = 0;
  let at = 0;
  while (at + HEADER <= end) {
    const entry = readStruct(call, address + BigInt(at), HEADER);
    if (!entry) break;
    const length = Math.min(Math.max(entry.u16(16), HEADER), end - at);
    if (call.verbose) {
      const name = text(call, address + BigInt(at + HEADER), length - HEADER);
      const type = names.directoryEntryTypes.show(entry.u8(18));
      const numbers = `d_ino=${entry.u64(0)}, d_off=${entry.u64(8)}, d_reclen=${entry.u16(16)}`;
      entries.push(`{${numbers}, d_type=${type}, d_name=${name}}`);
    }
    count++;
    at += length;
  }
  if (call.verbose) return `[${entries.join(', ')}]`;
  return `${pointer(address)} /* ${count}${at < end ? '+' : ''} entries */`;
}

// --- Times -----------------------------------------------------------------------------

const UTIME_NOW = 0x3fff_ffffn;
const UTIME_OMIT = 0x3fff_fffen;

function newTime(at: Struct): string {
  const part = at.u64(8);
  if (part === UTIME_NOW) return 'UTIME_NOW';
  if (part === UTIME_OMIT) return 'UTIME_OMIT';
  return `${timespec(at)}${dateComment(at.i64(0), part)}`;
}

const newTimes: Show = (value, call) => array(call, value, 2, 16, newTime);

// --- Extended attributes ---------------------------------------------------------------

/** Most values are texts with a zero at the end, which is not interesting. */
function attributeValue(call: Call, address: bigint, size: bigint): string {
  if (size > 65536n) return pointer(address);
  if (address === 0n || size === 0n) return buffer(call, address, size);
  const isCut = size > BigInt(call.strings);
  const bytes = call.error ? undefined : call.memory.read(address, isCut ? call.strings + 1 : Number(size))?.all();
  if (!bytes) return pointer(address);
  const shown = Math.min(bytes.length, call.strings);
  const hasZero = bytes[shown - 1] === 0;
  return `${quote(bytes, hasZero ? shown - 1 : shown)}${isCut && !hasZero ? '...' : ''}`;
}

const newAttribute: readonly Argument[] = [
  arg.text,
  (value, call) => attributeValue(call, value, call.args[3]),
  arg.size,
  some(names.xattrFlags),
];

const attributeBytes: Late = late((value, call) => attributeValue(call, value, call.error ? ALL : call.result));

/** With a size of 0, a program asks how large the value is. */
const getAttribute = (name: string, file: Show) =>
  callBy(name, ({ args }) => [file, arg.text, args[3] ? attributeBytes : pointer, arg.size]);

const attributeList: Late = late((value, call) =>
  call.error || !call.args[call.number === 465 ? 4 : 2] ? pointer(value) : buffer(call, value, call.result),
);

/** `struct xattr_args`: where the value is, its size, flags. */
function attributeArguments(call: Call, address: bigint, show: (at: Struct) => string): string {
  const size = call.args[5];
  const at = size < 16n ? null : readAnyway(call, address, 16);
  if (!at) return pointer(address);
  const flags = names.xattrFlags.show(at.u32(12));
  return `{value=${show(at)}, size=${at.u32(8)}, flags=${flags}${unknownRest(call, address, 16, size)}}`;
}

const nameAt: readonly Argument[] = [arg.directory, arg.path, some(names.xattrAtFlags), arg.text];

// --- Handles ---------------------------------------------------------------------------

function handleBytes(call: Call, address: bigint, size: number): string {
  const length = Math.min(size, 128);
  const bytes = call.memory.read(address + 8n, length)?.all();
  return bytes ? `${quoteHex(bytes)}${size > length ? '...' : ''}` : '???';
}

const EOVERFLOW = 75;

const newHandle: Late = late(
  (address, call) => {
    if (call.kept === undefined) return pointer(address);
    const at = readAnyway(call, address, 8);
    if (!at || (call.error && call.error !== EOVERFLOW)) return '}';
    const size = at.u32(0);
    const change = size === call.kept ? '' : ` => ${size}`;
    if (call.error) return `${change}}`;
    return `${change}, handle_type=${at.i32(4)}, f_handle=${handleBytes(call, address, size)}}`;
  },
  (_, call) => (call.kept === undefined ? null : `{handle_bytes=${call.kept}`),
);

const mountNumber: Show = indirect(4, (at) => String(at.i32(0)));

const handle: Show = struct(
  8,
  (at, call) =>
    `{handle_bytes=${at.u32(0)}, handle_type=${at.i32(4)}, f_handle=${handleBytes(call, at.address, at.u32(0))}}`,
);

// --- fcntl -----------------------------------------------------------------------------

const lock = (hasProcess: boolean): Show =>
  struct(32, (at) => {
    const place = `l_whence=${names.whence.show(at.u16(2))}, l_start=${at.i64(8)}, l_len=${at.i64(16)}`;
    return `{l_type=${names.lockTypes.show(at.i16(0))}, ${place}${hasProcess ? `, l_pid=${at.i32(24)}` : ''}}`;
  });

const owner: Show = struct(8, (at) => `{type=${names.ownerTypes.show(at.u32(0))}, pid=${at.i32(4)}}`);
const writeHint: Show = indirect(8, (at) => names.writeHints.show(at.u64(0)));
const delegation: Show = struct(
  8,
  (at) => `{d_flags=${hex(at.u32(0))}, d_type=${names.lockTypes.show(at.u16(4))}, __pad=${hex(at.u16(6))}}`,
);

/** The third argument of `fcntl` by command. Commands that are not here have a number, or nothing. */
const FCNTL_ARGUMENTS: Readonly<Record<number, Argument | null>> = {
  0: arg.long, // F_DUPFD
  1: null, // F_GETFD
  2: some(names.fdFlags),
  3: null, // F_GETFL
  4: flagsOfOpen, // F_SETFL
  5: late(lock(true)), // F_GETLK
  6: lock(false), // F_SETLK
  7: lock(false), // F_SETLKW
  8: arg.int, // F_SETOWN
  9: null, // F_GETOWN
  10: signalNumber, // F_SETSIG
  11: null, // F_GETSIG
  15: owner, // F_SETOWN_EX
  16: late(owner), // F_GETOWN_EX
  36: late(lock(true)), // F_OFD_GETLK
  37: lock(false), // F_OFD_SETLK
  38: lock(false), // F_OFD_SETLKW
  1024: (value) => names.lockTypes.show(value), // F_SETLEASE
  1025: null, // F_GETLEASE
  1026: someLong(names.notifyFlags),
  1027: arg.fd, // F_DUPFD_QUERY
  1030: arg.long, // F_DUPFD_CLOEXEC
  1031: arg.size, // F_SETPIPE_SZ
  1032: null, // F_GETPIPE_SZ
  1033: someLong(names.seals), // F_ADD_SEALS
  1034: null, // F_GET_SEALS
  1035: late(writeHint), // F_GET_RW_HINT
  1036: writeHint,
  1037: late(writeHint),
  1038: writeHint,
  1039: late(delegation), // F_GETDELEG
  1040: delegation,
};

const F_SETLKW = 7;
const F_OFD_SETLKW = 38;

/** Explains the results that are flags. */
function fcntlResult(call: Call): string {
  const value = low(call.result);
  switch (low(call.args[1])) {
    case 1:
      return value ? `${hex(value)} (flags ${names.fdFlags.part.show(value)})` : '0';
    case 3:
      return `${hex(value)} (flags ${openFlags(value, call)})`;
    case 11:
      return explained(call, signalName(value));
    case 1025:
      return `${hex(value)}${names.lockTypes.find(value) ? ` (${names.lockTypes.find(value)})` : ''}`;
    case 1034:
      return value ? `${hex(value)} (seals ${names.seals.part.show(value)})` : '0';
    default:
      return String(call.result);
  }
}

// --- Copying ---------------------------------------------------------------------------

const position: Show = indirect(8, (at) => String(at.i64(0)));

/** `sendfile` moves the position: `[0] => [100]`. */
function sendFile({ args, memory }: Call): readonly Argument[] {
  const before = args[2] ? memory.read(args[2], 8)?.u64(0) : undefined;
  if (before === undefined) return [arg.fd, arg.fd, pointer, arg.size];
  if (!args[3]) return [arg.fd, arg.fd, () => `[${before}]`, arg.size];
  const place = late(
    (address, call) => {
      const after = call.result ? readStruct(call, address, 8)?.u64(0) : undefined;
      return after === undefined ? ']' : ` => ${after}]`;
    },
    () => `[${before}`,
  );
  return [arg.fd, arg.fd, place, arg.size];
}

// --- Mounts ----------------------------------------------------------------------------

const MS_MAGIC = 0xc0ed_0000n;
const MS_REMOUNT = 0x20n;
/** Bind, move, unbindable, private, slave, shared: they do not look at the type and the data. */
const MS_CHANGES = 0x1e_3000n;

function mount({ args }: Call): readonly Argument[] {
  const hasMagic = (args[3] & 0xffff_0000n) === MS_MAGIC;
  const flags = hasMagic ? args[3] & ~0xffff_0000n : args[3];
  const isRemount = (flags & MS_REMOUNT) !== 0n;
  const isChange = !isRemount && (flags & MS_CHANGES) !== 0n;
  const shown = [hasMagic ? 'MS_MGC_VAL' : '', flags || !hasMagic ? names.mountFlags.show(flags) : ''];
  return [
    arg.path,
    arg.path,
    isRemount || isChange ? pointer : arg.text,
    () => shown.filter(Boolean).join('|'),
    isChange ? pointer : arg.text,
  ];
}

const mountAttributes =
  (sizeAt: number): Show =>
  (address, call) => {
    const size = call.args[sizeAt];
    const at = size < 32n ? null : readStruct(call, address, 32);
    if (!at) return pointer(address);
    const fields = [
      `attr_set=${names.mountAttributes.show(at.u64(0))}`,
      `attr_clr=${names.mountAttributes.show(at.u64(8))}`,
      `propagation=${names.propagations.show(at.u64(16))}`,
      `userns_fd=${at.u64(24)}`,
    ];
    return `{${fields.join(', ')}${unknownRest(call, address, 32, size)}}`;
  };

const FSCONFIG_SET_PATH = [3, 4];

/** What key, value and number mean depends on the command. */
function fsconfig({ args }: Call): readonly Argument[] {
  const command = low(args[1]);
  const isPath = FSCONFIG_SET_PATH.includes(command);
  const texts = (value: bigint, call: Call) => text(call, value, 256);
  let value: Show = pointer;
  if (command === 1) value = texts;
  else if (isPath) value = arg.path;
  else if (command === 2) {
    value = (address, call) => {
      const bytes = call.memory.read(address, int(args[4]));
      return bytes ? quoteHex(bytes.all()) : pointer(address);
    };
  }
  const key = command <= 5 ? texts : pointer;
  return [arg.fd, one(names.fsconfigCommands), key, value, isPath ? arg.directory : arg.int];
}

/** `struct mnt_id_req`: its size, a namespace, the mount and a parameter. */
const mountRequest =
  (isList: boolean): Show =>
  (address, call) => {
    const size = readStruct(call, address, 4)?.u32(0);
    if (size === undefined) return pointer(address);
    if (size < 24) return `{size=${size}}`;
    const at = call.memory.read(address, Math.min(size, 32));
    if (!at) return `{size=${size}, ???}`;
    const mount = isList && at.u64(8) === ALL ? 'LSMT_ROOT' : hex(at.u64(8));
    const parameter = isList ? hex(at.u64(16)) : names.statmountMasks.show(at.u64(16));
    const space = at.size >= 32 ? `, mnt_ns_id=${hex(at.u64(24))}` : '';
    const rest = unknownRest(call, address, 32, BigInt(size));
    return `{size=${size}, mnt_ns_fd=${at.i32(4)}, mnt_id=${mount}, param=${parameter}${space}${rest}}`;
  };

/** An array of numbers as long as the result. */
const listed: Late = late(
  unlessFailed((value, call) => {
    const count = call.result < call.args[2] ? call.result : call.args[2];
    return array(call, value, Number(count), 8, (at) => hex(at.u64(0)));
  }),
);

/** The texts of `struct statmount` are behind it, and its fields say where. */
const mountStatus: Late = late((address, call) => {
  const FIXED = 512;
  const at = call.args[2] < BigInt(FIXED) ? null : readStruct(call, address, FIXED);
  if (!at) return pointer(address);
  const size = at.u32(0);
  const mask = at.u64(8);
  const has = (flag: number) => (mask & BigInt(flag)) !== 0n;
  const string = (offset: number) => text(call, address + BigInt(FIXED + at.u32(offset)), Math.max(size - FIXED, 1));
  const fields = [`size=${size}`];
  if (has(0x80)) fields.push(`mnt_opts=${string(4)}`);
  fields.push(`mask=${names.statmountMasks.show(mask)}`);
  if (has(1)) {
    fields.push(`sb_dev_major=${at.u32(16)}`, `sb_dev_minor=${at.u32(20)}`);
    fields.push(`sb_magic=${names.fileSystems.show(at.u64(24))}`);
    fields.push(`sb_flags=${names.superblockFlags.show(at.u32(32))}`);
  }
  if (has(0x20)) fields.push(`fs_type=${string(36)}`);
  if (has(2)) {
    fields.push(`mnt_id=${hex(at.u64(40))}`, `mnt_parent_id=${hex(at.u64(48))}`);
    fields.push(`mnt_id_old=${hex(at.u32(56))}`, `mnt_parent_id_old=${hex(at.u32(60))}`);
    fields.push(`mnt_attr=${names.mountAttributes.show(at.u64(64))}`);
    fields.push(`mnt_propagation=${names.mountPropagation.show(at.u64(72))}`);
    fields.push(`mnt_peer_group=${hex(at.u64(80))}`, `mnt_master=${hex(at.u64(88))}`);
  }
  if (has(4)) fields.push(`propagate_from=${hex(at.u64(96))}`);
  if (has(8)) fields.push(`mnt_root=${string(104)}`);
  if (has(0x10)) fields.push(`mnt_point=${string(108)}`);
  if (has(0x40)) fields.push(`mnt_ns_id=${hex(at.u64(112))}`);
  return `{${fields.join(', ')}}`;
});

const NAMESPACE_REQUEST = 32;

const namespaceRequest: Show = (address, call) => {
  const size = readStruct(call, address, 4)?.u32(0);
  if (size === undefined) return pointer(address);
  if (size < NAMESPACE_REQUEST) return `{size=${size}}`;
  const at = call.memory.read(address, NAMESPACE_REQUEST);
  if (!at) return `{size=${size}, ???}`;
  const user = at.u64(24) === ALL ? 'LISTNS_CURRENT_USER' : hex(at.u64(24));
  const fields = [`size=${size}`];
  if (at.u32(4)) fields.push(`spare=${hex(at.u32(4))}`);
  fields.push(`ns_id=${hex(at.u64(8))}`, `ns_type=${names.namespaceKinds.show(at.u32(16))}`);
  if (at.u32(20)) fields.push(`spare2=${hex(at.u32(20))}`);
  fields.push(`user_ns_id=${user}`);
  return `{${fields.join(', ')}${unknownRest(call, address, NAMESPACE_REQUEST, BigInt(size))}}`;
};

const fileAttributes =
  (isGet: boolean): Show =>
  (address, call) => {
    const at = call.args[3] < 24n ? null : readStruct(call, address, 24);
    if (!at) return pointer(address);
    const extents = isGet ? `, fa_nextents=${at.u32(12)}` : '';
    const numbers = `fa_extsize=${at.u32(8)}${extents}, fa_projid=${hex(at.u32(16))}, fa_cowextsize=${at.u32(20)}`;
    const rest = unknownRest(call, address, 24, call.args[3]);
    return `{fa_xflags=${names.extendedFileFlags.show(at.u64(0))}, ${numbers}${rest}}`;
  };

function quotaCommand(value: bigint): string {
  const command = low(value);
  return `QCMD(${names.quotaCommands.show(command >>> 8)}, ${names.quotaTypes.show(command & 0xff)})`;
}

const Q_GETS = [0x80_0004, 0x80_0005, 0x80_0007, 0x80_0009, 0x5803, 0x5805, 0x5808, 0x5809];
const Q_GETFMT = 0x80_0004;
const Q_WITHOUT_ID = [
  0x80_0001, 0x80_0003, 0x80_0004, 0x80_0005, 0x80_0006, 0x5801, 0x5802, 0x5805, 0x5806, 0x5807, 0x5808,
];

const notShown: Show = () => null;

/** The last two arguments. What they point at stays an address: nothing in a container uses quotas. */
function quotaArguments(value: bigint): readonly Argument[] {
  const command = low(value) >>> 8;
  if (command === 0x80_0001 || command === 0x80_0003 || command === 0x5807) return [];
  if (command === 0x80_0002) return [one(names.quotaFormats), arg.path];
  if (command === Q_GETFMT) return [notShown, late(indirect(4, (at) => names.quotaFormats.show(at.u32(0))))];
  return [Q_WITHOUT_ID.includes(command) ? notShown : arg.id, Q_GETS.includes(command) ? late(pointer) : pointer];
}

// --- Notifications ---------------------------------------------------------------------

const CLASS_BITS = 0xc;

const fanotifyFlags: Show = (value) => {
  const flags = low(value);
  const kind = names.fanotifyClasses.show(flags & CLASS_BITS);
  const rest = (flags & ~CLASS_BITS) >>> 0;
  return rest ? `${kind}|${names.fanotifyInitFlags.show(rest)}` : kind;
};

const fanotifyDirectory: Show = (value, call) => (int(value) === -1 ? 'FAN_NOFD' : arg.directory(value));

// --- Waiting for files -----------------------------------------------------------------

const waitingFor = (name: string) => (at: Struct) => {
  const fd = at.i32(0);
  return fd < 0 ? `{fd=${fd}}` : `{fd=${fd}, ${name}=${names.pollEvents.show(at.u16(4))}}`;
};

const pollList: Show = (value, call) => array(call, value, low(call.args[1]), 8, waitingFor('events'));

const isZeroTime = (at: Struct | null): boolean => at !== null && at.u64(0) === 0n && at.u64(8) === 0n;

/** Whether a call with a time limit can wait at all. */
const canWait =
  (index: number) =>
  ({ args, memory }: Call): boolean =>
    args[index] === 0n || !isZeroTime(memory.read(args[index], 16));

const timeLeft = (call: Call, address: bigint): string[] => (address ? [`left ${timespecAt(address, call)}`] : []);

function pollResult(call: Call): string {
  const [start, count, timeout] = call.args;
  if (call.result === 0n) return '0 (Timeout)';
  const found: string[] = [];
  if (!start || !low(count) || start + 8n * BigInt(low(count)) >= 2n ** 64n) return String(call.result);
  for (let index = 0; index < low(count); index++) {
    const address = start + BigInt(8 * index);
    const at = call.memory.read(address, 8);
    if (!at) {
      found.push(pointer(address));
      break;
    }
    if (!at.u16(6)) continue;
    if (found.length >= (call.verbose ? Infinity : call.strings)) {
      found.push('...');
      break;
    }
    found.push(`{fd=${at.i32(0)}, revents=${names.pollEvents.show(at.u16(6))}}`);
  }
  const parts = [...(found.length ? [`[${found.join(', ')}]`] : []), ...timeLeft(call, timeout)];
  return explained(call, parts.join(', '));
}

const MOST_FILES = 1 << 20;

/** The file descriptors in an `fd_set`. */
function fileSet(call: Call, address: bigint): number[] | null {
  const count = Math.min(Math.max(int(call.args[0]), 0), MOST_FILES);
  const at = readStruct(call, address, Math.ceil(count / 64) * 8);
  if (!at) return null;
  const found: number[] = [];
  for (let fd = 0; fd < count; fd++) {
    if (at.u8(fd >> 3) & (1 << (fd & 7))) found.push(fd);
  }
  return found;
}

const filesToWaitFor: Show = (value, call) => {
  const files = int(call.args[0]) > 0 && value ? fileSet(call, value) : null;
  return files ? `[${files.join(' ')}]` : pointer(value);
};

function selectResult(call: Call): string {
  if (call.result === 0n) return '0 (Timeout)';
  let left = Number(call.result);
  const parts: string[] = [];
  for (const [index, name] of ['in', 'out', 'except'].entries()) {
    const address = call.args[index + 1];
    const files = left > 0 && address ? fileSet(call, address)?.slice(0, left) : undefined;
    if (!files?.length) continue;
    left -= files.length;
    parts.push(`${name} [${files.join(' ')}]`);
  }
  return explained(call, [...parts, ...timeLeft(call, call.args[4])].join(', '));
}

/** On x86-64, `struct epoll_event` has no space between its fields. */
const eventSize = (call: Call) => (call.isArm ? 16 : 12);
const epollEvent = (at: Struct): string =>
  `{events=${names.epollEvents.show(at.u32(0))}, data=${hex(at.u64(at.size === 16 ? 8 : 4))}}`;

const newEpollEvent: Show = (value, call) => {
  if (low(call.args[1]) === 2) return pointer(value); // EPOLL_CTL_DEL
  const at = readStruct(call, value, eventSize(call));
  return at ? epollEvent(at) : pointer(value);
};

const epollEvents: Late = late(
  unlessFailed((value, call) => array(call, value, Number(call.result), eventSize(call), epollEvent)),
);

// --- Asynchronous reading and writing ----------------------------------------------------

const IOCB_IOPRIO = 2;
const IOCB_RESFD = 1;

function requestHeader(at: Struct): string[] {
  const flags = at.u32(56);
  const fields = [`aio_data=${hex(at.u64(0))}`];
  if (at.u32(8)) fields.push(`aio_key=${at.u32(8)}`);
  if (at.u32(12)) fields.push(`aio_rw_flags=${names.readWriteFlags.show(at.u32(12))}`);
  fields.push(`aio_lio_opcode=${names.aioCommands.showDecimal(at.u16(16))}`);
  if (flags & IOCB_IOPRIO) fields.push(`aio_reqprio=${ioPriority(at.u16(18))}`);
  else if (at.i16(18)) fields.push(`aio_reqprio=${at.i16(18)}`);
  fields.push(`aio_fildes=${at.i32(20)}`);
  return fields;
}

function request(at: Struct, call: Call): string {
  const command = at.u16(16);
  const flags = at.u32(56);
  const address = at.u64(24);
  const length = at.u64(32);
  const fields = requestHeader(at);
  const offset = `aio_offset=${at.i64(40)}`;
  if (command <= 1) {
    const bytes = command === 1 ? buffer(call, address, length) : hex(address);
    fields.push(`aio_buf=${bytes}`, `aio_nbytes=${length}`, offset);
  } else if (command === 7 || command === 8) {
    const show = (start: bigint, size: bigint) => (command === 8 ? buffer(call, start, size) : pointer(start));
    fields.push(`aio_buf=${vector(call, address, length, ALL, show)}`, offset);
  } else if (command === 5) {
    fields.push(`aio_buf=${names.pollEvents.show(address)}`);
  }
  if (command <= 1 || command === 7 || command === 8 || command === 5) {
    if (flags) fields.push(`aio_flags=${names.aioFlags.show(flags)}`);
    if (flags & IOCB_RESFD) fields.push(`aio_resfd=${at.i32(60)}`);
    else if (at.u32(60)) fields.push(`aio_resfd=${hex(at.u32(60))}`);
  }
  return `{${fields.join(', ')}}`;
}

const requests: Show = (value, call) =>
  array(call, value, Number(call.args[1]), 8, (at) => {
    const item = readStruct(call, at.u64(0), 64);
    return item ? request(item, call) : pointer(at.u64(0));
  });

const finishedRequest = (at: Struct): string =>
  `{data=${hex(at.u64(0))}, obj=${hex(at.u64(8))}, res=${at.i64(16)}, res2=${at.i64(24)}}`;

const finishedRequests: Late = late(
  unlessFailed((value, call) => array(call, value, Number(call.result), 32, finishedRequest)),
);

// --- Landlock and security modules -------------------------------------------------------

/** Newer kernels know more of these. */
const RULESET_FIELDS: readonly [name: string, constants: Flags][] = [
  ['handled_access_fs', names.fileAccess],
  ['handled_access_net', names.networkAccess],
  ['scoped', names.accessScopes],
  ['quiet_access_fs', names.fileAccess],
  ['quiet_access_net', names.networkAccess],
  ['quiet_scoped', names.accessScopes],
];
const RULESET = 8 * RULESET_FIELDS.length;

const ruleset: Show = (address, call) => {
  const size = Number(call.args[1]);
  const at = size < 8 ? null : readStruct(call, address, Math.min(size, RULESET));
  if (!at) return pointer(address);
  // A field that is there in part counts, too.
  const known = RULESET_FIELDS.slice(0, Math.ceil(at.size / 8));
  const all = at.padded(RULESET);
  const fields = known.map(([name, constants], index) => `${name}=${constants.show(all.u64(8 * index))}`);
  if (size > RULESET) fields.push('...');
  return `{${fields.join(', ')}}`;
};

function rule({ args }: Call): readonly Argument[] {
  const isPath = low(args[1]) === 1;
  const isPort = low(args[1]) === 2;
  const path = struct(12, (at) => `{allowed_access=${names.fileAccess.show(at.u64(0))}, parent_fd=${at.i32(8)}}`);
  const port = struct(16, (at) => `{allowed_access=${names.networkAccess.show(at.u64(0))}, port=${at.u64(8)}}`);
  return [arg.fd, one(names.ruleTypes), isPath ? path : isPort ? port : pointer, some(names.addRuleFlags)];
}

const moduleList: Late = late((value, call) => {
  if (call.error || call.kept === undefined) return pointer(value);
  return array(call, value, Number(call.result), 8, (at) => names.securityModules.show(at.u64(0)));
});

/** `struct lsm_ctx`: a module, and some text of it. */
const CONTEXT = 32;

function securityContext(at: Struct, space: number, call: Call): string {
  const length = Number(at.u64(16));
  const size = at.u64(24);
  const fields = [`id=${names.securityModules.find(at.u64(0)) ?? hex(at.u64(0))}`, `flags=${hex(at.u64(8))}`];
  fields.push(`len=${length}`, `ctx_len=${size}`);
  const known = BigInt(Math.max(Math.min(length, space) - CONTEXT, 0));
  const used = size < known ? size : known;
  if (used) fields.push(`ctx=${hexBuffer(call, at.address + BigInt(CONTEXT), used)}`);
  return `{${fields.join(', ')}}`;
}

const isSingle = (call: Call): boolean => (call.args[3] & 1n) !== 0n;

/** For one context, the program has written which module it wants to know about. */
const wantedContext: Show = (address, call) => {
  if (!isSingle(call) || call.kept === undefined) return null;
  const at = readAnyway(call, address, CONTEXT);
  return at ? `{id=${names.securityModules.find(at.u64(0)) ?? hex(at.u64(0))}}` : null;
};

const currentContexts: Show = (start, call) => {
  const size = readAnyway(call, call.args[2], 4)?.u32(0);
  const isAnswer = wantedContext(start, call) !== null;
  if (size === undefined) return isAnswer ? '' : pointer(start);
  const items: string[] = [];
  for (let at = 0; at + CONTEXT <= size && items.length < call.strings; ) {
    const context = readStruct(call, start + BigInt(at), CONTEXT);
    if (!context) break;
    items.push(securityContext(context, size - at, call));
    if (context.u64(16) < CONTEXT) break;
    at += Number(context.u64(16));
  }
  return `${isAnswer ? ' => ' : ''}${items.length ? `[${items.join(', ')}]` : pointer(start)}`;
};

const sizeBefore = (index: number) => (call: Call) => readAnyway(call, call.args[index], 4)?.u32(0);

/** A size that the call changes: `[8 => 4]`. */
const changedSize: Late = late((value, call) => {
  const after = readAnyway(call, value, 4)?.u32(0);
  if (after === undefined || call.kept === undefined) return pointer(value);
  return after === call.kept ? `[${after}]` : `[${call.kept} => ${after}]`;
});

// --- The table -------------------------------------------------------------------------

const pathAt: readonly Argument[] = [arg.directory, arg.path];
const range: readonly Argument[] = [arg.fd, arg.long, arg.long];
/** The lower part is a priority. */
const swapFlags: Show = (value) => {
  const flags = low(value & ~0x7fffn);
  const priority = String(value & 0x7fffn);
  return flags ? `${names.swapFlags.show(flags)}|${priority}` : priority;
};

export const files: Calls = {
  0: call('io_setup', arg.unsigned, late(indirect(8, (at) => pointer(at.u64(0))))),
  1: call('io_destroy', pointer),
  2: call('io_submit', pointer, arg.long, requests),
  3: call(
    'io_cancel',
    pointer,
    struct(64, (at) => `{${requestHeader(at).join(', ')}}`),
    written(32, finishedRequest),
  ),
  4: call('io_getevents', pointer, arg.long, arg.long, finishedRequests, timeLimit).waiting(canWait(4)),
  292: call('io_pgetevents', pointer, arg.long, arg.long, finishedRequests, timeLimit, packedSignalSet)
    .waiting(canWait(4)),

  5: call('setxattr', arg.path, ...newAttribute),
  6: call('lsetxattr', arg.path, ...newAttribute),
  7: call('fsetxattr', arg.fd, ...newAttribute),
  8: getAttribute('getxattr', arg.path),
  9: getAttribute('lgetxattr', arg.path),
  10: getAttribute('fgetxattr', arg.fd),
  11: call('listxattr', arg.path, attributeList, arg.size),
  12: call('llistxattr', arg.path, attributeList, arg.size),
  13: call('flistxattr', arg.fd, attributeList, arg.size),
  14: call('removexattr', arg.path, arg.text),
  15: call('lremovexattr', arg.path, arg.text),
  16: call('fremovexattr', arg.fd, arg.text),
  463: call(
    'setxattrat',
    ...nameAt,
    (value, call) => attributeArguments(call, value, (at) => attributeValue(call, at.u64(0), BigInt(at.u32(8)))),
    arg.size,
  ),
  464: call(
    'getxattrat',
    ...nameAt,
    late((value, call) => {
      const size = call.error ? ALL : call.result;
      return attributeArguments(call, value, (at) => attributeValue(call, at.u64(0), size));
    }),
    arg.size,
  ),
  465: call('listxattrat', arg.directory, arg.path, some(names.xattrAtFlags), attributeList, arg.size),
  466: call('removexattrat', ...nameAt),

  17: call(
    'getcwd',
    late(unlessFailed((value, call) => text(call, value, Number(call.result) - 1))),
    arg.size,
  ),
  18: call('lookup_dcookie', arg.size, bytesRead, arg.size),
  19: call('eventfd2', arg.unsigned, some(names.eventfdFlags)),
  20: call('epoll_create1', some(names.epollFlags)),
  21: call('epoll_ctl', arg.fd, one(names.epollCommands), arg.fd, newEpollEvent),
  22: call('epoll_pwait', arg.fd, epollEvents, arg.int, arg.int, signalSetOf(5), arg.size).waiting(
    ({ args }) => low(args[3]) !== 0,
  ),
  441: call('epoll_pwait2', arg.fd, epollEvents, arg.int, timespecAt, signalSetOf(5), arg.size).waiting(canWait(3)),
  23: call('dup', arg.fd),
  24: call('dup3', arg.fd, arg.fd, descriptorFlags),
  25: callBy('fcntl', ({ args }) => {
    const known = FCNTL_ARGUMENTS[low(args[1])];
    const command = one(names.fcntlCommands);
    return known === null ? [arg.fd, command] : [arg.fd, command, known ?? arg.hex];
  })
    .returns(fcntlResult)
    .waiting(({ args }) => low(args[1]) === F_SETLKW || low(args[1]) === F_OFD_SETLKW),
  26: call('inotify_init1', some(names.inotifyInitFlags)),
  27: call('inotify_add_watch', arg.fd, arg.path, some(names.inotifyFlags)),
  28: call('inotify_rm_watch', arg.fd, arg.int),
  262: call('fanotify_init', fanotifyFlags, flagsOfOpen),
  263: call(
    'fanotify_mark',
    arg.fd,
    some(names.fanotifyMarkFlags),
    someLong(names.fanotifyEvents),
    fanotifyDirectory,
    arg.path,
  ),

  32: call('flock', arg.fd, some(names.flockCommands)).waiting(({ args }) => (args[1] & 4n) === 0n),
  33: callBy('mknodat', ({ args }) => {
    const kind = low(args[2]) & 0o170000;
    const node = (value: bigint) => fileMode(low(value) & 0xffff);
    const isDevice = kind === 0o020000 || kind === 0o060000;
    return [...pathAt, node, ...(isDevice ? [(value: bigint) => device(BigInt(low(value)))] : [])];
  }),
  34: call('mkdirat', ...pathAt, mode),
  35: call('unlinkat', ...pathAt, some(names.atFlags)),
  36: call('symlinkat', arg.path, ...pathAt),
  37: call('linkat', ...pathAt, ...pathAt, some(names.atFlags)),
  38: call('renameat', ...pathAt, ...pathAt),
  276: call('renameat2', ...pathAt, ...pathAt, some(names.renameFlags)),

  39: call('umount2', arg.path, some(names.unmountFlags)),
  40: callBy('mount', mount),
  41: call('pivot_root', arg.path, arg.path),
  43: call('statfs', arg.path, late(fileSystem)),
  44: call('fstatfs', arg.fd, late(fileSystem)),
  60: callBy('quotactl', ({ args: [command] }) => [quotaCommand, arg.path, ...quotaArguments(command)]),
  443: callBy('quotactl_fd', ({ args: [, command] }) => [arg.fd, quotaCommand, ...quotaArguments(command)]),
  224: call('swapon', arg.path, swapFlags),
  225: call('swapoff', arg.path),
  428: call('open_tree', ...pathAt, some(names.openTreeFlags)),
  467: call('open_tree_attr', ...pathAt, some(names.openTreeFlags), mountAttributes(4), arg.size),
  442: call('mount_setattr', ...pathAt, some(names.mountSetattrFlags), mountAttributes(4), arg.size),
  429: call('move_mount', ...pathAt, ...pathAt, some(names.moveMountFlags)),
  430: call('fsopen', arg.text, some(names.fsopenFlags)),
  431: callBy('fsconfig', fsconfig),
  432: call('fsmount', arg.fd, some(names.fsmountFlags), some(names.fsmountAttributes)),
  433: call('fspick', ...pathAt, some(names.fspickFlags)),
  457: call('statmount', mountRequest(false), mountStatus, arg.size, some(names.statmountFlags)),
  458: call('listmount', mountRequest(true), listed, arg.size, some(names.listmountFlags)),
  470: call('listns', namespaceRequest, listed, arg.size, arg.hex32),

  45: call('truncate', arg.path, arg.size),
  46: call('ftruncate', arg.fd, arg.size),
  47: call('fallocate', arg.fd, some(names.allocateFlags), arg.long, arg.long),
  48: call('faccessat', ...pathAt, some(names.accessKinds)),
  439: call('faccessat2', ...pathAt, some(names.accessKinds), some(names.faccessatFlags)),
  49: call('chdir', arg.path),
  50: call('fchdir', arg.fd),
  51: call('chroot', arg.path),
  52: call('fchmod', arg.fd, mode),
  53: call('fchmodat', ...pathAt, mode),
  452: call('fchmodat2', ...pathAt, mode, some(names.fchmodatFlags)),
  54: call('fchownat', ...pathAt, arg.id, arg.id, some(names.atFlags)),
  55: call('fchown', arg.fd, arg.id, arg.id),
  56: callBy('openat', ({ args }) => [...pathAt, flagsOfOpen, ...(createsFile(low(args[2])) ? [mode] : [])]),
  437: call('openat2', ...pathAt, openHow, arg.size),
  57: call('close', arg.fd),
  436: call('close_range', arg.unsigned, arg.unsigned, some(names.closeRangeFlags)),
  58: call('vhangup'),
  59: call('pipe2', written(8, (at) => `[${at.i32(0)}, ${at.i32(4)}]`), descriptorFlags),
  61: call('getdents64', arg.fd, late(directoryEntries), arg.unsigned),
  62: call('lseek', arg.fd, arg.long, one(names.whence)),

  63: call('read', arg.fd, bytesRead, arg.size).waiting(),
  64: call('write', arg.fd, bytesOf(2), arg.size).waiting(),
  65: call('readv', arg.fd, vectorRead(2), arg.size).waiting(),
  66: call('writev', arg.fd, vectorToWrite(2), arg.size).waiting(),
  67: call('pread64', arg.fd, bytesRead, arg.size, arg.long),
  68: call('pwrite64', arg.fd, bytesOf(2), arg.size, arg.long),
  69: call('preadv', arg.fd, vectorRead(2), arg.size, arg.long),
  70: call('pwritev', arg.fd, vectorToWrite(2), arg.size, arg.long),
  // The fifth argument is the upper half of the position on other processors.
  286: call('preadv2', arg.fd, vectorRead(2), arg.size, arg.long, () => null, some(names.readWriteFlags)),
  287: call('pwritev2', arg.fd, vectorToWrite(2), arg.size, arg.long, () => null, some(names.readWriteFlags)),
  71: callBy('sendfile', sendFile).waiting(),
  75: call('vmsplice', arg.fd, vectorToWrite(2), arg.size, some(names.spliceFlags)).waiting(),
  76: call('splice', arg.fd, position, arg.fd, position, arg.size, some(names.spliceFlags)).waiting(),
  77: call('tee', arg.fd, arg.fd, arg.size, some(names.spliceFlags)).waiting(),
  285: call('copy_file_range', arg.fd, position, arg.fd, position, arg.size, arg.unsigned).waiting(),

  72: call(
    'pselect6',
    arg.int,
    filesToWaitFor,
    filesToWaitFor,
    filesToWaitFor,
    timespecAt,
    packedSignalSet,
  )
    .returns(selectResult)
    .waiting(canWait(4)),
  73: call('ppoll', pollList, arg.unsigned, timespecAt, signalSetOf(4), arg.size)
    .returns(pollResult)
    .waiting(canWait(2)),

  78: call('readlinkat', ...pathAt, bytesRead, arg.size),
  79: call('newfstatat', ...pathAt, late(stat), some(names.atFlags)),
  80: call('fstat', arg.fd, late(stat)),
  291: call('statx', ...pathAt, statxFlags, some(names.statxMasks), late(statx)),
  468: call('file_getattr', ...pathAt, late(fileAttributes(true)), arg.size, some(names.fileAttributeFlags)),
  469: call('file_setattr', ...pathAt, fileAttributes(false), arg.size, some(names.fileAttributeFlags)),
  88: call('utimensat', ...pathAt, newTimes, some(names.atFlags)),

  81: call('sync').waiting(),
  82: call('fsync', arg.fd).waiting(),
  83: call('fdatasync', arg.fd).waiting(),
  267: call('syncfs', arg.fd).waiting(),
  84: call('sync_file_range', ...range, some(names.syncFlags)),
  213: call('readahead', arg.fd, arg.long, arg.size),
  223: call('fadvise64', arg.fd, arg.long, arg.size, one(names.fileAdvice)),
  451: call(
    'cachestat',
    arg.fd,
    struct(16, (at) => `{off=${hex(at.u64(0))}, len=${at.u64(8)}}`),
    written(40, (at) => {
      const fields = ['nr_cache', 'nr_dirty', 'nr_writeback', 'nr_evicted', 'nr_recently_evicted'];
      return `{${fields.map((name, index) => `${name}=${at.u64(8 * index)}`).join(', ')}}`;
    }),
    arg.hex32,
  ),
  264: call(
    'name_to_handle_at',
    ...pathAt,
    newHandle,
    (value, call) => (call.kept === undefined ? pointer(value) : mountNumber(value, call)),
    some(names.handleFlags),
  ).keeping(sizeBefore(2)),
  265: call('open_by_handle_at', arg.fd, handle, flagsOfOpen),

  444: call('landlock_create_ruleset', ruleset, arg.size, some(names.rulesetFlags)),
  445: callBy('landlock_add_rule', rule),
  446: call('landlock_restrict_self', arg.fd, arg.hex32),
  459: call(
    'lsm_get_self_attr',
    one(names.securityAttributes),
    late(currentContexts, wantedContext),
    changedSize,
    some(names.securityFlags),
  ).keeping(sizeBefore(2)),
  460: call(
    'lsm_set_self_attr',
    one(names.securityAttributes),
    struct(CONTEXT, (at, call) => securityContext(at, low(call.args[2]), call)),
    arg.unsigned,
    arg.hex32,
  ),
  461: call('lsm_list_modules', moduleList, changedSize, arg.hex32).keeping(sizeBefore(1)),
};
