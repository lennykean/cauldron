// `internalBinding('cares_wrap')`: cares_wrap.cc. The questions go out in dns.ts.

import { formatIPv4, formatIPv6, parseIPv4, parseIPv6 } from '../addresses.ts';
import { AsyncWrap } from '../async.ts';
import {
  DNS_PORT, EAI_NONAME, type Entry, findAddresses, namesOf, readAddress, readConfiguration, resolve, reverseName,
  serviceOf, type Settings, Type,
} from '../dns.ts';
import { description } from '../environment.ts';
import { codedError } from '../failures.ts';
import { beginRequest, endRequest, whenReady } from '../loop.ts';
import { callBack } from '../requests.ts';
import { asBuffer } from './buffer.ts';
import { domainToASCII } from './url.ts';

// --- Records --------------------------------------------------------------------------------------------------------------

type Values = [answer: unknown, more?: unknown];
/** The records of a kind among the answers, as `lib/` wants them. With `isAny`, each says what it is. */
type Read = (entries: Entry[], isAny?: boolean) => unknown[];

const only = (entries: Entry[], type: number): Entry[] => entries.filter((entry) => entry.type === type);
const readNames = (type: number): Read => (entries) => only(entries, type).map((entry) => entry.read().name());

const readMx: Read = (entries) => only(entries, Type.MX).map((entry) => {
  const reader = entry.read();
  const priority = reader.number(2);
  return { exchange: reader.name(), priority, type: 'MX' };
});

const readSrv: Read = (entries) => only(entries, Type.SRV).map((entry) => {
  const reader = entry.read();
  const [priority, weight, port] = [reader.number(2), reader.number(2), reader.number(2)];
  return { name: reader.name(), port, priority, weight, type: 'SRV' };
});

const readTxt: Read = (entries, isAny) => only(entries, Type.TXT).map((entry) => {
  const reader = entry.read();
  const end = reader.at + entry.size;
  const texts: string[] = [];
  while (reader.at < end) texts.push(reader.text());
  return isAny ? { entries: texts, type: 'TXT' } : texts;
});

const readNaptr: Read = (entries, isAny) => only(entries, Type.NAPTR).map((entry) => {
  const reader = entry.read();
  const [order, preference] = [reader.number(2), reader.number(2)];
  const [flags, service, regexp, replacement] = [reader.text(), reader.text(), reader.text(), reader.name()];
  return { flags, service, regexp, replacement, order, preference, type: isAny ? 'NAPTR' : undefined };
});

const readCaa: Read = (entries) => only(entries, Type.CAA).map((entry) => {
  const reader = entry.read();
  const end = reader.at + entry.size;
  const critical = reader.byte();
  const property = reader.text();
  return { critical, type: 'CAA', [property]: String.fromCharCode(...reader.bytes(end - reader.at)) };
});

const readTlsa: Read = (entries) => only(entries, Type.TLSA).map((entry) => {
  const reader = entry.read();
  const [certUsage, selector, match] = [reader.byte(), reader.byte(), reader.byte()];
  return { certUsage, selector, match, data: reader.bytes(entry.size - 3).buffer };
});

const readSoa: Read = (entries, isAny) => only(entries, Type.SOA).slice(0, 1).map((entry) => {
  const reader = entry.read();
  const [nsname, hostmaster] = [reader.name(), reader.name()];
  const [serial, refresh, retry, expire, minttl] = [0, 1, 2, 3, 4].map(() => reader.number(4)) as number[];
  return { nsname, hostmaster, serial, refresh, retry, expire, minttl, type: isAny ? 'SOA' : undefined };
});

/** Addresses, and how long they are valid. That cannot be longer than for the names that led to them. */
function readAddresses(entries: Entry[], type: number): { addresses: string[]; ttls: number[] } {
  const found = only(entries, type);
  const most = Math.min(...only(entries, Type.CNAME).map(({ ttl }) => ttl));
  return { addresses: found.map(readAddress), ttls: found.map(({ ttl }) => Math.min(ttl, most)) };
}

function readAny(entries: Entry[]): unknown[] {
  const named = (type: number, name: string) => readNames(type)(entries).map((value) => ({ value, type: name }));
  const addresses = (type: number, name: string) => {
    const { addresses, ttls } = readAddresses(entries, type);
    return addresses.map((address, index) => ({ address, ttl: ttls[index], type: name }));
  };
  const old = addresses(Type.A, 'A');
  return [
    ...(old.length ? old : named(Type.CNAME, 'CNAME')), ...addresses(Type.AAAA, 'AAAA'), ...readMx(entries, true),
    ...named(Type.NS, 'NS'), ...readTxt(entries, true), ...readSrv(entries, true), ...named(Type.PTR, 'PTR'),
    ...readNaptr(entries, true), ...readSoa(entries, true), ...readTlsa(entries, true), ...readCaa(entries, true),
  ];
}

const QUERIES: Record<string, { type: number; read: (entries: Entry[]) => Values | undefined }> = {};
function define(name: string, type: number, read: (entries: Entry[]) => Values | undefined): void {
  QUERIES[name] = { type, read };
}
const listed = (read: Read) => (entries: Entry[]): Values | undefined => {
  const records = read(entries);
  return records.length ? [records] : undefined;
};
const withTimes = (type: number) => (entries: Entry[]): Values | undefined => {
  const { addresses, ttls } = readAddresses(entries, type);
  return addresses.length ? [addresses, ttls] : undefined;
};
define('queryA', Type.A, withTimes(Type.A));
define('queryAaaa', Type.AAAA, withTimes(Type.AAAA));
define('queryAny', Type.ANY, (entries) => [readAny(entries)]);
define('queryCaa', Type.CAA, listed(readCaa));
// An alias is always alone.
define('queryCname', Type.CNAME, listed((entries) => readNames(Type.CNAME)(entries).slice(-1)));
define('queryMx', Type.MX, listed(readMx));
define('queryNaptr', Type.NAPTR, listed(readNaptr));
define('queryNs', Type.NS, listed(readNames(Type.NS)));
define('queryPtr', Type.PTR, listed(readNames(Type.PTR)));
define('querySrv', Type.SRV, listed(readSrv));
define('querySoa', Type.SOA, (entries) => {
  const [record] = readSoa(entries);
  return record ? [record] : undefined;
});
define('queryTlsa', Type.TLSA, listed(readTlsa));
define('queryTxt', Type.TXT, listed(readTxt));

// --- Channels ---------------------------------------------------------------------------------------------------------------

const PENDING = -1000;
const BAD_TEXT = 17;
const DEFAULT_TIMEOUT = 2000;

/** Servers and the questions that are on their way to them. */
class ChannelWrap extends AsyncWrap {
  readonly #settings: Settings;
  /** How to end each question. */
  readonly #pending = new Set<(outcome: string) => void>();

  constructor(timeout: number, tries: number, mostTimeout: number) {
    super('DNSCHANNEL');
    this.#settings = { servers: readConfiguration().servers, timeout: timeout > 0 ? timeout : DEFAULT_TIMEOUT, tries, mostTimeout };
  }

  static {
    for (const [name, { type, read }] of Object.entries(QUERIES)) {
      Object.defineProperty(this.prototype, name, {
        writable: true, configurable: true,
        value: { [name](this: ChannelWrap, request: AsyncWrap, host: string): number {
          return this.#query(request, domainToASCII(host) || host, type, read);
        } }[name],
      });
    }
  }

  #query(request: AsyncWrap, name: string, type: number, read: (entries: Entry[]) => Values | undefined): number {
    beginRequest();
    const end = (error: string | 0, values: Values = [undefined]) => {
      if (!this.#pending.delete(cancel)) return;
      endRequest();
      if (error) callBack(request as any, 'oncomplete', error);
      else callBack(request as any, 'oncomplete', 0, ...values);
    };
    const stop = resolve(this.#settings, name, type, (outcome) => {
      if (typeof outcome === 'string') return end(outcome);
      let values: Values | undefined;
      try {
        values = read(outcome);
      } catch {
        return end('EBADRESP');
      }
      if (values) end(0, values);
      else end('ENODATA');
    });
    const cancel = (reason: string) => {
      stop();
      whenReady(() => end(reason));
    };
    this.#pending.add(cancel);
    return 0;
  }

  getHostByAddr(request: AsyncWrap, address: string): number {
    if (!parseIPv4(address) && !parseIPv6(address)) return -22;
    const known = namesOf(address);
    if (!known.length) return this.#query(request, reverseName(address), Type.PTR, listed(readNames(Type.PTR)));
    beginRequest();
    whenReady(() => {
      endRequest();
      callBack(request as any, 'oncomplete', 0, known);
    });
    return 0;
  }

  getServers(): [string, number][] {
    return this.#settings.servers.map(({ address, port }) => [address, port]);
  }

  setServers(servers: [family: number, address: string, port: number][]): number {
    if (this.#pending.size) return PENDING;
    if (servers.some(([family, address]) => !(family === 6 ? parseIPv6(address) : parseIPv4(address)))) return BAD_TEXT;
    this.#settings.servers = servers.map(([, address, port]) => ({ address, port: port || DNS_PORT }));
    return 0;
  }

  /** Answers find their way back without it. */
  setLocalAddress(first: string, second?: string): void {
    const isNew = (address: string): boolean => {
      if (parseIPv4(address)) return false;
      if (parseIPv6(address)) return true;
      throw codedError(TypeError, 'ERR_INVALID_ARG_VALUE', 'Invalid IP address.');
    };
    const kind = isNew(first);
    if (second !== undefined && isNew(second) === kind) {
      throw codedError(TypeError, 'ERR_INVALID_ARG_VALUE', `Cannot specify two IPv${kind ? 6 : 4} addresses.`);
    }
  }

  cancel(): void {
    for (const cancel of [...this.#pending]) cancel('ECANCELLED');
  }
}

/** What c-ares says about its errors. */
const TEXTS: Record<number, string> = {
  0: 'Successful completion', 1: 'DNS server returned answer with no data', 2: 'DNS server claims query was misformatted',
  3: 'DNS server returned general failure', 4: 'Domain name not found', 5: 'DNS server does not implement requested operation',
  6: 'DNS server refused query', 7: 'Misformatted DNS query', 8: 'Misformatted domain name', 9: 'Unsupported address family',
  10: 'Misformatted DNS reply', 11: 'Could not contact DNS servers', 12: 'Timeout while contacting DNS servers', 13: 'End of file',
  14: 'Error reading file', 15: 'Out of memory', 16: 'Channel is being destroyed', 17: 'Misformatted string',
  18: 'Illegal flags specified', 19: 'Given hostname is not numeric', 20: 'Illegal hints flags specified',
  21: 'c-ares library initialization not yet performed', 22: 'Error loading iphlpapi.dll', 23: 'Could not find GetNetworkParams function',
  24: 'DNS query cancelled', 25: 'Invalid service name or number', 26: 'No DNS servers were configured',
  [PENDING]: 'There are pending queries.',
};

// --- Without a channel --------------------------------------------------------------------------------------------------------

const Order = { IPv4First: 1, IPv6First: 2 } as const;

function getaddrinfo(request: AsyncWrap, host: string, family: number, hints: number, order: number): number {
  beginRequest();
  findAddresses(domainToASCII(host) || host, family, hints | 0, (error, found) => {
    endRequest();
    const isV6 = (address: string) => address.includes(':');
    const [older, newer] = [found.filter((address) => !isV6(address)), found.filter(isV6)];
    const sorted = order === Order.IPv4First ? [...older, ...newer] : order === Order.IPv6First ? [...newer, ...older] : found;
    callBack(request as any, 'oncomplete', error, error ? null : sorted);
  });
  return 0;
}

function getnameinfo(request: AsyncWrap, address: string, port: number): number {
  beginRequest();
  const end = (name: string | undefined) => {
    endRequest();
    if (name === undefined) callBack(request as any, 'oncomplete', EAI_NONAME, null, null);
    else callBack(request as any, 'oncomplete', 0, name, serviceOf(port));
  };
  const [known] = namesOf(address);
  if (known) whenReady(() => end(known));
  else {
    resolve(readConfiguration(), reverseName(address), Type.PTR, (outcome) => {
      end(typeof outcome === 'string' ? undefined : (readNames(Type.PTR)(outcome)[0] as string | undefined));
    }, true);
  }
  return 0;
}

const makeRequest = (name: string, provider: string) => ({
  [name]: class extends AsyncWrap {
    constructor() {
      super(provider);
    }
  },
});

export const makeCares = () => ({
  ...description.bindings.cares_wrap,
  ChannelWrap,
  getaddrinfo,
  getnameinfo,
  canonicalizeIP(address: string): string | undefined {
    const old = parseIPv4(address);
    if (old) return formatIPv4(old);
    const parsed = parseIPv6(address);
    return parsed && formatIPv6(parsed);
  },
  convertIpv6StringToBuffer(address: string): Uint8Array {
    const parsed = parseIPv6(address);
    if (!parsed) throw new Error('Invalid IPv6 address');
    return asBuffer(parsed);
  },
  strerror: (error: number) => TEXTS[error] ?? 'unknown',
  ...makeRequest('GetAddrInfoReqWrap', 'GETADDRINFOREQWRAP'),
  ...makeRequest('GetNameInfoReqWrap', 'GETNAMEINFOREQWRAP'),
  ...makeRequest('QueryReqWrap', 'QUERYWRAP'),
});
