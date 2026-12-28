// `dns`. Whoever connects to a name here means the container itself.

import { systemError } from '../host.ts';

type Address = { address: string; family: 4 | 6 };

async function find(name: string): Promise<Address> {
  if (/^(localhost|127(\.\d+){3}|\[?::1\]?)$/.test(name)) return { address: '127.0.0.1', family: 4 };
  if (/^\d+(\.\d+){3}$/.test(name)) return { address: name, family: 4 };
  throw Object.assign(systemError('ENOTFOUND', 'getaddrinfo'), { hostname: name });
}

export const promises = {
  lookup: async (name: string, options?: { all?: boolean }) => (options?.all ? [await find(name)] : find(name)),
  resolve: async (name: string) => [(await find(name)).address],
  resolve4: async (name: string) => [(await find(name)).address],
  resolve6: async (name: string): Promise<string[]> => {
    throw systemError('ENODATA', `queryAaaa ${name}`);
  },
};

export function lookup(name: string, ...rest: unknown[]): void {
  const callback = rest.pop() as (error: Error | null, address?: unknown, family?: number) => void;
  const all = (rest[0] as { all?: boolean } | undefined)?.all;
  find(name).then((found) => (all ? callback(null, [found]) : callback(null, found.address, found.family)), callback);
}

export class Resolver {}
export const V4MAPPED = 8;
export const ADDRCONFIG = 32;
export const ALL = 16;
export const setDefaultResultOrder = (): void => {};
export const getDefaultResultOrder = () => 'ipv4first';

export default { promises, lookup, Resolver, V4MAPPED, ADDRCONFIG, ALL, setDefaultResultOrder, getDefaultResultOrder };
