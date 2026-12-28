// Addresses and options of sockets, as the kernel wants them.

import { formatIPv4, formatIPv6, parseIPv4, parseIPv6 } from './addresses.ts';
import { bytes, call, view } from './door.ts';
import { SMALL, SYS } from './system.ts';

export const AF_INET = 2;
export const AF_INET6 = 10;

/** Writes `struct sockaddr_in` or `sockaddr_in6`. Returns its length, or minus an error. */
export function putAddress(at: number, address: string, port: number, isV6: boolean): number {
  bytes.fill(0, at, at + 28);
  view.setUint16(at, isV6 ? AF_INET6 : AF_INET, true);
  view.setUint16(at + 2, port);
  if (!isV6) {
    const parsed = parseIPv4(address);
    if (!parsed) return -22;
    bytes.set(parsed, at + 4);
    return 16;
  }
  const [plain, zone] = address.split('%');
  const parsed = parseIPv6(plain!);
  if (!parsed) return -22;
  bytes.set(parsed, at + 8);
  if (zone && /^\d+$/.test(zone)) view.setUint32(at + 24, Number(zone), true);
  return 28;
}

export interface Address {
  address: string;
  family: string;
  port: number;
}

export function readAddress(at: number): Address {
  const isV6 = view.getUint16(at, true) === AF_INET6;
  const port = view.getUint16(at + 2);
  return isV6
    ? { address: formatIPv6(bytes.slice(at + 8, at + 24)), family: 'IPv6', port }
    : { address: formatIPv4(bytes.slice(at + 4, at + 8)), family: 'IPv4', port };
}

/** Asks for one of the two addresses of a socket. */
export function askAddress(fd: number, number: number, to: Partial<Address>): number {
  view.setUint32(SMALL + 128, 128, true);
  const result = call(number, fd, SMALL, SMALL + 128);
  if (result < 0) return result;
  Object.assign(to, readAddress(SMALL));
  return 0;
}

/**
 * Tries a connection that cannot come about while cauldron-bridge is off. The machine then tells the person which site a
 * program has tried to reach, and how to allow it.
 */
export function knock(address: string, port: number): void {
  const fd = call(SYS.socket, AF_INET, 1 | 0o2004000, 0); // SOCK_STREAM, SOCK_CLOEXEC, SOCK_NONBLOCK
  if (fd < 0) return;
  call(SYS.connect, fd, SMALL, putAddress(SMALL, address, port, false));
  call(SYS.close, fd);
}

export function setOption(fd: number, level: number, name: number, value: number): number {
  view.setInt32(SMALL, value, true);
  return call(SYS.setsockopt, fd, level, name, SMALL, 4);
}
