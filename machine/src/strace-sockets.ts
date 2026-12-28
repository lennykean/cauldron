// The Linux calls for sockets, for strace.ts.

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
  localArray,
  low,
  macAddress,
  one,
  pointer,
  quote,
  quoteHex,
  readAnyway,
  some,
  struct,
  written,
  type Argument,
  type Call,
  type Calls,
  type Names,
  type Show,
  type Struct,
} from './strace-print.ts';
import { ERRORS } from './strace-errors.ts';
import * as names from './strace-names.ts';
import { netlinkMessages } from './strace-netlink.ts';
import {
  ALL,
  filterProgram,
  internetField,
  readSocketAddress,
  socketAddress,
  socketAddressAt,
  timespec,
  timespecAt,
  timeval,
  vector,
} from './strace-structures.ts';

const AF_INET = 2n;
const AF_INET6 = 10n;
const AF_NETLINK = 16;
const AF_PACKET = 17n;

// --- Opening ---------------------------------------------------------------------------

/** The lowest four bits are the type, the others are flags. */
const socketType: Show = (value) => {
  const all = low(value);
  const name = names.socketTypes.find(all & 15);
  if (!name) return names.socketFlags.show(all);
  const flags = (all & ~15) >>> 0;
  return flags ? `${name}|${names.socketFlags.show(flags)}` : name;
};

function protocol(family: bigint): Show {
  if (family === AF_INET || family === AF_INET6) return one(names.inetProtocols);
  if (family === BigInt(AF_NETLINK)) return one(names.netlinkProtocols);
  if (family !== AF_PACKET) return arg.size;
  return (value) => {
    const number = Number(value & 0xffffn);
    return `htons(${names.ethernetProtocols.show(((number & 0xff) << 8) | (number >> 8))})`;
  };
}

// --- Addresses ---------------------------------------------------------------------------

const addressOf =
  (length: number): Show =>
  (value, call) =>
    socketAddressAt(call, value, int(call.args[length]));

/** The space for an address, which the call replaces with the length of the address. */
const lengthBefore =
  (address: number, length: number) =>
  ({ args, memory }: Call): number | undefined =>
    args[address] && args[length] ? memory.read(args[length], 4)?.i32(0) : undefined;

const lengthAfter = (call: Call, index: number): number | undefined =>
  readAnyway(call, call.args[index], 4)?.i32(0);

/** An address and its length, which the call fills in. `kept` is the length before the call. */
const filledIn = (length: number): Argument[] => [
  late((address, call) => {
    const after = lengthAfter(call, length);
    const before = call.kept as number;
    if (call.error || after === undefined) return pointer(address);
    return socketAddressAt(call, address, Math.min(before, after));
  }),
  late((_, call) => changedLength(call.kept as number, call.error ? undefined : lengthAfter(call, length))),
];

/** `[128 => 16]` */
const changedLength = (before: number, after = before): string =>
  after === before ? `[${before}]` : `[${before} => ${after}]`;

/** For `accept` and the like. */
const nameCall = (name: string, ...rest: Argument[]) =>
  callBy(name, ({ kept }) => [
    arg.fd,
    ...(kept === undefined ? [arg.pointer, arg.pointer] : filledIn(2)),
    ...rest,
  ]).keeping(lengthBefore(1, 2));

// --- Data --------------------------------------------------------------------------------

/** What `sendto` or `recvfrom` moves. For netlink, this is a list of messages. */
function data(call: Call, address: bigint, length: bigint): string {
  const known = call.netlinkProtocol(int(call.args[0]));
  const isNetlink = known !== undefined || call.memory.read(call.args[4], 2)?.u16(0) === AF_NETLINK;
  return isNetlink && address ? netlinkMessages(call, address, length, known) : buffer(call, address, length);
}

const received: Argument = late((address, call) => {
  if (call.error) return pointer(address);
  return data(call, address, call.result < call.args[2] ? call.result : call.args[2]);
});

// --- Messages with several parts ---------------------------------------------------------

const CONTROL_HEADER = 16;
/** The kernel does not take more than this at once. */
const MOST_CONTROL = 128 * 1024;

const uint32s = (at: Struct, call: Call): string =>
  localArray(call, Array.from({ length: at.size >> 2 }, (_, index) => String(at.u32(4 * index))));

const hexBytes = (at: Struct, call: Call): string => localArray(call, Array.from(at.all(), hex));

/** The times of a packet. What is not as long as expected is shown as bytes. */
const packetTime = (size: number, show: (at: Struct) => string) => (at: Struct) =>
  at.size < size ? quoteHex(at.all()) : show(at);

const threeTimes = (at: Struct): string => `[${timespec(at)}, ${timespec(at, 16)}, ${timespec(at, 32)}]`;

const receivedError = (at: Struct): string => {
  const fields = [`ee_errno=${at.u32(0)}`, `ee_origin=${at.u8(4)}`, `ee_type=${at.u8(5)}`, `ee_code=${at.u8(6)}`];
  fields.push(`ee_info=${at.u32(8)}`, `ee_data=${at.u32(12)}`, `offender=${socketAddress(at.part(16, 16))}`);
  return `{${fields.join(', ')}}`;
};

/** What comes along with a message, by its type. `size` is the smallest size that makes sense. */
const controlData: Readonly<Record<string, { size: number; show: (at: Struct, call: Call) => string }>> = {
  SCM_RIGHTS: {
    size: 4,
    show: (at, call) => {
      return localArray(call, Array.from({ length: at.size >> 2 }, (_, index) => String(at.i32(4 * index))));
    },
  },
  SCM_CREDENTIALS: { size: 12, show: (at) => credentials(at) },
  SCM_SECURITY: { size: 1, show: (at) => quote(at.all()) },
  SCM_PIDFD: { size: 4, show: (at) => String(at.i32(0)) },
  SO_TIMESTAMP_OLD: { size: 1, show: packetTime(16, timeval) },
  SO_TIMESTAMP_NEW: { size: 1, show: packetTime(16, timeval) },
  SO_TIMESTAMPNS_OLD: { size: 1, show: packetTime(16, timespec) },
  SO_TIMESTAMPNS_NEW: { size: 1, show: packetTime(16, timespec) },
  SO_TIMESTAMPING_OLD: { size: 1, show: packetTime(48, threeTimes) },
  SO_TIMESTAMPING_NEW: { size: 1, show: packetTime(48, threeTimes) },
  IP_PKTINFO: {
    size: 12,
    show: (at) => {
      const addresses = [internetField('ipi_spec_dst', at.bytes(4, 4)), internetField('ipi_addr', at.bytes(8, 4))];
      return `{ipi_ifindex=${at.u32(0)}, ${addresses.join(', ')}}`;
    },
  },
  IP_TTL: { size: 4, show: uint32s },
  IP_CHECKSUM: { size: 4, show: uint32s },
  IP_TOS: { size: 1, show: hexBytes },
  IP_RECVOPTS: { size: 1, show: hexBytes },
  IP_RETOPTS: { size: 1, show: hexBytes },
  IP_RECVERR: { size: 32, show: receivedError },
  IP_ORIGDSTADDR: { size: 16, show: (at) => socketAddress(at.part(0, Math.min(at.size, 128))) },
  IP_PROTOCOL: { size: 4, show: (at) => `[${names.inetProtocols.show(at.u32(0))}]` },
};

const SOL_IP = 0;
const SOL_SOCKET = 1;

function controlMessage(at: Struct, call: Call): string {
  const level = at.i32(8);
  const type = at.u32(12);
  const types = level === SOL_SOCKET ? names.controlTypes : level === SOL_IP ? names.ipControlTypes : undefined;
  const fields = [`cmsg_len=${at.u64(0)}`, `cmsg_level=${names.levels.show(level >>> 0)}`];
  fields.push(`cmsg_type=${types ? types.show(type) : hex(type)}`);
  const content = at.part(CONTROL_HEADER, at.size - CONTROL_HEADER);
  const known = controlData[types?.find(type) ?? ''];
  if (known && content.size >= known.size) fields.push(`cmsg_data=${known.show(content, call)}`);
  else if (content.size) fields.push(`cmsg_data=${quoteHex(content.all())}`);
  return `{${fields.join(', ')}}`;
}

/** The messages are one after the other, and each begins at a multiple of 8. */
function controlMessages(call: Call, start: bigint, length: bigint): string {
  const size = length > BigInt(MOST_CONTROL) ? MOST_CONTROL : Number(length);
  const all = size < CONTROL_HEADER ? null : call.memory.read(start, size);
  if (!all) return pointer(start);
  const items: string[] = [];
  let at = 0;
  while (size - at >= CONTROL_HEADER) {
    const said = all.u64(at);
    const used = said > BigInt(size - at) ? size - at : Number(said);
    items.push(controlMessage(all.part(at, Math.max(used, CONTROL_HEADER)), call));
    // A length that cannot be right ends the list.
    at += used < CONTROL_HEADER ? CONTROL_HEADER : Math.min((used + 7) & ~7, size - at);
    if (used < CONTROL_HEADER) break;
  }
  if (at < size) items.push(`... /* ${pointer(start + BigInt(at))} */`);
  else if (BigInt(size) < length) items.push('...');
  return `[${items.join(', ')}]`;
}

const HEADER = 56;

/**
 * `struct msghdr`. `length` is how many bytes were sent or received. `nameLength` is the
 * space for an address before the call, if the call fills it in.
 */
function messageHeader(call: Call, at: Struct, length: bigint, nameLength?: number): string {
  const size = at.i32(8);
  const name = readSocketAddress(call, at.u64(0), nameLength === undefined ? size : Math.min(size, nameLength));
  const known = call.netlinkProtocol(int(call.args[0]));
  const isNetlink = name ? name.u16(0) === AF_NETLINK : known !== undefined;
  const show = (address: bigint, count: bigint) =>
    isNetlink && address ? netlinkMessages(call, address, count, known) : buffer(call, address, count);
  const change = nameLength === undefined || nameLength === size ? '' : `${nameLength} => `;
  const fields = [
    `msg_name=${name ? socketAddress(name) : pointer(at.u64(0))}`,
    `msg_namelen=${change}${size}`,
    `msg_iov=${vector(call, at.u64(16), at.u64(24), length, show)}`,
    `msg_iovlen=${at.u64(24)}`,
  ];
  if (at.u64(40)) fields.push(`msg_control=${controlMessages(call, at.u64(32), at.u64(40))}`);
  fields.push(`msg_controllen=${at.u64(40)}`, `msg_flags=${names.messageOptions.show(at.u32(48))}`);
  return `{${fields.join(', ')}}`;
}

const receivedMessage: Argument = late((address, call) => {
  const before = call.kept as number;
  if (call.error) return `{msg_namelen=${before}}`;
  const at = readAnyway(call, address, HEADER);
  return at ? messageHeader(call, at, call.result, before) : pointer(address);
});

const HEADER_AND_LENGTH = 64;

/** Several messages, of which the first ones have been sent. */
const sentMessages: Argument = late((address, call) => {
  const show = (at: Struct, index: number) => {
    const length = !call.error && index < call.result ? `, msg_len=${at.u32(HEADER)}` : '';
    return `{msg_hdr=${messageHeader(call, at, ALL)}${length}}`;
  };
  return array(call, address, low(call.args[2]), HEADER_AND_LENGTH, show, readAnyway);
});

/** What `recvmmsg` changes, from before the call. */
interface MessagesBefore {
  nameLengths: number[];
  timeout: string;
}

/** The kernel does not take more messages at once. */
const MOST_MESSAGES = 1024;

function messagesBefore(call: Call): MessagesBefore {
  const [, start, count, , timeout] = call.args;
  const nameLengths: number[] = [];
  for (let index = 0; index < Math.min(low(count), MOST_MESSAGES); index++) {
    const at = call.memory.read(start + BigInt(HEADER_AND_LENGTH * index), HEADER_AND_LENGTH);
    if (!at) break;
    nameLengths.push(at.i32(8));
  }
  return { nameLengths, timeout: timespecAt(timeout, call)! };
}

const receivedMessages: Argument = late((address, call) => {
  if (call.error) return pointer(address);
  const { nameLengths } = call.kept as MessagesBefore;
  return array(call, address, Number(call.result), HEADER_AND_LENGTH, (at, index) => {
    const length = at.u32(HEADER);
    return `{msg_hdr=${messageHeader(call, at, BigInt(length), nameLengths[index])}, msg_len=${length}}`;
  });
});

// --- Options -------------------------------------------------------------------------------

/** The options of each level: those that can be read and written, and the others. */
const optionsOf: Readonly<Record<number, { all: Names; get?: Names; set?: Names }>> = {
  [SOL_IP]: { all: names.ipOptions, get: names.getIpOptions, set: names.setIpOptions },
  [SOL_SOCKET]: { all: names.socketOptions, get: names.getSocketOptions, set: names.setSocketOptions },
  6: { all: names.tcpOptions },
  17: { all: names.udpOptions },
  40: { all: names.vsockOptions },
  41: { all: names.ipv6Options, get: names.getIpv6Options, set: names.setIpv6Options },
  255: { all: names.rawOptions },
  263: { all: names.packetOptions },
  270: { all: names.netlinkOptions },
  279: { all: names.algOptions },
  282: { all: names.tlsOptions },
};

function optionName({ args }: Call, direction: 'get' | 'set'): string | undefined {
  const options = optionsOf[low(args[1])];
  return options?.all.find(low(args[2])) ?? options?.[direction]?.find(low(args[2]));
}

const option =
  (direction: 'get' | 'set'): Show =>
  (value, call) =>
    optionName(call, direction) ?? optionsOf[low(call.args[1])]?.all.show(low(value)) ?? String(low(value));

/** Prints the value of an option that has some length. */
type Value = (address: bigint, call: Call, length: number) => string;

const integer: Value = (address, call) => indirect(4, (at) => String(at.i32(0)))(address, call)!;

/** Most options of the lowest level are integers. For these, only the length says what they are. */
const NOT_INTEGERS = `
  SO_TYPE SO_RCVTIMEO_OLD SO_SNDTIMEO_OLD SO_SECURITY_AUTHENTICATION SO_SECURITY_ENCRYPTION_TRANSPORT
  SO_SECURITY_ENCRYPTION_NETWORK SO_BINDTODEVICE SO_PEERNAME SO_PEERSEC SO_PROTOCOL SO_DOMAIN SO_MAX_PACING_RATE
  SO_BPF_EXTENSIONS SO_ATTACH_BPF SO_ATTACH_REUSEPORT_EBPF SO_MEMINFO SO_COOKIE SO_PEERGROUPS SO_TXTIME
  SO_BINDTOIFINDEX SO_RCVTIMEO_NEW SO_SNDTIMEO_NEW SO_NETNS_COOKIE SO_BUF_LOCK SO_DEVMEM_DONTNEED
`.split(/\s+/);

function isInteger(name: string | undefined, level: bigint): boolean {
  if (low(level) === 270) return true;
  return low(level) === SOL_SOCKET && name !== undefined && !NOT_INTEGERS.includes(name);
}

/** What strace shows for options that it does not know. */
const anyValue: Value = (address, call, length) =>
  length === 4 ? integer(address, call, length) : buffer(call, address, BigInt(length));

/** A structure of a fixed size. */
const fixed =
  (size: number, show: (at: Struct, call: Call) => string): Value =>
  (address, call, length) =>
    length < size ? pointer(address) : struct(size, show)(address, call)!;

function credentials(at: Struct): string {
  return `{pid=${at.i32(0)}, uid=${id(at.u32(4))}, gid=${id(at.u32(8))}}`;
}

const linger = fixed(8, (at) => `{l_onoff=${at.i32(0)}, l_linger=${at.i32(4)}}`);

const groupOfPackets = fixed(8, (at) =>
  `{${internetField('imr_multiaddr', at.bytes(0, 4))}, ${internetField('imr_interface', at.bytes(4, 4))}}`,
);

const groupOfPackets6 = fixed(
  20,
  (at) => `{${internetField('ipv6mr_multiaddr', at.bytes(0, 16))}, ipv6mr_interface=${at.u32(16)}}`,
);

const anyGroup = fixed(136, (at) => `{gr_interface=${at.u32(0)}, gr_group=${socketAddress(at.part(8, 128))}}`);

const ring = fixed(16, (at) => {
  const fields = ['tp_block_size', 'tp_block_nr', 'tp_frame_size', 'tp_frame_nr'];
  return `{${fields.map((name, index) => `${name}=${at.u32(4 * index)}`).join(', ')}}`;
});

const packetGroup: Value = (address, call, length) => {
  const show = (at: Struct) => {
    const card = Math.min(at.u16(6), 8);
    const fields = [`mr_ifindex=${at.i32(0)}`, `mr_type=${names.packetMemberships.show(at.u16(4))}`];
    return `{${fields.join(', ')}, mr_alen=${at.u16(6)}, mr_address=${macAddress(at.bytes(8, card))}}`;
  };
  return length === 16 ? struct(16, show)(address, call)! : pointer(address);
};

/** Which kinds of ICMP messages a socket does not want, or the others if these are fewer. */
const icmpFilter = fixed(4, (at) => {
  const mask = at.u32(0);
  const kinds = Array.from({ length: 32 }, (_, bit) => bit);
  const blocked = kinds.filter((bit) => mask & (1 << bit));
  const isInverted = blocked.length > 16;
  const shown = isInverted ? kinds.filter((bit) => !blocked.includes(bit)) : blocked;
  return `${isInverted ? '~' : ''}[${shown.map((bit) => names.icmpMessages.show(bit)).join(' ')}]`;
});

const rehash = fixed(4, (at) => `[${names.rehashValues.showDecimal(at.u32(0))}]`);
const filter: Value = (address, call, length) => (length === 16 ? filterProgram(address, call)! : pointer(address));

const valuesToSet: Readonly<Record<string, Value>> = {
  SO_LINGER: linger,
  SO_ATTACH_FILTER: filter,
  SO_ATTACH_REUSEPORT_CBPF: filter,
  SO_TXREHASH: rehash,
  IP_ADD_MEMBERSHIP: groupOfPackets,
  IP_DROP_MEMBERSHIP: groupOfPackets,
  IPV6_ADD_MEMBERSHIP: groupOfPackets6,
  IPV6_DROP_MEMBERSHIP: groupOfPackets6,
  IPV6_JOIN_ANYCAST: groupOfPackets6,
  IPV6_LEAVE_ANYCAST: groupOfPackets6,
  MCAST_JOIN_GROUP: anyGroup,
  MCAST_LEAVE_GROUP: anyGroup,
  PACKET_ADD_MEMBERSHIP: packetGroup,
  PACKET_DROP_MEMBERSHIP: packetGroup,
  PACKET_RX_RING: ring,
  PACKET_TX_RING: ring,
  ICMP_FILTER: icmpFilter,
};

/** Options that a program can only read, or that look different when they are read. */
const valuesToGet: Readonly<Record<string, Value>> = {
  SO_LINGER: linger,
  SO_PEERCRED: fixed(12, credentials),
  SO_GET_FILTER: (address) => pointer(address),
  SO_ERROR: fixed(4, (at) => `[${ERRORS[at.i32(0)]?.[0] ?? at.i32(0)}]`),
  SO_TXREHASH: rehash,
  SO_PEERPIDFD: integer,
  IP_PROTOCOL: fixed(4, (at) => `[${names.inetProtocols.show(at.u32(0))}]`),
  PACKET_STATISTICS: (address, call, length) => {
    const show = (at: Struct) => {
      const more = at.size > 8 ? `, tp_freeze_q_cnt=${at.u32(8)}` : '';
      return `{tp_packets=${at.u32(0)}, tp_drops=${at.u32(4)}${more}}`;
    };
    return fixed(length < 12 ? 8 : 12, show)(address, call, length);
  },
  ICMP_FILTER: icmpFilter,
  NETLINK_LIST_MEMBERSHIPS: (address, call, length) =>
    array(call, address, length >> 2, 4, (item) => String(item.u32(0))),
};

const newValue: Show = (address, call) => {
  const [, level, , , size] = call.args;
  const length = int(size);
  const name = optionName(call, 'set');
  if (address === 0n) return 'NULL';
  if (valuesToSet[name ?? '']) return valuesToSet[name!](address, call, length);
  if (isInteger(name, level)) return length < 4 ? pointer(address) : integer(address, call, length);
  return anyValue(address, call, length);
};

const currentValue: Argument = late((address, call) => {
  const before = call.kept as number;
  const after = lengthAfter(call, 4) ?? 0;
  if (call.error || before <= 0 || after <= 0 || address === 0n) return pointer(address);
  const name = optionName(call, 'get');
  if (name === 'NETLINK_LIST_MEMBERSHIPS') return valuesToGet[name](address, call, Math.min(before, after));
  if (valuesToGet[name ?? '']) return valuesToGet[name!](address, call, after);
  if (isInteger(name, call.args[1])) {
    return after < 4 ? hexBuffer(call, address, after) : integer(address, call, after);
  }
  return anyValue(address, call, after);
});

const currentLength: Argument = late((_, call) => changedLength(call.kept as number, lengthAfter(call, 4)));

// --- The table -----------------------------------------------------------------------------

const level: Show = one(names.levels);
const messageOptions = some(names.messageOptions);
const pair = written(8, (at) => `[${at.i32(0)}, ${at.i32(4)}]`);

export const sockets: Calls = {
  198: callBy('socket', ({ args }) => [one(names.families), socketType, protocol(args[0])]),
  199: call('socketpair', one(names.families), socketType, arg.size, pair),
  200: call('bind', arg.fd, addressOf(2), arg.int),
  201: call('listen', arg.fd, arg.int),
  202: nameCall('accept').waiting(),
  242: nameCall('accept4', some(names.socketFlags)).waiting(),
  203: call('connect', arg.fd, addressOf(2), arg.int).waiting(),
  204: nameCall('getsockname'),
  205: nameCall('getpeername'),
  206: call(
    'sendto',
    arg.fd,
    (value, call) => data(call, value, call.args[2]),
    arg.size,
    messageOptions,
    addressOf(5),
    arg.int,
  ).waiting(),
  207: callBy('recvfrom', ({ kept }) => [
    arg.fd,
    received,
    arg.size,
    messageOptions,
    ...(kept === undefined ? [arg.pointer, arg.pointer] : filledIn(5)),
  ])
    .keeping(lengthBefore(4, 5))
    .waiting(),
  208: call('setsockopt', arg.fd, level, option('set'), newValue, arg.int),
  209: callBy('getsockopt', ({ kept }) => [
    arg.fd,
    level,
    option('get'),
    ...(kept === undefined ? [arg.pointer, arg.pointer] : [currentValue, currentLength]),
  ]).keeping(({ args, memory }) => memory.read(args[4], 4)?.i32(0)),
  210: call('shutdown', arg.fd, one(names.shutdownModes)),
  211: call(
    'sendmsg',
    arg.fd,
    struct(HEADER, (at, call) => messageHeader(call, at, ALL)),
    messageOptions,
  ).waiting(),
  212: callBy('recvmsg', ({ kept }) => [arg.fd, kept === undefined ? arg.pointer : receivedMessage, messageOptions])
    .keeping(({ args, memory }) => memory.read(args[1], HEADER)?.i32(8))
    .waiting(),
  243: call(
    'recvmmsg',
    arg.fd,
    receivedMessages,
    arg.unsigned,
    messageOptions,
    (_, call) => (call.kept as MessagesBefore).timeout,
  )
    .keeping(messagesBefore)
    .returns((call) => {
      if (call.result === 0n) return '0 (Timeout)';
      return explained(call, call.args[4] ? `left ${timespecAt(call.args[4], call)}` : null);
    })
    .waiting(),
  269: call('sendmmsg', arg.fd, sentMessages, arg.unsigned, messageOptions).waiting(),
};
