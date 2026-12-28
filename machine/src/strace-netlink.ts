// Netlink messages, for strace.ts. With them, programs ask the kernel for network
// interfaces, addresses and routes: `getifaddrs`, `getaddrinfo` and `ip` do this.

import {
  buffer,
  hex,
  hexBuffer,
  macAddress,
  names as makeNames,
  pointer,
  quote,
  type Call,
  type Flags,
  type Names,
  type Struct,
} from './strace-print.ts';
import { ERRORS } from './strace-errors.ts';
import * as names from './strace-names.ts';
import { internetAddress } from './strace-structures.ts';

const NETLINK_ROUTE = 0;
const NETLINK_SOCK_DIAG = 4;
const NETLINK_KOBJECT_UEVENT = 15;
const NETLINK_GENERIC = 16;

const NLMSG_ERROR = 2;
const NLMSG_DONE = 3;
/** Smaller numbers mean the same for all protocols. */
const FIRST_TYPE = 16;

const align = (length: number): number => (length + 3) & ~3;

/**
 * Messages or attributes one after the other. Each begins with a header that has its
 * length, and has space behind it up to the next multiple of 4. A single one is shown
 * without brackets.
 */
function sequence(
  call: Call,
  start: bigint,
  length: number,
  header: { size: number; lengthOf: (at: Struct) => number },
  show: (at: Struct, left: number) => string,
): string {
  const items: string[] = [];
  let address = start;
  let left = length;
  let hasMore = true;
  while (hasMore) {
    const at = left < header.size ? null : call.memory.read(address, header.size);
    if (left < header.size) items.push(hexBuffer(call, address, left));
    else if (!at) items.push(items.length ? `... /* ${pointer(address)} */` : pointer(address));
    if (!at) break;
    if (items.length >= call.strings && !call.verbose) {
      items.push('...');
      break;
    }
    const size = header.lengthOf(at);
    items.push(show(at, left));
    hasMore = size >= header.size && left > align(size);
    address += BigInt(align(size));
    left -= align(size);
  }
  return items.length > 1 ? `[${items.join(', ')}]` : items[0];
}

// --- Attributes --------------------------------------------------------------------------

/** Prints the value of an attribute. Null if the attribute is too short for it. */
type Value = (call: Call, address: bigint, length: number, family: number) => string | null;

const NESTED = 0x8000;
const NETWORK_ORDER = 0x4000;

const attributeHeader = { size: 4, lengthOf: (at: Struct) => at.u16(0) };

/** `values` has the attributes by name. Those that are missing there are shown as bytes. */
function attributes(
  call: Call,
  start: bigint,
  length: number,
  kinds: Names,
  values: Readonly<Record<string, Value>>,
  family: number,
): string {
  return sequence(call, start, length, attributeHeader, (at, left) => {
    const type = at.u16(2);
    const kind = type & ~(NESTED | NETWORK_ORDER);
    const flags = `${type & NESTED ? 'NLA_F_NESTED|' : ''}${type & NETWORK_ORDER ? 'NLA_F_NET_BYTEORDER|' : ''}`;
    const header = `{nla_len=${at.u16(0)}, nla_type=${flags}${kinds.show(kind)}}`;
    const size = Math.min(at.u16(0), left) - 4;
    if (size <= 0) return header;
    const address = at.address + 4n;
    const value = values[kinds.find(kind) ?? '']?.(call, address, size, family);
    return `[${header}, ${value ?? hexBuffer(call, address, size)}]`;
  });
}

const nested =
  (kinds: Names, values: Readonly<Record<string, Value>>): Value =>
  (call, address, length, family) =>
    attributes(call, address, length, kinds, values, family);

const structure =
  (size: number, show: (at: Struct) => string): Value =>
  (call, address, length) => {
    if (length < size) return null;
    const at = call.memory.read(address, size);
    return at ? show(at) : pointer(address);
  };

const u8 = structure(1, (at) => String(at.u8(0)));
const u16 = structure(2, (at) => String(at.u16(0)));
const u32 = structure(4, (at) => String(at.u32(0)));
const i32 = structure(4, (at) => String(at.i32(0)));
const u64 = structure(8, (at) => String(at.u64(0)));

/** A text that should have a zero at its end. */
const text: Value = (call, address, length) => {
  const bytes = call.memory.read(address, length)?.all();
  if (!bytes) return pointer(address);
  const isEnded = bytes[length - 1] === 0;
  const size = isEnded ? length - 1 : length;
  return size > call.strings ? `${quote(bytes, call.strings)}...` : quote(bytes, size) + (isEnded ? '' : '...');
};

/** The address of a network card. */
const hardwareAddress: Value = (call, address, length) =>
  length > 32 ? null : structure(length, (at) => macAddress(at.all()))(call, address, length, 0);

const AF_INET = 2;
const AF_INET6 = 10;

const internet: Value = (call, address, length, family) => {
  const size = family === AF_INET ? 4 : family === AF_INET6 ? 16 : Infinity;
  if (length < size) return null;
  const at = call.memory.read(address, size);
  return at ? internetAddress(at.all()) : pointer(address);
};

/** Numbers one after the other, with their names. */
const numbers = (fields: string, size: 4 | 8): ((at: Struct) => string) => {
  const list = fields.trim().split(/\s+/);
  const read = (at: Struct, index: number) => (size === 4 ? at.u32(4 * index) : at.u64(8 * index));
  return (at) => `{${list.map((name, index) => `${name}=${read(at, index)}`).join(', ')}}`;
};

const STATISTICS = `
  rx_packets tx_packets rx_bytes tx_bytes rx_errors tx_errors rx_dropped tx_dropped multicast collisions
  rx_length_errors rx_over_errors rx_crc_errors rx_frame_errors rx_fifo_errors rx_missed_errors tx_aborted_errors
  tx_carrier_errors tx_fifo_errors tx_heartbeat_errors tx_window_errors rx_compressed tx_compressed rx_nohandler
`;

const linkValues: Readonly<Record<string, Value>> = {
  IFLA_ADDRESS: hardwareAddress,
  IFLA_BROADCAST: hardwareAddress,
  IFLA_PERM_ADDRESS: hardwareAddress,
  IFLA_IFNAME: text,
  IFLA_QDISC: text,
  IFLA_IFALIAS: text,
  IFLA_PHYS_PORT_NAME: text,
  IFLA_ALT_IFNAME: text,
  IFLA_PARENT_DEV_NAME: text,
  IFLA_PARENT_DEV_BUS_NAME: text,
  IFLA_STATS: structure(96, numbers(STATISTICS, 4)),
  IFLA_STATS64: structure(200, numbers(`${STATISTICS} rx_otherhost_dropped`, 8)),
  IFLA_MAP: structure(28, (at) => {
    const start = ['mem_start', 'mem_end', 'base_addr'].map((name, index) => `${name}=${hex(at.u64(8 * index))}`);
    return `{${start.join(', ')}, irq=${at.u16(24)}, dma=${at.u8(26)}, port=${at.u8(27)}}`;
  }),
  IFLA_LINKINFO: nested(names.linkInfoAttributes, { IFLA_INFO_KIND: text, IFLA_INFO_SLAVE_KIND: text }),
  IFLA_XDP: nested(names.filterAttributes, {
    IFLA_XDP_ATTACHED: structure(1, (at) => names.filterModes.show(at.u8(0))),
    IFLA_XDP_PROG_ID: u32,
  }),
  IFLA_EXT_MASK: structure(4, (at) => names.linkFilters.show(at.u32(0))),
  IFLA_NET_NS_FD: i32,
  IFLA_LINK_NETNSID: i32,
  IFLA_NEW_NETNSID: i32,
  IFLA_IF_NETNSID: i32,
  IFLA_OPERSTATE: u8,
  IFLA_LINKMODE: u8,
  IFLA_CARRIER: u8,
  IFLA_PROTO_DOWN: u8,
  IFLA_NETNS_IMMUTABLE: u8,
  IFLA_HEADROOM: u16,
  IFLA_TAILROOM: u16,
  IFLA_MAX_PACING_OFFLOAD_HORIZON: u64,
  ...Object.fromEntries(
    `MTU LINK MASTER TXQLEN WEIGHT NET_NS_PID NUM_VF GROUP PROMISCUITY NUM_TX_QUEUES NUM_RX_QUEUES CARRIER_CHANGES
    GSO_MAX_SEGS GSO_MAX_SIZE CARRIER_UP_COUNT CARRIER_DOWN_COUNT NEW_IFINDEX MIN_MTU MAX_MTU GRO_MAX_SIZE
    TSO_MAX_SIZE TSO_MAX_SEGS ALLMULTI DEVLINK_PORT GSO_IPV4_MAX_SIZE GRO_IPV4_MAX_SIZE`
      .split(/\s+/)
      .map((name) => [`IFLA_${name}`, u32]),
  ),
};

const addressValues: Readonly<Record<string, Value>> = {
  IFA_ADDRESS: internet,
  IFA_LOCAL: internet,
  IFA_LABEL: text,
  IFA_BROADCAST: internet,
  IFA_ANYCAST: internet,
  IFA_MULTICAST: internet,
  IFA_CACHEINFO: structure(16, numbers('ifa_prefered ifa_valid cstamp tstamp', 4)),
  IFA_FLAGS: structure(4, (at) => names.addressFlags.show(at.u32(0))),
  IFA_RT_PRIORITY: u32,
  IFA_TARGET_NETNSID: i32,
};

const routeValues: Readonly<Record<string, Value>> = {
  RTA_DST: internet,
  RTA_SRC: internet,
  RTA_GATEWAY: internet,
  RTA_PREFSRC: internet,
  RTA_NEWDST: internet,
  RTA_IIF: u32,
  RTA_OIF: u32,
  RTA_PRIORITY: u32,
  RTA_PROTOINFO: u32,
  RTA_FLOW: u32,
  RTA_MP_ALGO: u32,
  RTA_MARK: u32,
  RTA_UID: u32,
  RTA_NH_ID: u32,
  RTA_TABLE: structure(4, (at) => names.routeTables.show(at.u32(0))),
  RTA_CACHEINFO: structure(32, (at) => {
    const start = ['clntref', 'lastuse', 'expires', 'error', 'used'].map((name, index) => {
      return `rta_${name}=${at.u32(4 * index)}`;
    });
    return `{${start.join(', ')}, rta_id=${hex(at.u32(20))}, rta_ts=${at.u32(24)}, rta_tsage=${at.u32(28)}}`;
  }),
  RTA_PREF: u8,
  RTA_TTL_PROPAGATE: u8,
  RTA_IP_PROTO: u8,
  RTA_SPORT: u16,
  RTA_DPORT: u16,
  RTA_EXPIRES: u64,
};

const neighborValues: Readonly<Record<string, Value>> = {
  NDA_DST: internet,
  NDA_LLADDR: hardwareAddress,
  NDA_CACHEINFO: structure(16, numbers('ndm_confirmed ndm_used ndm_updated ndm_refcnt', 4)),
  NDA_PROBES: u32,
  NDA_VLAN: u16,
  NDA_VNI: u32,
  NDA_IFINDEX: u32,
  NDA_MASTER: u32,
  NDA_LINK_NETNSID: u32,
  NDA_SRC_VNI: u32,
  NDA_NH_ID: u32,
  NDA_FLAGS_EXT: structure(4, (at) => (at.u32(0) ? hex(at.u32(0)) : '0')),
};

const range = (size: 2 | 4): Value =>
  structure(2 * size, (at) =>
    size === 2 ? `{start=${at.u16(0)}, end=${at.u16(2)}}` : `{start=${at.u32(0)}, end=${at.u32(4)}}`,
  );

const ruleValues: Readonly<Record<string, Value>> = {
  FRA_DST: internet,
  FRA_SRC: internet,
  FRA_IIFNAME: text,
  FRA_GOTO: u32,
  FRA_PRIORITY: u32,
  FRA_FWMARK: u32,
  FRA_FLOW: u32,
  FRA_SUPPRESS_IFGROUP: u32,
  FRA_SUPPRESS_PREFIXLEN: u32,
  FRA_TABLE: structure(4, (at) => names.routeTables.show(at.u32(0))),
  FRA_FWMASK: u32,
  FRA_OIFNAME: text,
  FRA_L3MDEV: u8,
  FRA_UID_RANGE: range(4),
  FRA_PROTOCOL: structure(1, (at) => names.routeProtocols.show(at.u8(0))),
  FRA_IP_PROTO: structure(1, (at) => names.inetProtocols.show(at.u8(0))),
  FRA_SPORT_RANGE: range(2),
  FRA_DPORT_RANGE: range(2),
  FRA_DSCP: u8,
};

// --- Messages about the network --------------------------------------------------------------

/** What is behind the header: a structure that begins with a family, then attributes. */
interface RouteMessage {
  size: number;
  /** The name of the first field. */
  family: string;
  /** The other fields. */
  show(at: Struct): string;
  kinds: Names;
  values: Readonly<Record<string, Value>>;
}

const link: RouteMessage = {
  size: 16,
  family: 'ifi_family',
  show: (at) =>
    `ifi_type=${names.hardwareTypes.show(at.u16(2))}, ifi_index=${at.u32(4)}, ` +
    `ifi_flags=${names.interfaceFlags.show(at.u32(8))}, ifi_change=${hex(at.u32(12))}`,
  kinds: names.linkAttributes,
  values: linkValues,
};

const address: RouteMessage = {
  size: 8,
  family: 'ifa_family',
  show: (at) =>
    `ifa_prefixlen=${at.u8(1)}, ifa_flags=${names.addressFlags.show(at.u8(2))}, ` +
    `ifa_scope=${names.routeScopes.show(at.u8(3))}, ifa_index=${at.u32(4)}`,
  kinds: names.addressAttributes,
  values: addressValues,
};

const route: RouteMessage = {
  size: 12,
  family: 'rtm_family',
  show: (at) =>
    `rtm_dst_len=${at.u8(1)}, rtm_src_len=${at.u8(2)}, rtm_tos=${names.serviceTypes.show(at.u8(3))}, ` +
    `rtm_table=${names.routeTables.show(at.u8(4))}, rtm_protocol=${names.routeProtocols.show(at.u8(5))}, ` +
    `rtm_scope=${names.routeScopes.show(at.u8(6))}, rtm_type=${names.routeTypes.show(at.u8(7))}, ` +
    `rtm_flags=${names.routeFlags.show(at.u32(8))}`,
  kinds: names.routeAttributes,
  values: routeValues,
};

const neighbor: RouteMessage = {
  size: 12,
  family: 'ndm_family',
  show: (at) =>
    `ndm_ifindex=${at.u32(4)}, ndm_state=${names.neighborStates.show(at.u16(8))}, ` +
    `ndm_flags=${names.neighborFlags.show(at.u8(10))}, ndm_type=${names.routeTypes.show(at.u8(11))}`,
  kinds: names.neighborAttributes,
  values: neighborValues,
};

const rule: RouteMessage = {
  size: 12,
  family: 'family',
  show: (at) =>
    `dst_len=${at.u8(1)}, src_len=${at.u8(2)}, tos=${names.serviceTypes.show(at.u8(3))}, ` +
    `table=${names.routeTables.show(at.u8(4))}, action=${names.ruleActions.show(at.u8(7))}, ` +
    `flags=${names.ruleFlags.show(at.u32(8))}`,
  kinds: names.ruleAttributes,
  values: ruleValues,
};

/** The first message type of each group of four: new, delete, get, set. */
const routeGroups: Readonly<Record<number, RouteMessage>> = {
  16: link,
  20: address,
  24: route,
  28: neighbor,
  32: rule,
  56: address,
  60: address,
};

function routePayload(call: Call, type: number, start: bigint, length: number): string {
  const family = call.memory.read(start, 1)?.u8(0);
  if (family === undefined) return pointer(start);
  const shown = names.families.show(family);
  const message = routeGroups[type & ~3];
  if (!message) {
    return length > 1 ? `{family=${shown}, data=${hexBuffer(call, start + 1n, length - 1)}}` : `{family=${shown}}`;
  }
  if (length < message.size) return `{${message.family}=${shown}, ...}`;
  const at = call.memory.read(start, message.size);
  if (!at) return `{${message.family}=${shown}, ${pointer(start + 1n)}}`;
  const text = `{${message.family}=${shown}, ${message.show(at)}}`;
  if (length <= message.size) return text;
  const rest = start + BigInt(message.size);
  return `${text}, ${attributes(call, rest, length - message.size, message.kinds, message.values, family)}`;
}

// --- Messages ------------------------------------------------------------------------------

const HEADER = 16;

const messageHeader = { size: HEADER, lengthOf: (at: Struct) => at.u32(0) };

/** Of the other protocols, only the families of the generic one are known in every kernel: the first. */
const typesOf: Readonly<Record<number, Names>> = {
  [NETLINK_ROUTE]: names.routeMessages,
  [NETLINK_SOCK_DIAG]: names.diagnosisMessages,
  [NETLINK_GENERIC]: makeNames('GENERIC_FAMILY_???', { nlctrl: 16 }),
};

function messageFlags(type: number, protocol: number | undefined): Flags {
  if (type < FIRST_TYPE) return type === NLMSG_ERROR ? names.netlinkAckFlags : names.netlinkFlags;
  if (protocol === NETLINK_GENERIC || protocol === NETLINK_SOCK_DIAG) return names.netlinkGetFlags;
  if (protocol !== NETLINK_ROUTE) return names.netlinkFlags;
  return [names.netlinkNewFlags, names.netlinkDeleteFlags, names.netlinkGetFlags, names.netlinkFlags][type & 3];
}

function message(call: Call, at: Struct, left: number, protocol: number | undefined): string {
  const type = at.u16(4);
  const types = type < FIRST_TYPE ? names.netlinkTypes : (typesOf[protocol ?? -1] ?? names.netlinkTypes);
  const fields = [
    `nlmsg_len=${at.u32(0)}`,
    `nlmsg_type=${types.show(type)}`,
    `nlmsg_flags=${messageFlags(type, protocol).show(at.u16(6))}`,
    `nlmsg_seq=${at.u32(8)}`,
    `nlmsg_pid=${at.i32(12)}`,
  ];
  const header = `{${fields.join(', ')}}`;
  const length = Math.min(at.u32(0), left) - HEADER;
  return length > 0 ? `[${header}, ${payload(call, at, length, protocol)}]` : header;
}

function payload(call: Call, header: Struct, length: number, protocol: number | undefined): string {
  const type = header.u16(4);
  const start = header.address + BigInt(HEADER);
  if (type === NLMSG_ERROR) return answer(call, header, start, length, protocol);
  if (type >= FIRST_TYPE && protocol === NETLINK_ROUTE) return routePayload(call, type, start, length);
  const result = type === NLMSG_DONE && length === 4 ? call.memory.read(start, 4) : null;
  return result ? String(result.i32(0)) : hexBuffer(call, start, length);
}

const answerAttributes: Readonly<Record<string, Value>> = { NLMSGERR_ATTR_MSG: text, NLMSGERR_ATTR_OFFS: u32 };

/** What the kernel says to a request: an error or 0, and the request again. */
function answer(call: Call, header: Struct, start: bigint, length: number, protocol: number | undefined): string {
  const at = length < 4 + HEADER ? null : call.memory.read(start, 4 + HEADER);
  if (!at) return length < 4 + HEADER ? hexBuffer(call, start, length) : pointer(start);
  const CAPPED = 0x100;
  const error = at.i32(0);
  const request = at.part(4, HEADER);
  const left = length - 4;
  const size = Math.min(left, header.u16(6) & CAPPED ? HEADER : Math.max(HEADER, request.u32(0)));
  const shown = error < 0 ? `-${ERRORS[-error]?.[0] ?? -error}` : String(error);
  const text = `{error=${shown}, msg=${message(call, request, size, protocol)}}`;
  if (left <= size) return text;
  const rest = request.address + BigInt(size);
  return `[${text}, ${attributes(call, rest, left - size, names.netlinkErrorAttributes, answerAttributes, 0)}]`;
}

/** The messages in a buffer. The protocol is undefined if nobody has seen how the socket was opened. */
export function netlinkMessages(call: Call, start: bigint, length: bigint, protocol: number | undefined): string {
  if (protocol === NETLINK_KOBJECT_UEVENT) return buffer(call, start, length);
  const size = Number(length);
  return sequence(call, start, size, messageHeader, (at, left) => message(call, at, left, protocol));
}
