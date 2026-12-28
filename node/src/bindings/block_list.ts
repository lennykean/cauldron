// `internalBinding('block_list')`: addresses with a port, and lists of addresses that a program refuses. node_sockaddr.cc.

import { formatIPv4, formatIPv6, parseIPv4, parseIPv6 } from '../addresses.ts';
import { description } from '../environment.ts';
import { codedError } from '../failures.ts';
import { Shared } from './messages.ts';

const { AF_INET, AF_INET6 } = description.bindings.cares_wrap as Record<string, number>;

interface Address {
  isV6: boolean;
  /** Always 128 bits. An old address is the same as the new one that stands for it, ::ffff:1.2.3.4. */
  value: bigint;
  text: string;
}

/** All old addresses are below this one, in the network with 96 bits. */
const OLD = 0xffffn;
const isOld = ({ value }: Address): boolean => value >> 32n === OLD;

/** The part after "%" says which network card, and does not count here. In front of it, libuv reads only 39 letters. */
const withoutCard = (text: string): string => (text.includes('%') ? text.split('%', 1)[0]!.slice(0, 39) : text);

function read(text: string, family: number): Address | undefined {
  const isV6 = family === AF_INET6;
  const bytes = isV6 ? parseIPv6(withoutCard(text)) : parseIPv4(text);
  if (!bytes) return undefined;
  const value = bytes.reduce((sum, byte) => (sum << 8n) | BigInt(byte), 0n);
  return { isV6, value: isV6 ? value : (OLD << 32n) | value, text: isV6 ? formatIPv6(bytes) : formatIPv4(bytes) };
}

let addressOf: (one: SocketAddress) => Address;

/** The class that `net.SocketAddress` uses. It never changes. */
class SocketAddress extends Shared {
  #address: Address;
  #port: number;
  #flowlabel: number;

  static {
    addressOf = (one) => one.#address;
  }

  constructor(text: string, port: number, family: number, flowlabel: number) {
    super();
    const address = read(text, family);
    if (!address) throw codedError(Error, 'ERR_INVALID_ADDRESS', 'Invalid socket address');
    this.#address = address;
    this.#port = port;
    this.#flowlabel = address.isV6 ? flowlabel : 0;
  }

  detail(target: object): object {
    const { text, isV6 } = this.#address;
    return Object.assign(target, { address: text, port: this.#port, family: isV6 ? AF_INET6 : AF_INET, flowlabel: this.#flowlabel });
  }

  legacyDetail(target: object): object {
    const { text, isV6 } = this.#address;
    return Object.assign(target, { address: text, port: this.#port, family: isV6 ? 'IPv6' : 'IPv4' });
  }

  flowlabel(): number {
    return this.#flowlabel;
  }
}

interface Rule {
  has(address: Address): boolean;
  /** What a program sees. Two rules with the same text are the same. */
  text: string;
}

const nameOf = ({ isV6 }: Address): string => (isV6 ? 'IPv6' : 'IPv4');
/** An old address has no place among the new ones, except among those that stand for old ones. */
const canCompare = (one: Address, other: Address): boolean => one.isV6 === other.isV6 || (isOld(one) && isOld(other));

const rangeOf = (start: Address, end: Address): Rule => ({
  has: (address) => canCompare(address, start) && canCompare(address, end) && address.value >= start.value && address.value <= end.value,
  text: `Range: ${nameOf(start)} ${start.text}-${end.text}`,
});

function subnetOf(network: Address, prefix: number): Rule {
  const rest = BigInt((network.isV6 ? 128 : 32) - prefix);
  return { has: ({ value }) => value >> rest === network.value >> rest, text: `Subnet: ${nameOf(network)} ${network.text}/${prefix}` };
}

/** The class that `net.BlockList` uses. A copy of a list has the same rules, also those that come later. */
class BlockList extends Shared {
  readonly #addresses = new Map<bigint, Address>();
  /** The newest is the first. */
  #subnets: Rule[] = [];
  #ranges: Rule[] = [];

  addAddress(one: SocketAddress): void {
    const address = addressOf(one);
    this.#addresses.set(address.value, address);
  }

  addAddresses(all: SocketAddress[]): void {
    for (const one of all) this.addAddress(one);
  }

  /** False if the start comes after the end. */
  addRange(from: SocketAddress, to: SocketAddress): boolean | undefined {
    const [start, end] = [addressOf(from), addressOf(to)];
    if (canCompare(start, end) && start.value > end.value) return false;
    this.#ranges.unshift(rangeOf(start, end));
    return undefined;
  }

  addSubnet(network: SocketAddress, prefix: number): void {
    this.#subnets.unshift(subnetOf(addressOf(network), prefix));
  }

  removeAddress(one: SocketAddress): void {
    this.#addresses.delete(addressOf(one).value);
  }

  removeRange(from: SocketAddress, to: SocketAddress): void {
    this.#ranges = without(this.#ranges, rangeOf(addressOf(from), addressOf(to)));
  }

  removeSubnet(network: SocketAddress, prefix: number): void {
    this.#subnets = without(this.#subnets, subnetOf(addressOf(network), prefix));
  }

  check(one: SocketAddress): boolean {
    return this.#has(addressOf(one));
  }

  /** What is no address is not in the list. */
  checkString(text: string, family: number): boolean {
    const address = read(text, family);
    return !!address && this.#has(address);
  }

  #has(address: Address): boolean {
    return this.#addresses.has(address.value) || this.#subnets.some((rule) => rule.has(address)) || this.#ranges.some((rule) => rule.has(address));
  }

  /** Of more than a few addresses, Node itself gives them in no order. */
  getRules(): string[] {
    const addresses = [...this.#addresses.values()].reverse().map((address) => `Address: ${nameOf(address)} ${address.text}`);
    return [...addresses, ...this.#subnets.map(({ text }) => text), ...this.#ranges.map(({ text }) => text)];
  }

  getSize(): number {
    return this.#addresses.size + this.#subnets.length + this.#ranges.length;
  }

  clear(): void {
    this.#addresses.clear();
    this.#subnets = [];
    this.#ranges = [];
  }
}

/** Without the newest one that is the same. */
function without(rules: Rule[], { text }: Rule): Rule[] {
  const index = rules.findIndex((rule) => rule.text === text);
  return index < 0 ? rules : rules.toSpliced(index, 1);
}

export const makeBlockList = () => ({ AF_INET, AF_INET6, BlockList, SocketAddress });
