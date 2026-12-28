// Names of computers: what the C library and c-ares do for Node. Questions go to the name servers of the container,
// over sockets of our kernel.

import { formatIPv4, formatIPv6, parseIPv4, parseIPv6 } from './addresses.ts';
import { bytes, call } from './door.ts';
import * as files from './files.ts';
import { callAfter, EPOLLIN, EPOLLOUT, unwatch, watch, whenReady } from './loop.ts';
import { fillRandom } from './natives.ts';
import { AF_INET, AF_INET6, putAddress } from './sockets.ts';
import { BUFFER, SMALL, SYS } from './system.ts';
import { decodeLatin1, encode, Encoding } from './text.ts';

export const Type = {
  A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33, NAPTR: 35, TLSA: 52, ANY: 255, CAA: 257,
} as const;

// --- Messages ---------------------------------------------------------------------------------------------------------

/** Reads the parts of a message one after the other. Throws if it ends too early. */
export class Reader {
  readonly #data: Uint8Array;
  at: number;

  constructor(data: Uint8Array, at = 0) {
    this.#data = data;
    this.at = at;
  }

  byte(): number {
    if (this.at >= this.#data.length) throw new RangeError('The message ends too early');
    return this.#data[this.at++]!;
  }

  number(size: 2 | 4): number {
    let value = 0;
    for (let index = 0; index < size; index++) value = value * 256 + this.byte();
    return value;
  }

  bytes(size: number): Uint8Array {
    if (this.at + size > this.#data.length) throw new RangeError('The message ends too early');
    this.at += size;
    return this.#data.slice(this.at - size, this.at);
  }

  /** A text with its length in front. */
  text(): string {
    const text = this.bytes(this.byte());
    return decodeLatin1(text, 0, text.length);
  }

  /** Names may go on at an earlier place of the message. */
  name(): string {
    const labels: string[] = [];
    let back = -1;
    for (let jumps = 0; ;) {
      const size = this.byte();
      if (!size) break;
      if (size < 64) {
        const label = this.bytes(size);
        labels.push(decodeLatin1(label, 0, size).replace(/[\\."();@$]/g, '\\$&')
          .replace(/[^ -~]/g, (char) => `\\${String(char.charCodeAt(0)).padStart(3, '0')}`));
        continue;
      }
      if (size < 192 || ++jumps > 100) throw new RangeError('A name is broken');
      const place = (size & 63) * 256 + this.byte();
      if (back < 0) back = this.at;
      this.at = place;
    }
    if (back >= 0) this.at = back;
    return labels.join('.');
  }
}

export interface Entry {
  name: string;
  type: number;
  ttl: number;
  size: number;
  /** Stands at the content. */
  read(): Reader;
}

/** Writes a question. Returns nothing for a name that cannot exist. */
function encodeQuestion(name: string, type: number): Uint8Array | undefined {
  const labels = name.replace(/\.$/, '').split('.').map((label) => encode(label, Encoding.Latin1));
  if (name === '.') labels.length = 0;
  if (labels.some(({ length }) => !length || length > 63)) return undefined;
  const size = labels.reduce((sum, { length }) => sum + length + 1, 1);
  if (size > 255) return undefined;
  const question = new Uint8Array(12 + size + 4);
  fillRandom(question.subarray(0, 2));
  // One question, and the server shall ask others for us.
  question.set([1, 0, 0, 1], 2);
  let at = 12;
  for (const label of labels) {
    question[at++] = label.length;
    question.set(label, at);
    at += label.length;
  }
  question.set([type >> 8, type & 255, 0, 1], at + 1);
  return question;
}

/** Reads all answers of a message. */
function readAnswers(message: Uint8Array): Entry[] {
  const reader = new Reader(message, 4);
  const [questions, answers] = [reader.number(2), reader.number(2)];
  reader.at = 12;
  for (let index = 0; index < questions; index++) {
    reader.name();
    reader.at += 4;
  }
  return Array.from({ length: answers }, () => {
    const name = reader.name();
    const type = reader.number(2);
    reader.at += 2;
    const ttl = reader.number(4);
    const size = reader.number(2);
    const { at } = reader;
    reader.bytes(size);
    return { name, type, ttl, size, read: () => new Reader(message, at) };
  });
}

// --- Asking ---------------------------------------------------------------------------------------------------------------

export interface Server {
  address: string;
  port: number;
}

const SOCK_STREAM = 1, SOCK_DGRAM = 2;
const SOCK_FLAGS = 0x80000 | 0o4000; // SOCK_CLOEXEC, SOCK_NONBLOCK
const EAGAIN = -11, EINPROGRESS = -115;
const READ_SIZE = 65_536;

const nothing = () => {};
const isAnswerTo = (answer: Uint8Array, question: Uint8Array): boolean =>
  answer.length >= 12 && answer[0] === question[0] && answer[1] === question[1] && (answer[2]! & 0x80) !== 0;

/** Asks one server once. Calls back with an answer or the name of an error, unless somebody has stopped it. */
function ask({ address, port }: Server, question: Uint8Array, usesTcp: boolean, timeout: number,
  done: (outcome: Uint8Array | string) => void): () => void {
  const isV6 = address.includes(':');
  const fd = call(SYS.socket, isV6 ? AF_INET6 : AF_INET, (usesTcp ? SOCK_STREAM : SOCK_DGRAM) | SOCK_FLAGS, 0);
  let isOpen = true;
  const stop = () => {
    if (!isOpen) return;
    isOpen = false;
    stopTimer();
    if (fd < 0) return;
    unwatch(fd);
    files.close(fd);
  };
  const end = (outcome: Uint8Array | string) => {
    if (!isOpen) return;
    stop();
    done(outcome);
  };
  const stopTimer = callAfter(timeout, () => end('ETIMEOUT'));
  const failLater = () => whenReady(() => end('ECONNREFUSED'));
  const length = fd < 0 ? fd : putAddress(SMALL, address, port, isV6);
  const connected = length < 0 ? length : call(SYS.connect, fd, SMALL, length);
  if (connected < 0 && connected !== EINPROGRESS) {
    failLater();
    return stop;
  }

  if (!usesTcp) {
    if (files.write(fd, question, -1) < 0) failLater();
    else watch(fd, EPOLLIN, () => {
      const size = call(SYS.read, fd, BUFFER, READ_SIZE);
      if (size === EAGAIN) return;
      if (size < 0) return end('ECONNREFUSED');
      const answer = bytes.slice(BUFFER, BUFFER + size);
      // Somebody else may have sent it, or it is late.
      if (isAnswerTo(answer, question)) end(answer);
    });
    return stop;
  }

  // Over TCP, the length comes first.
  let received = new Uint8Array(0);
  const readMore = () => {
    const size = call(SYS.read, fd, BUFFER, READ_SIZE);
    if (size === EAGAIN) return;
    if (size <= 0) return end('ECONNREFUSED');
    const longer = new Uint8Array(received.length + size);
    longer.set(received);
    longer.set(bytes.subarray(BUFFER, BUFFER + size), received.length);
    received = longer;
    const whole = received.length < 2 ? Infinity : 2 + received[0]! * 256 + received[1]!;
    if (received.length >= whole) end(received.slice(2, whole));
  };
  watch(fd, EPOLLOUT, () => {
    const all = new Uint8Array(question.length + 2);
    all.set([question.length >> 8, question.length & 255]);
    all.set(question, 2);
    if (files.write(fd, all, -1) !== all.length) return end('ECONNREFUSED');
    watch(fd, EPOLLIN, readMore);
  });
  return stop;
}

export interface Settings {
  servers: Server[];
  /** How long to wait for an answer in the first round, in milliseconds. It doubles with each round. */
  timeout: number;
  mostTimeout?: number;
  /** How often to ask all servers. */
  tries: number;
}

/** What the third byte says about an answer without records. */
const REPLIES: Record<number, string> = {
  1: 'EFORMERR', 2: 'ESERVFAIL', 3: 'ENOTFOUND', 4: 'ENOTIMP', 5: 'EREFUSED',
};

/**
 * Looks for records. Calls back later with them, or with the name of an error of c-ares. Returns how to stop it.
 * With `onlyOne`, a server that has trouble is not the last word.
 */
export function resolve(settings: Settings, name: string, type: number,
  done: (outcome: Entry[] | string) => void, asksOthers = false): () => void {
  const question = encodeQuestion(name, type);
  if (!question) {
    let isStopped = false;
    whenReady(() => {
      if (!isStopped) done('EBADNAME');
    });
    return () => { isStopped = true; };
  }
  const { servers, tries, mostTimeout } = settings;
  let attempt = 0;
  let stop = nothing;
  const next = (reason: string): void => {
    if (attempt >= servers.length * tries) return done(reason);
    const server = servers[attempt % servers.length]!;
    const timeout = Math.min(settings.timeout * 2 ** Math.floor(attempt / servers.length), mostTimeout || Infinity);
    attempt++;
    const take = (outcome: Uint8Array | string): void => {
      if (typeof outcome === 'string') return next(outcome);
      const code = REPLIES[outcome[3]! & 15];
      if (code && code !== 'ENOTFOUND' && asksOthers) return next(code);
      if (code) return done(code);
      // The answer was too long for a single packet.
      if (outcome[2]! & 2 && !isLong) {
        isLong = true;
        stop = ask(server, question, true, timeout, take);
        return;
      }
      let entries: Entry[];
      try {
        entries = readAnswers(outcome);
      } catch {
        return done('EBADRESP');
      }
      done(entries.length ? entries : 'ENODATA');
    };
    let isLong = false;
    stop = ask(server, question, false, timeout, take);
  };
  next('ECONNREFUSED');
  return () => stop();
}

// --- The files of the container ----------------------------------------------------------------------------------------------

const lines = (path: string): string[][] => {
  const text = files.readText(path);
  return text === undefined ? [] : text.split('\n').map((line) => line.replace(/[#;].*/, '').trim().split(/\s+/));
};

export const DNS_PORT = 53;

interface Configuration {
  servers: Server[];
  search: string[];
  /** From how many dots on a name is probably complete. */
  dots: number;
  timeout: number;
  tries: number;
}

export function readConfiguration(): Configuration {
  const configuration: Configuration = { servers: [], search: [], dots: 1, timeout: 5000, tries: 2 };
  for (const [key, ...values] of lines('/etc/resolv.conf')) {
    if (key === 'nameserver' && values[0]) configuration.servers.push({ address: values[0], port: DNS_PORT });
    if (key === 'search' || key === 'domain') configuration.search = values;
    if (key !== 'options') continue;
    for (const [name, value] of values.map((option) => option.split(':'))) {
      const number = Number(value);
      if (name === 'ndots') configuration.dots = number;
      if (name === 'timeout') configuration.timeout = number * 1000;
      if (name === 'attempts') configuration.tries = number;
    }
  }
  if (!configuration.servers.length) configuration.servers.push({ address: '127.0.0.1', port: DNS_PORT });
  return configuration;
}

/** What `/etc/hosts` says: addresses with their names. */
const readHosts = (): { address: string; names: string[] }[] =>
  lines('/etc/hosts').filter(([, name]) => name).map(([address, ...names]) => ({ address: address!, names }));

/** The names that `/etc/hosts` has for an address. */
export const namesOf = (address: string): string[] =>
  readHosts().filter((host) => host.address === address).flatMap(({ names }) => names);

// --- getaddrinfo ----------------------------------------------------------------------------------------------------------------

/** Its errors, with the numbers of libuv. */
const EAI_AGAIN = -3001, EAI_NODATA = -3007, EAI_NONAME = -3008;
const Hint = { V4Mapped: 8, All: 16, AddressConfigured: 32 } as const;

const isV6 = (address: string): boolean => address.includes(':');

/** Is there a way to this address? */
function isReachable(address: string): boolean {
  const fd = call(SYS.socket, isV6(address) ? AF_INET6 : AF_INET, SOCK_DGRAM | SOCK_FLAGS, 0);
  if (fd < 0) return false;
  const length = putAddress(SMALL, address, 9, isV6(address));
  const result = length < 0 ? length : call(SYS.connect, fd, SMALL, length);
  files.close(fd);
  return result >= 0;
}

/** The order of RFC 6724, as far as it matters here: what can be reached, and then the newer kind. */
function sortAddresses(addresses: string[]): string[] {
  if (addresses.length < 2) return addresses;
  const rank = new Map(addresses.map((address) => [address, (isReachable(address) ? 0 : 2) + (isV6(address) ? 0 : 1)]));
  return addresses.toSorted((a, b) => rank.get(a)! - rank.get(b)!);
}

function readAddress(entry: Entry): string {
  const reader = entry.read();
  return entry.type === Type.AAAA ? formatIPv6(reader.bytes(16)) : formatIPv4(reader.bytes(4));
}

/** Finds the addresses of a name. Calls back later, with an error number of libuv or 0. */
export function findAddresses(name: string, family: number, hints: number,
  done: (error: number, addresses: string[]) => void): void {
  const wanted = family === 4 ? [4] : family === 6 && !(hints & Hint.V4Mapped) ? [6] : [6, 4];
  const finish = (addresses: string[]) => {
    let found = [...new Set(addresses)].filter((address) => wanted.includes(isV6(address) ? 6 : 4));
    if (hints & Hint.AddressConfigured && !isReachable('2001:db8::1')) found = found.filter((address) => !isV6(address));
    if (family === 6 && hints & Hint.V4Mapped) {
      const newer = found.filter(isV6);
      if (!newer.length || hints & Hint.All) {
        found = [...newer, ...found.filter((address) => !isV6(address)).map((address) => `::ffff:${address}`)];
      } else found = newer;
    }
    done(found.length ? 0 : EAI_NODATA, sortAddresses(found));
  };
  if (parseIPv4(name) || parseIPv6(name)) return whenReady(() => finish([name]));
  const lower = name.toLowerCase().replace(/\.$/, '');
  const known = readHosts().filter(({ address, names }) =>
    names.some((other) => other.toLowerCase() === lower) && wanted.includes(isV6(address) ? 6 : 4));
  if (known.length) return whenReady(() => finish(known.map(({ address }) => address)));
  // This name has to work even without the file.
  if (/^(.*\.)?localhost$/.test(lower)) return whenReady(() => finish(['::1', '127.0.0.1']));

  const configuration = readConfiguration();
  const { search, dots } = configuration;
  const longer = search.filter((domain) => domain !== '.').map((domain) => `${lower}.${domain}`);
  const isLikelyWhole = lower.split('.').length - 1 >= dots;
  const names = name.endsWith('.') ? [lower] : isLikelyWhole ? [lower, ...longer] : [...longer, lower];
  let hasTrouble = false;
  let exists = false;
  const tryNext = (): void => {
    const candidate = names.shift();
    if (candidate === undefined) return done(hasTrouble ? EAI_AGAIN : exists ? EAI_NODATA : EAI_NONAME, []);
    const found: string[] = [];
    let left = wanted.length;
    for (const kind of wanted) {
      const type = kind === 6 ? Type.AAAA : Type.A;
      resolve(configuration, candidate, type, (outcome) => {
        if (typeof outcome !== 'string') {
          for (const entry of outcome) if (entry.type === type && entry.size === (kind === 6 ? 16 : 4)) found.push(readAddress(entry));
          exists = true;
        } else if (outcome === 'ENODATA') exists = true;
        else if (outcome !== 'ENOTFOUND' && outcome !== 'EBADNAME') hasTrouble = true;
        if (--left) return;
        if (found.length) finish(found);
        else tryNext();
      }, true);
    }
  };
  tryNext();
}

/** The name under which one asks for the name of an address. */
export function reverseName(address: string): string {
  const old = parseIPv4(address);
  if (old) return `${old.toReversed().join('.')}.in-addr.arpa`;
  const digits = [...parseIPv6(address)!].flatMap((byte) => [byte & 15, byte >> 4].map((digit) => digit.toString(16)));
  const pairs: string[] = [];
  for (let index = digits.length - 2; index >= 0; index -= 2) pairs.push(digits[index]!, digits[index + 1]!);
  return `${pairs.join('.')}.ip6.arpa`;
}

/** The name of a service for a port, from `/etc/services`. */
export const serviceOf = (port: number): string =>
  lines('/etc/services').find(([, where]) => where === `${port}/tcp`)?.[0] ?? String(port);

export { EAI_AGAIN, EAI_NODATA, EAI_NONAME, readAddress };
