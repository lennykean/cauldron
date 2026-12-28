// Docker's name server, at 127.0.0.11 in every container.
//
// It knows the containers in the same networks. Names outside go to
// cauldron-bridge. While that is off, nobody can look them up, and they get a
// placeholder (placeholders.ts), so that programs go on and connect.
//
// Clients differ in what they do with an answer. These rules keep them fast:
//
// - Every question gets an answer, also those about IPv6. musl and glibc ask
//   for IPv4 and IPv6 at the same time and wait for both.
// - Both questions about a name get the same code. musl believes the first one
//   that says "no such name", even if the other one has an address.
// - "Failure" is only for when it can work later. glibc gives up at once, but
//   musl asks again and then waits for 5 seconds.
//
// In /etc/resolv.conf, a container has `nameserver 127.0.0.11` and `options
// ndots:0`, as in Docker. With that, clients ask for `db` as it is, without
// trying a search domain first.

import { AddressPolicy, isV6 } from './addresses.ts';
import {
  CODE,
  REASON,
  TYPE,
  limitFor,
  readQuery,
  reverseAddress,
  shorten,
  writeAnswer,
  writeError,
  type Answer,
  type Query,
} from './dns-message.ts';
import type { Lookup, Gossamer } from './gossamer.ts';
import type { Placeholders } from './placeholders.ts';
import { BlockedError, LookupError, type WayOut } from './way-out.ts';

/** What Docker writes to /etc/resolv.conf in a network with name lookups. */
export const RESOLV_CONF = 'nameserver 127.0.0.11\noptions ndots:0\n';

/** How long clients may remember an address, in seconds. Containers can come and go, and so can the bridge. */
const INSIDE_TTL = 5;
const OUTSIDE_TTL = 60;
/** How long to remember that a name does not exist. It may be created right after somebody asked. */
const MISSING_TTL = 5;
const MAX_REMEMBERED = 1000;

/** How long to wait for a client to fall back from a service record to the plain host name. */
const SERVICE_FALLBACK_MS = 500;

/** Endings of names that are never on the internet. Without the bridge, they lead nowhere. */
const NOT_PUBLIC = /\.(local|internal|invalid|test|onion|home\.arpa)$/;

const PUBLIC_ONLY = new AddressPolicy();

export interface NameServerOptions {
  gossamer: Pick<Gossamer, 'resolve' | 'nameOf' | 'hasWayOut' | 'remember'>;
  placeholders: Placeholders;
  /** Names that Cauldron has itself, with their addresses. The first name of an address is the one for lookups in reverse. */
  own?: Record<string, string>;
  /** The gateway itself answers what this container sends to a server with this name, also if nobody else knows it. */
  isServed?: (container: string, name: string) => boolean;
  /** The bridge, or null while it is off. */
  way: () => Promise<WayOut | null>;
  /** Called when a program asked for something that it cannot get. The error is null if the bridge is off. */
  onRefused?: (container: string, name: string, error: BlockedError | null) => void;
  /** Called when no name server answers, so probably the PC has no network. */
  onNoAnswer?: (container: string, name: string) => void;
}

/** What is known about a name outside. */
type Result = { code: number; addresses: string[]; blocked?: BlockedError; hasNoAnswer?: boolean };

export class NameServer {
  readonly #options: NameServerOptions;
  readonly #own: Map<string, string>;
  /** Also answers that are still on their way, so that everybody who asks in the meantime waits for the same one. */
  readonly #remembered = new Map<string, { way: WayOut; until: number; result: Promise<Result> }>();
  /** Service lookups without the bridge wait briefly in case the client falls back to the plain host name. */
  readonly #pendingServices = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: NameServerOptions) {
    this.#options = options;
    this.#own = new Map(Object.entries(options.own ?? {}));
  }

  /** Drops any waiting service-discovery notices. */
  clearPending(): void {
    for (const timer of this.#pendingServices.values()) clearTimeout(timer);
    this.#pendingServices.clear();
  }

  close(): void {
    this.clearPending();
  }

  /** Answers a DNS message. Returns null if it is not a question. */
  async lookup({ container, query: message, limit }: Lookup): Promise<Uint8Array | null> {
    const query = readQuery(message);
    if (query === null) return null;
    if (query === 'badFormat') return writeError(message, CODE.badFormat);
    const longest = limitFor(query, limit);
    const answer = await this.#answer(container, query, message);
    return answer instanceof Uint8Array ? shorten(query, answer, longest) : writeAnswer(query, answer, longest);
  }

  async #answer(container: string, query: Query, message: Uint8Array): Promise<Answer | Uint8Array> {
    if (query.opcode !== 0 || query.class !== 1) return { code: CODE.notImplemented };
    const isAddress = query.type === TYPE.A || query.type === TYPE.AAAA;
    if (isAddress && !query.name.startsWith('_')) this.#cancelPending(container, query.name);
    const inside = this.#inside(container, query);
    if (inside) return inside;
    // Otherwise a container without a way out could tell somebody something with the names that
    // it asks for. Docker had this problem: CVE-2024-29018.
    if (!this.#options.gossamer.hasWayOut(container)) return { code: CODE.noSuchName };
    const way = await this.#options.way();
    if (!way) return this.#withoutBridge(container, query);
    this.clearPending();
    return isAddress ? this.#address(container, query, way) : passOn(message, way);
  }

  /** What this machine knows itself, or null. */
  #inside(container: string, { name, type }: Query): Answer | null {
    if (type === TYPE.PTR) return this.#reverse(container, name);
    const plain = name.toLowerCase();
    // A container comes first, also if somebody has called theirs `scry`.
    let addresses = this.#options.gossamer.resolve(container, plain);
    if (addresses.length === 0 && this.#own.has(plain)) addresses = [this.#own.get(plain)!];
    if (addresses.length === 0 && /(^|\.)localhost$/.test(plain)) addresses = ['127.0.0.1', '::1'];
    if (addresses.length) {
      // There can be nothing else about these names, such as a mail server.
      const records = addresses.filter((address) => type === (isV6(address) ? TYPE.AAAA : TYPE.A) || type === TYPE.ANY);
      return { code: CODE.ok, records: shuffle(records), ttl: INSIDE_TTL };
    }
    // A single word can only be a container, and there is none with that name now.
    const isAddress = type === TYPE.A || type === TYPE.AAAA;
    return isAddress && !plain.includes('.') ? { code: CODE.noSuchName } : null;
  }

  #reverse(container: string, name: string): Answer | null {
    const address = reverseAddress(name);
    if (!address) return null;
    const { gossamer, placeholders } = this.#options;
    const own = [...this.#own].find(([, known]) => known === address)?.[0];
    const isLoopback = address === '127.0.0.1' || address === '::1';
    const found = gossamer.nameOf(container, address)
      ?? own
      // Whoever cannot ask for names outside should not learn what others have asked for.
      ?? (gossamer.hasWayOut(container) ? placeholders.nameOf(address) : null)
      ?? (isLoopback ? 'localhost' : null);
    // A name in DNS has no room for longer parts, but one of a container has.
    if (found && !/[^.]{64}/.test(found)) return { code: CODE.ok, records: [found], ttl: INSIDE_TTL };
    // Nobody outside knows the names of private addresses here.
    return PUBLIC_ONLY.check(address) ? { code: CODE.noSuchName } : null;
  }

  #withoutBridge(container: string, { name, type }: Query): Answer {
    const [service] = /^(_[^.]+\.)+/.exec(name) ?? [];
    if (type === TYPE.PTR || service || (NOT_PUBLIC.test(name.toLowerCase()) && !this.#isServed(container, name))) {
      // Wait briefly before warning: optional discovery falls back to the plain name, while SRV-only clients stop here.
      if (service) {
        const host = name.slice(service.length);
        if (host) this.#deferServiceRefusal(container, host);
      }
      return { code: CODE.noSuchName };
    }
    return this.#standIn(container, name, type);
  }

  #deferServiceRefusal(container: string, host: string): void {
    const key = `${container}\0${host.toLowerCase()}`;
    const existing = this.#pendingServices.get(key);
    if (existing) clearTimeout(existing);
    else if (this.#pendingServices.size >= MAX_REMEMBERED) {
      const oldest = this.#pendingServices.keys().next().value!;
      clearTimeout(this.#pendingServices.get(oldest));
      this.#pendingServices.delete(oldest);
    }
    const timer = setTimeout(() => {
      this.#pendingServices.delete(key);
      this.#options.onRefused?.(container, host, null);
    }, SERVICE_FALLBACK_MS);
    (timer as { unref?: () => void }).unref?.();
    this.#pendingServices.set(key, timer);
  }

  #cancelPending(container: string, host: string): void {
    const key = `${container}\0${host.toLowerCase()}`;
    const timer = this.#pendingServices.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.#pendingServices.delete(key);
  }

  #isServed(container: string, name: string): boolean {
    return this.#options.isServed?.(container, name.toLowerCase()) ?? false;
  }

  #standIn(container: string, name: string, type: number): Answer {
    const { gossamer, placeholders } = this.#options;
    if (type !== TYPE.A) return { code: CODE.ok };
    const address = placeholders.addressOf(name, container);
    if (!address) return { code: CODE.failure };
    gossamer.remember(container, name, address);
    return { code: CODE.ok, records: [address], ttl: INSIDE_TTL };
  }

  async #address(container: string, { name, type }: Query, way: WayOut): Promise<Answer> {
    const { gossamer, onRefused, onNoAnswer } = this.#options;
    const { code, addresses, blocked, hasNoAnswer } = await this.#find(name.toLowerCase(), way);
    if (!addresses.length && this.#isServed(container, name)) return this.#standIn(container, name, type);
    if (blocked) onRefused?.(container, name, blocked);
    if (hasNoAnswer) onNoAnswer?.(container, name);
    for (const address of addresses) gossamer.remember(container, name, address);
    return {
      code,
      // Containers have no IPv6. But the name exists, and the client has to know that.
      records: type === TYPE.A ? addresses : [],
      ttl: OUTSIDE_TTL,
      reason: blocked && { code: REASON.blocked, text: blocked.message },
    };
  }

  #find(name: string, way: WayOut): Promise<Result> {
    const known = this.#remembered.get(name);
    if (known?.way === way && known.until > Date.now()) return known.result;
    const result = ask(name, way);
    const entry = { way, until: Infinity, result };
    this.#remembered.delete(name); // So that it becomes the newest one.
    this.#remembered.set(name, entry);
    if (this.#remembered.size > MAX_REMEMBERED) this.#remembered.delete(this.#remembered.keys().next().value!);
    void result.then(({ code }) => {
      const seconds = code === CODE.ok ? OUTSIDE_TTL : code === CODE.noSuchName ? MISSING_TTL : 0;
      entry.until = Date.now() + seconds * 1000;
    });
    return result;
  }
}

async function ask(name: string, way: WayOut): Promise<Result> {
  try {
    return { code: CODE.ok, addresses: await way.lookup(name) };
  } catch (error) {
    if (error instanceof BlockedError) return { code: CODE.ok, addresses: [], blocked: error };
    const why = error instanceof LookupError ? error.code : 'EAGAIN';
    return { code: why === 'ENOTFOUND' ? CODE.noSuchName : CODE.failure, addresses: [], hasNoAnswer: why === 'ENETUNREACH' };
  }
}

/** Every other type of record goes to a real name server as it is. */
function passOn(message: Uint8Array, way: WayOut): Promise<Answer | Uint8Array> {
  return way.query(message).catch(() => ({ code: CODE.failure }));
}

/** A name with several containers leads to another one each time, which spreads the work. */
function shuffle<T>(list: T[]): T[] {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j]!, list[i]!];
  }
  return list;
}
