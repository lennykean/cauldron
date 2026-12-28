// The picture of everything that is connected through Gossamer, for the live view of the
// network. The kernel has the numbers, and docs/machine.md has the layout of its records.

import type { Endpoint, Names } from './gossamer.ts';
import { readEndpoint } from './kernel-end.ts';
import type { Kernel } from './kernel.ts';
import type { Carrier, ConnectionEnd, ConnectionInfo } from './types.ts';

const RECORD_SIZE = 240;
const TCP = 6;
const UDP = 17;

/** Linux's names for the ways in which `connect` fails. */
const ERRORS: Record<number, string> = {
  13: 'EACCES',
  101: 'ENETUNREACH',
  104: 'ECONNRESET',
  110: 'ETIMEDOUT',
  111: 'ECONNREFUSED',
  113: 'EHOSTUNREACH',
};

/** The kernel only notes the number of what carries a connection to the outside, or from there. */
export const CARRIERS: readonly Carrier[] = [null, 'scry', 'cauldron-bridge'];

const decoder = new TextDecoder();

export class ConnectionList {
  readonly #kernel: Kernel;
  readonly #names: Names;
  readonly #idOf: (slot: number) => string | undefined;
  /** Those that have ended since the last `read`, and how many of them were too many. */
  #ended: ConnectionInfo[] = [];
  #missed = 0;
  isWatching = false;

  constructor(kernel: Kernel, names: Names, idOf: (slot: number) => string | undefined) {
    this.#kernel = kernel;
    this.#names = names;
    this.#idOf = idOf;
  }

  /** From now on, the kernel notes what happens, or nothing any more. */
  watch(isOn: boolean): void {
    this.#kernel.host.gossamer_watch(isOn ? 1 : 0);
    this.isWatching = isOn;
    this.#ended = [];
    this.#missed = 0;
  }

  /**
   * Those that are open, and those that have ended since the last call. `missed` is how many of
   * the latter are not there. Only while it watches.
   */
  read(): { open: ConnectionInfo[]; ended: ConnectionInfo[]; missed: number } {
    const connections = this.#fromKernel();
    const ended = [...this.#ended, ...connections.filter(({ closed }) => closed !== null)];
    const missed = this.#missed + this.#kernel.host.gossamer_missed();
    this.#ended = [];
    this.#missed = 0;
    // The kernel may still have had one in its list of open ones that has just ended.
    const gone = new Set(ended.map(({ id }) => id));
    return { open: connections.filter(({ id }) => !gone.has(id)), ended, missed };
  }

  /** The client of an open connection. */
  clientAt(container: string, { address, port }: Endpoint): ConnectionEnd | undefined {
    const all = this.#fromKernel();
    // The kernel tells this only once.
    if (this.isWatching) this.#ended.push(...all.filter(({ closed }) => closed !== null));
    const isIt = (end: ConnectionEnd) => end.container === container && end.address === address && end.port === port;
    return all.find(({ protocol, closed, client }) => protocol === 'tcp' && closed === null && isIt(client))?.client;
  }

  /** Before a container is forgotten: its connections need its ID, and the names that it has looked up. */
  keepEnded(): void {
    if (this.isWatching) ({ ended: this.#ended, missed: this.#missed } = this.read());
  }

  #fromKernel(): ConnectionInfo[] {
    let list: ConnectionInfo[] = [];
    // More can be there when the list has become longer.
    for (let limit = 64, count = Infinity; count > limit; limit = count + 16) {
      this.#kernel.with(limit * RECORD_SIZE, (address) => {
        count = this.#kernel.host.gossamer_connections(address, limit);
        if (count > limit) return;
        list = Array.from({ length: count }, (_, index) => this.#readRecord(address + index * RECORD_SIZE));
      });
      if (count <= limit) break;
    }
    return list;
  }

  #readRecord(at: number): ConnectionInfo {
    const view = this.#kernel.view(at, RECORD_SIZE);
    const count = (offset: number) => Number(view.getBigUint64(offset, true));
    const time = (offset: number) => count(offset) / 1e6;
    const when = (offset: number) => time(offset) || null;
    const protocol = view.getUint32(56, true);
    const error = view.getInt32(60, true);
    const published = view.getUint32(64, true);
    const path = decoder.decode(this.#kernel.bytes(at + 124, view.getUint32(68, true)).slice());
    const containers = [72, 76].map((offset) => this.#idOf(view.getUint32(offset, true)) ?? null);
    const end = (index: 0 | 1): ConnectionEnd => ({
      container: containers[index]!,
      pid: view.getInt32(80 + 4 * index, true) || null,
      // A name that is not a file begins with a zero byte. Everybody writes that as "@".
      ...(protocol === TCP || protocol === UDP ? this.#endpoint(at + 88 + 18 * index) : { address: path.replaceAll('\0', '@'), port: 0 }),
      name: null,
    });
    const [client, server] = [end(0), end(1)];
    if (client.container !== null && server.container === null) {
      server.name = this.#names.remembered(client.container, server.address);
    }
    return {
      id: count(0),
      protocol: protocol === TCP ? 'tcp' : protocol === UDP ? 'udp' : 'unix',
      client,
      server,
      published: published || null,
      through: CARRIERS[view.getUint32(232, true)] ?? null,
      opened: time(8),
      closed: when(16),
      error: error ? (ERRORS[error] ?? `error ${error}`) : null,
      sent: count(24),
      received: count(32),
      sentAt: when(40),
      receivedAt: when(48),
    };
  }

  #endpoint(address: number): Endpoint {
    return readEndpoint(this.#kernel, address);
  }
}
