// IP addresses, and which of them containers may reach.
//
// The rules are those of cauldron-bridge (bridge/src/policy.rs): whatever is not
// on the public internet is blocked unless the user allows it. Otherwise any
// container could reach the router, a NAS, or a service that only listens on
// this PC.

/** Reads an IPv4 or IPv6 address, without brackets. Returns 4 or 16 bytes, or null. */
export function parseAddress(text: string): Uint8Array | null {
  return text.includes(':') ? parseV6(text) : parseV4(text);
}

function parseV4(text: string): Uint8Array | null {
  const parts = text.split('.');
  // Some programs read a leading zero as octal. Refusing it leaves no doubt.
  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) < 256)) return null;
  return Uint8Array.from(parts, Number);
}

function parseV6(text: string): Uint8Array | null {
  let address = text;
  // The last 32 bits can be written as an IPv4 address.
  const colon = address.lastIndexOf(':');
  if (address.includes('.')) {
    const v4 = parseV4(address.slice(colon + 1));
    if (!v4) return null;
    const [a, b, c, d] = v4 as unknown as [number, number, number, number];
    address = `${address.slice(0, colon)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const [start, end] = halves.map((half) => (half ? half.split(':') : [])) as [string[], string[]?];
  const missing = 8 - start.length - (end?.length ?? 0);
  if (end ? missing < 1 : missing !== 0) return null;
  const groups = [...start, ...Array<string>(missing).fill('0'), ...(end ?? [])];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return null;
  return Uint8Array.from(groups.flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]));
}

/** Writes 4 or 16 bytes as an address, the short way for IPv6 (RFC 5952). */
export function formatAddress(bytes: Uint8Array): string {
  if (bytes.length === 4) return bytes.join('.');
  const groups = Array.from({ length: 8 }, (_, i) => ((bytes[i * 2]! << 8) | bytes[i * 2 + 1]!).toString(16));
  if (isPrefix(MAPPED, bytes)) return `::ffff:${bytes.subarray(12).join('.')}`;
  // The longest run of zeros becomes `::`.
  let best = { start: 0, length: 1 };
  for (let start = 0; start < 8; start++) {
    let length = 0;
    while (groups[start + length] === '0') length++;
    if (length > best.length) best = { start, length };
  }
  if (best.length === 1) return groups.join(':');
  return `${groups.slice(0, best.start).join(':')}::${groups.slice(best.start + best.length).join(':')}`;
}

/** The same address in its usual form, or null if it is not one. */
export function normalizeAddress(text: string): string | null {
  const bytes = parseAddress(text);
  return bytes && formatAddress(bytes);
}

export const isV6 = (address: string): boolean => address.includes(':');

/** An address range such as `192.168.1.0/24`. */
export class Range {
  readonly #network: Uint8Array;
  readonly #prefix: number;

  constructor(text: string) {
    const [address, prefix] = text.split('/') as [string, string?];
    const network = parseAddress(address);
    if (!network) throw new Error(`${JSON.stringify(text)} is not an address or a range of addresses`);
    const bits = network.length * 8;
    if (prefix !== undefined && !(/^\d{1,3}$/.test(prefix) && Number(prefix) <= bits)) {
      throw new Error(`${JSON.stringify(text)} has a bad prefix length`);
    }
    this.#network = network;
    this.#prefix = prefix === undefined ? bits : Number(prefix);
    const start = network.map((byte, i) => byte & this.#mask(i));
    if (start.some((byte, i) => byte !== network[i])) {
      throw new Error(`${JSON.stringify(text)} is not a range. Did you mean ${formatAddress(start)}/${this.#prefix}?`);
    }
  }

  contains(address: Uint8Array): boolean {
    return address.length === this.#network.length && this.#network.every((byte, i) => byte === (address[i]! & this.#mask(i)));
  }

  /** The bits of byte `i` that belong to the prefix. */
  #mask(i: number): number {
    const bits = Math.min(8, Math.max(0, this.#prefix - i * 8));
    return (0xff << (8 - bits)) & 0xff;
  }
}

const ranges = (list: [string, string][]) => list.map(([range, what]) => ({ range: new Range(range), what }));

/** Ranges that the user can allow. */
const LOCAL = ranges([
  ['10.0.0.0/8', 'a private address'],
  ['100.64.0.0/10', 'a shared private address'],
  ['127.0.0.0/8', 'a loopback address'],
  ['169.254.0.0/16', 'a link-local address'],
  ['172.16.0.0/12', 'a private address'],
  ['192.0.0.0/24', 'a reserved address'],
  ['192.0.2.0/24', 'a reserved address'],
  ['192.168.0.0/16', 'a private address'],
  ['198.18.0.0/15', 'a reserved address'],
  ['198.51.100.0/24', 'a reserved address'],
  ['203.0.113.0/24', 'a reserved address'],
  ['::1/128', 'a loopback address'],
  ['100::/64', 'a reserved address'],
  ['2001:db8::/32', 'a reserved address'],
  ['3fff::/20', 'a reserved address'],
  ['fc00::/7', 'a private address'],
  ['fe80::/10', 'a link-local address'],
  ['fec0::/10', 'a private address'],
]);

/**
 * Ranges that are never forwarded. A socket cannot do anything sensible with
 * them, and some would be harmful: Linux treats 0.0.0.0 as this PC, and
 * multicast reaches the router's UPnP service.
 */
const NEVER = ranges([
  ['0.0.0.0/8', 'not a usable address'],
  ['224.0.0.0/4', 'a multicast address'],
  ['240.0.0.0/4', 'not a usable address'],
  ['::/128', 'not a usable address'],
  ['ff00::/8', 'a multicast address'],
]);

const bytes = (...values: number[]) => Uint8Array.from(values);
const MAPPED = bytes(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff);
const COMPATIBLE = bytes(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
const NAT64 = bytes(0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0);
const NAT64_LOCAL = bytes(0, 0x64, 0xff, 0x9b, 0, 1);
const SIX_TO_FOUR = bytes(0x20, 0x02);
const TEREDO = bytes(0x20, 0x01, 0, 0);

const isPrefix = (prefix: Uint8Array, address: Uint8Array) => prefix.every((byte, i) => byte === address[i]);

/** The IPv4 address inside an IPv6 address, for the forms that lead to an IPv4 host. */
function embeddedV4(address: Uint8Array): Uint8Array | null {
  if (address.length !== 16) return null;
  if (isPrefix(COMPATIBLE, address)) {
    // `::` and `::1` are addresses of their own.
    return address[12] || address[13] || address[14] || address[15]! > 1 ? address.subarray(12) : null;
  }
  if ([MAPPED, NAT64, NAT64_LOCAL].some((prefix) => isPrefix(prefix, address))) return address.subarray(12);
  if (isPrefix(SIX_TO_FOUR, address)) return address.subarray(2, 6);
  // Teredo has the client's IPv4 address inverted at the end.
  if (isPrefix(TEREDO, address)) return address.slice(12).map((byte) => byte ^ 0xff);
  return null;
}

export interface Blocked {
  /** Completes the sentence "ADDRESS is …". */
  what: string;
  /** Whether the user can allow it. */
  canAllow: boolean;
}

export interface AddressRules {
  /** Allow everything that can be allowed. */
  allowPrivate?: boolean;
  /** Allow these addresses and ranges. */
  allow?: string[];
}

export class AddressPolicy {
  readonly #allowPrivate: boolean;
  readonly #allowed: Range[];

  constructor({ allowPrivate = false, allow = [] }: AddressRules = {}) {
    this.#allowPrivate = allowPrivate;
    this.#allowed = allow.map((text) => new Range(text));
  }

  /** Returns why containers may not reach an address, or null if they may. */
  check(text: string): Blocked | null {
    const address = parseAddress(text);
    if (!address) return { what: 'not an address', canAllow: false };
    const inner = embeddedV4(address);
    return this.#check(address) ?? (inner && this.#check(inner));
  }

  /** Whether the user has allowed this address, so that further checks are not needed. */
  allows(text: string): boolean {
    const address = parseAddress(text);
    return address !== null && this.#allows(address);
  }

  #check(address: Uint8Array): Blocked | null {
    const never = NEVER.find(({ range }) => range.contains(address));
    if (never) return { what: never.what, canAllow: false };
    if (this.#allows(address)) return null;
    const local = LOCAL.find(({ range }) => range.contains(address));
    return local ? { what: local.what, canAllow: true } : null;
  }

  #allows(address: Uint8Array): boolean {
    return this.#allowPrivate || this.#allowed.some((range) => range.contains(address));
  }
}
