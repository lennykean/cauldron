// The Linux call `ioctl`, for strace.ts: what programs do with a terminal, a network
// interface or another device. The command says what the last argument is.

import {
  arg,
  array,
  callBy,
  hex,
  indirect,
  late,
  list,
  low,
  macAddress,
  pointer,
  quoteField,
  readAnyway,
  readStruct,
  struct,
  text,
  buffer,
  type Argument,
  type Call,
  type Calls,
  type Names,
  type Show,
  type Struct,
} from './strace-print.ts';
import * as names from './strace-names.ts';
import { socketAddress } from './strace-structures.ts';

/** A number that the argument points at. */
const intAt = indirect(4, (at) => String(at.i32(0)));
const unsignedAt = indirect(4, (at) => String(at.u32(0)));
const longAt = indirect(8, (at) => String(at.u64(0)));
const shortAt = indirect(2, (at) => String(at.u16(0)));

const constant =
  (constants: Names): Show =>
  (value) =>
    constants.show(value);

// --- Terminals ---------------------------------------------------------------------------

/** Parts of the output flags that are a number each. */
const DELAYS: readonly [mask: number, constants: Names][] = [
  [0x100, names.newlineDelays],
  [0x600, names.returnDelays],
  [0x1800, names.tabDelays],
  [0x2000, names.backspaceDelays],
  [0x4000, names.verticalTabDelays],
  [0x8000, names.formFeedDelays],
];

function outputFlags(value: number): string {
  const delays = DELAYS.map(([mask, constants]) => constants.show(value & mask));
  const rest = (value & ~0xff00) >>> 0;
  return [...delays, names.outputFlags.show(rest)].join('|');
}

const SPEED = 0x100f;
const INPUT_SPEED_SHIFT = 16;

function controlFlags(value: number): string {
  const inputSpeed = (value >>> INPUT_SPEED_SHIFT) & SPEED;
  const parts = [names.speeds.show(value & SPEED)];
  if (inputSpeed) parts.push(`${names.speeds.show(inputSpeed)}<<IBSHIFT`);
  parts.push(names.characterSizes.show(value & 0x30));
  parts.push(names.controlFlags.show((value & ~(SPEED | (SPEED << INPUT_SPEED_SHIFT) | 0x30)) >>> 0));
  return parts.join('|');
}

/** `struct termios`, or the longer `struct termios2` that also has the speeds as numbers. */
const terminal = (size: 36 | 44): Show =>
  struct(size, (at, call) => {
    const modes = [
      `c_iflag=${names.inputFlags.show(at.u32(0))}`,
      `c_oflag=${outputFlags(at.u32(4))}`,
      `c_cflag=${controlFlags(at.u32(8))}`,
      `c_lflag=${names.localFlags.show(at.u32(12))}`,
    ].join(', ');
    if (!call.verbose) return `{${modes}, ...}`;
    const characters = Array.from(
      at.bytes(17, 19),
      (byte, index) => `[${names.controlCharacters.find(index) ?? index}]=${hex(byte)}`,
    );
    const line = `c_line=${names.lineDisciplines.show(at.u8(16))}, c_cc=[${characters.join(', ')}]`;
    const speeds = size === 44 ? `, c_ispeed=${at.u32(36)}, c_ospeed=${at.u32(40)}` : '';
    return `{${modes}, ${line}${speeds}}`;
  });

const windowSize: Show = struct(8, (at) => {
  const fields = ['ws_row', 'ws_col', 'ws_xpixel', 'ws_ypixel'];
  return `{${fields.map((name, index) => `${name}=${at.u16(2 * index)}`).join(', ')}}`;
});

const modemLines: Show = indirect(4, (at) => names.modemLines.show(at.u32(0)));

// --- Network interfaces --------------------------------------------------------------------

/** `struct ifreq`: the name of an interface, and one value. */
const REQUEST = 40;

const nameAt = (at: Struct, offset = 0): string => quoteField(at.bytes(offset, 16));
const address = (field: string) => (at: Struct) => `${field}=${socketAddress(at.part(16, 16))}`;
const integer = (field: string) => (at: Struct) => `${field}=${at.i32(16)}`;
const nameField = (field: string) => (at: Struct) => `${field}=${nameAt(at, 16)}`;

/** How many bytes an address has, by the kind of hardware: Ethernet, loopback and tunnels. */
const ADDRESS_LENGTHS: Readonly<Record<number, number>> = { 1: 6, 772: 6, 768: 4, 776: 4, 778: 4 };
const LONGEST_ADDRESS = 14;

function hardware(at: Struct): string {
  const type = at.u16(16);
  const bytes = at.bytes(18, ADDRESS_LENGTHS[type] ?? LONGEST_ADDRESS);
  return `ifr_hwaddr={sa_family=${names.hardwareTypes.show(type)}, sa_data=${macAddress(bytes)}}`;
}

const memoryMap = (at: Struct): string => {
  const map = [
    `mem_start=${hex(at.u64(16))}`,
    `mem_end=${hex(at.u64(24))}`,
    `base_addr=${hex(at.u16(32))}`,
    `irq=${hex(at.u8(34))}`,
    `dma=${hex(at.u8(35))}`,
    `port=${hex(at.u8(36))}`,
  ];
  return `ifr_map={${map.join(', ')}}`;
};

/** What there is to know about an interface. There is a command to read and one to set each of them. */
const INTERFACE_VALUES: Readonly<Record<string, (at: Struct) => string>> = {
  ADDR: address('ifr_addr'),
  DSTADDR: address('ifr_dstaddr'),
  BRDADDR: address('ifr_broadaddr'),
  NETMASK: address('ifr_netmask'),
  HWADDR: hardware,
  FLAGS: (at) => `ifr_flags=${names.interfaceFlags.show(at.u16(16))}`,
  METRIC: integer('ifr_metric'),
  MTU: integer('ifr_mtu'),
  TXQLEN: integer('ifr_qlen'),
  SLAVE: nameField('ifr_slave'),
  MAP: memoryMap,
};

const readRequest = (value: (at: Struct) => string, given: (at: Struct) => string): Argument =>
  late(
    (start, call) => {
      if (!readAnyway(call, start, REQUEST)) return '';
      const at = readStruct(call, start, REQUEST);
      return at ? `, ${value(at)}}` : '}';
    },
    (start, call) => {
      const at = readAnyway(call, start, REQUEST);
      return at ? `{${given(at)}` : pointer(start);
    },
  );

const givenName = (at: Struct): string => `ifr_name=${nameAt(at)}`;
const setRequest = (value: (at: Struct) => string): Show =>
  struct(REQUEST, (at) => `{${givenName(at)}, ${value(at)}}`);

const interfaces: Record<string, Argument> = {
  SIOCGIFINDEX: readRequest(integer('ifr_ifindex'), givenName),
  SIOCGIFNAME: readRequest(givenName, integer('ifr_ifindex')),
  SIOCSIFNAME: setRequest(nameField('ifr_newname')),
  SIOCSIFHWBROADCAST: setRequest(hardware),
  SIOCADDMULTI: setRequest(hardware),
  SIOCDELMULTI: setRequest(hardware),
};
for (const [name, value] of Object.entries(INTERFACE_VALUES)) {
  interfaces[`SIOCGIF${name}`] = readRequest(value, givenName);
  interfaces[`SIOCSIF${name}`] = setRequest(value);
}

interface Configuration {
  length: number;
  buffer: bigint;
}

function readConfiguration(call: Call): Configuration | undefined {
  const at = readAnyway(call, call.args[2], 16);
  return at ? { length: at.i32(0), buffer: at.u64(8) } : undefined;
}

function configurationLength(length: number): string {
  const isWhole = length > 0 && length % REQUEST === 0;
  return `${length}${isWhole ? ` /* ${length / REQUEST} * sizeof(struct ifreq) */` : ''}`;
}

/** The addresses of all interfaces. Without a buffer, only how long it has to be. */
const configuration: Argument = late(
  (start, call) => {
    const before = call.kept as Configuration | undefined;
    if (!before) return '';
    const after = readConfiguration(call) ?? before;
    const change = after.length === before.length ? '' : ` => ${configurationLength(after.length)}`;
    const length = before.buffer ? change : configurationLength(after.length);
    if (!before.buffer || call.error) return `${length}, ifc_buf=${pointer(before.buffer)}}`;
    const show = (at: Struct) => `{${givenName(at)}, ifr_addr=${socketAddress(at.part(16, 16))}}`;
    return `${length}, ifc_buf=${array(call, after.buffer, Math.trunc(after.length / REQUEST), REQUEST, show)}}`;
  },
  (start, call) => {
    const before = call.kept as Configuration | undefined;
    if (!before) return pointer(start);
    return `{ifc_len=${before.buffer ? configurationLength(before.length) : ''}`;
  },
);

// --- Files -----------------------------------------------------------------------------------

const inodeFlags: Show = indirect(4, (at) => names.inodeFlags.show(at.u32(0)));

const extendedFlags = (isGet: boolean): Show =>
  struct(28, (at) => {
    const extents = isGet ? `, fsx_nextents=${at.u32(8)}` : '';
    const start = `fsx_xflags=${names.extendedFileFlags.show(at.u32(0))}, fsx_extsize=${at.u32(4)}${extents}`;
    return `{${start}, fsx_projid=${hex(at.u32(12))}, fsx_cowextsize=${at.u32(16)}}`;
  });

const cloneRange: Show = struct(32, (at) => {
  const place = `src_offset=${at.u64(8)}, src_length=${at.u64(16)}, dest_offset=${at.u64(24)}`;
  return `{src_fd=${at.i64(0)}, ${place}}`;
});

/** Where the parts of a file are on the disk. */
const extents: Argument = late(
  (start, call) => {
    if (call.error || !readAnyway(call, start, 32)) return '';
    const at = readAnyway(call, start, 32)!;
    const flags = `fm_flags=${names.extentMapFlags.show(at.u32(16))}`;
    return ` => {${flags}, fm_mapped_extents=${at.u32(20)}, ...}`;
  },
  struct(32, (at) => {
    const flags = `fm_flags=${names.extentMapFlags.show(at.u32(16))}`;
    return `{fm_start=${at.u64(0)}, fm_length=${at.u64(8)}, ${flags}, fm_extent_count=${at.u32(24)}}`;
  }),
);

const randomBytes: Show = struct(8, (at, call) => {
  const bytes = buffer(call, at.address + 8n, BigInt(at.i32(4)));
  return `{entropy_count=${at.i32(0)}, buf_size=${at.i32(4)}, buf=${bytes}}`;
});

// --- The table ---------------------------------------------------------------------------------

const same = (commands: string, argument: Argument | null): Record<string, Argument | null> =>
  Object.fromEntries(Object.keys(list(commands)).map((command) => [command, argument]));

/** The last argument by command. It is null if the command has none. The others only show a number. */
const ioctlArguments: Readonly<Record<string, Argument | null>> = {
  ...interfaces,
  ...same(
    `TIOCSBRK TIOCCBRK TIOCCONS TIOCNOTTY TIOCEXCL TIOCNXCL TIOCVHANGUP TIOCSSERIAL FIOCLEX FIONCLEX FIFREEZE FITHAW
    BLKRRPART BLKFLSBUF BLKTRACESTART BLKTRACESTOP BLKTRACETEARDOWN RNDZAPENTCNT RNDCLEARPOOL RNDRESEEDCRNG
    LOOP_CLR_FD LOOP_SET_CAPACITY LOOP_CTL_GET_FREE NS_GET_USERNS NS_GET_PARENT NS_GET_NSTYPE
    KDENABIO KDDISABIO KDMAPDISP KDUNMAPDISP PIO_FONTRESET WDIOC_KEEPALIVE RTC_VL_CLR
    RTC_AIE_ON RTC_AIE_OFF RTC_UIE_ON RTC_UIE_OFF RTC_PIE_ON RTC_PIE_OFF RTC_WIE_ON RTC_WIE_OFF`,
    null,
  ),
  ...same('LOOP_CTL_ADD LOOP_CTL_REMOVE NS_GET_PID_FROM_PIDNS NS_GET_TGID_FROM_PIDNS', arg.int),
  ...same('NS_GET_PID_IN_PIDNS NS_GET_TGID_IN_PIDNS TCSBRK TCSBRKP TIOCSCTTY INOTIFY_IOC_SETNEXTWD', arg.int),
  ...same('LOOP_SET_FD LOOP_CHANGE_FD PERF_EVENT_IOC_SET_BPF', arg.fd),
  ...same('LOOP_SET_DIRECT_IO LOOP_SET_BLOCK_SIZE BLKRASET BLKFRASET KDSIGACCEPT', arg.size),
  ...same('RTC_IRQP_SET RTC_EPOCH_SET', arg.size),
  ...same('BLKROSET BLKBSZSET WDIOC_SETTIMEOUT WDIOC_SETPRETIMEOUT', intAt),

  TCGETS: late(terminal(36)),
  TCSETS: terminal(36),
  TCSETSW: terminal(36),
  TCSETSF: terminal(36),
  TIOCGLCKTRMIOS: late(terminal(36)),
  TIOCSLCKTRMIOS: terminal(36),
  TCGETS2: late(terminal(44)),
  TCSETS2: terminal(44),
  TCSETSW2: terminal(44),
  TCSETSF2: terminal(44),
  TIOCGWINSZ: late(windowSize),
  TIOCSWINSZ: windowSize,
  TCXONC: constant(names.flowActions),
  TCFLSH: constant(names.flushQueues),
  TIOCMGET: late(modemLines),
  TIOCMBIS: modemLines,
  TIOCMBIC: modemLines,
  TIOCMSET: modemLines,
  TIOCGPGRP: late(intAt),
  TIOCSPGRP: intAt,
  TIOCGSID: late(intAt),
  TIOCGETD: late(intAt),
  TIOCSETD: intAt,
  TIOCGSOFTCAR: late(intAt),
  TIOCSSOFTCAR: intAt,
  TIOCGPTN: late(intAt),
  TIOCSPTLCK: intAt,
  TIOCGDEV: late(intAt),
  TIOCGEXCL: late(intAt),
  TIOCOUTQ: late(intAt),
  TIOCPKT: intAt,
  TIOCSTI: (value, call) => buffer(call, value, 1),

  FIONREAD: late(intAt),
  FIONBIO: intAt,
  FIOASYNC: intAt,
  FIOGETOWN: late(intAt),
  FIOSETOWN: intAt,
  SIOCGPGRP: late(intAt),
  SIOCSPGRP: intAt,
  SIOCATMARK: late(intAt),
  SIOCOUTQNSD: late(intAt),
  SIOCGIFCONF: configuration,
  SIOCBRADDBR: (value, call) => text(call, value, 16),
  SIOCBRDELBR: (value, call) => text(call, value, 16),
  SIOCBRADDIF: struct(REQUEST, (at) => `{${integer('ifr_ifindex')(at)}}`),
  SIOCBRDELIF: struct(REQUEST, (at) => `{${integer('ifr_ifindex')(at)}}`),

  FS_IOC_GETFLAGS: late(inodeFlags),
  FS_IOC_SETFLAGS: inodeFlags,
  FS_IOC_FSGETXATTR: late(extendedFlags(true)),
  FS_IOC_FSSETXATTR: extendedFlags(false),
  FS_IOC_FIEMAP: extents,
  FS_IOC_GETFSLABEL: late(struct(256, (at) => quoteField(at.all()))),
  FS_IOC_SETFSLABEL: struct(256, (at) => quoteField(at.all())),
  'BTRFS_IOC_CLONE or FICLONE': arg.int,
  'BTRFS_IOC_CLONE_RANGE or FICLONERANGE': cloneRange,

  BLKGETSIZE: late(longAt),
  BLKGETSIZE64: late(longAt),
  BLKGETDISKSEQ: late(longAt),
  BLKSSZGET: late(intAt),
  BLKBSZGET: late(intAt),
  BLKROGET: late(intAt),
  BLKALIGNOFF: late(intAt),
  BLKPBSZGET: late(unsignedAt),
  BLKIOMIN: late(unsignedAt),
  BLKIOOPT: late(unsignedAt),
  BLKDISCARDZEROES: late(unsignedAt),
  BLKSECTGET: late(shortAt),
  BLKROTATIONAL: late(shortAt),

  RNDGETENTCNT: late(intAt),
  RNDADDTOENTCNT: intAt,
  RNDADDENTROPY: randomBytes,
  NS_GET_OWNER_UID: late(intAt),
  PERF_EVENT_IOC_SET_FILTER: arg.text,
};

/** `_IOC(_IOC_READ, 0x54, 0x99, 0x4)` for a command without a name. */
function commandNumber(value: number): string {
  const direction = names.ioctlDirections.show(value >>> 30);
  return `_IOC(${direction}, ${hex((value >>> 8) & 0xff)}, ${hex(value & 0xff)}, ${hex((value >>> 16) & 0x3fff)})`;
}

const command: Show = (value) => names.ioctls.find(low(value)) ?? commandNumber(low(value));

export const ioctl: Calls = {
  29: callBy('ioctl', ({ args }) => {
    const known = ioctlArguments[names.ioctls.find(low(args[1])) ?? ''];
    return known === null ? [arg.fd, command] : [arg.fd, command, known ?? arg.hex];
  }).keeping((call) => {
    const isConfiguration = names.ioctls.find(low(call.args[1])) === 'SIOCGIFCONF';
    return isConfiguration ? readConfiguration(call) : undefined;
  }),
};
