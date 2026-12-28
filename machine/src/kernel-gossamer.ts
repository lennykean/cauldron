// Gossamer with the kernel's programs at the other end. gossamer.ts says how to use it, and
// docs/machine.md describes the kernel's functions, under "Gossamer".
//
// The kernel has a number for everything that belongs to this side: the ends of
// connections, and Unix sockets that JavaScript has opened. When something about one of
// them changes, the doorbell rings, and `answer` finds out what it is.

import { parseAddress } from './addresses.ts';
import { ByteQueue } from './byte-queue.ts';
import { CARRIERS, ConnectionList } from './connections.ts';
import {
  Names,
  NetworkError,
  type Connection,
  type ConnectOptions,
  type DatagramFlow,
  type Endpoint,
  type Gossamer,
  type ListeningPort,
  type LocalConnection,
  type NetworkErrorCode,
  type Outside,
  type SavedNames,
  type SocketFile,
  type SocketFileOptions,
  type SocketPort,
} from './gossamer.ts';
import { Details, End, readEndpoint } from './kernel-end.ts';
import type { Host, Kernel } from './kernel.ts';
import { nextTurn } from './next-turn.ts';
import type { Carrier, NetworkConnection, Traffic } from './types.ts';

/** What `gossamer_next` returns. */
const NOTHING = 0;
const CHANGED = 1;
const ASKED = 2;
const ACCEPTED = 3;
const DATAGRAM = 4;
const PING = 5;
const PORTS = 6;

/** Linux's numbers for errors. */
const ERRORS: Record<NetworkErrorCode, number> = {
  ENOENT: 2,
  EACCES: 13,
  ENOTDIR: 20,
  EINVAL: 22,
  EROFS: 30,
  EADDRINUSE: 98,
  ENETUNREACH: 101,
  ECONNRESET: 104,
  ETIMEDOUT: 110,
  ECONNREFUSED: 111,
  EHOSTUNREACH: 113,
};

const NAME_SERVER = { address: '127.0.0.11', port: 53 };
/** The longest message over TCP, and the most that fits into a UDP packet. */
const MAX_MESSAGE = 65_535;
const MAX_DATAGRAM = 65_507;

/** After this many events, other work of this thread gets its turn. */
const EVENTS = 256;

/** The ports that the host uses for its own side. */
const FIRST_PORT = 49_152;

/** The kernel's structure for a port that a program waits on. */
const PORT_SIZE = 28;
const TCP = 6;

export interface SavedGossamer {
  /** The kernel's numbers for containers and networks. */
  containers: [container: string, slot: number][];
  networks: [network: string, number: number][];
  names: SavedNames;
  nextPort: number;
}

/** A Unix socket whose server is JavaScript. */
interface Server {
  container: string;
  accept: (connection: LocalConnection) => void;
}

export class KernelGossamer implements Gossamer {
  outside: Outside | null = null;
  readonly #kernel: Kernel;
  readonly #details: Details;
  readonly #names = new Names();
  /** The kernel's number for each container, and back. */
  readonly #slots = new Map<string, number>();
  readonly #containers = new Map<number, string>();
  /** The numbers that stand for networks in the kernel. */
  readonly #networks = new Map<string, number>();
  readonly #ends = new Map<number, { container: string; end: End }>();
  /** Programs that wait for an answer from outside. */
  readonly #requests = new Map<number, { container: string; abort: AbortController; giveUp: () => void }>();
  readonly #servers = new Map<number, Server>();
  readonly #flows = new Map<string, DatagramFlow>();
  readonly #watchers = new Set<(container: string) => void>();
  /** For the live view. */
  readonly connections: ConnectionList;
  #nextPort = FIRST_PORT;

  constructor(kernel: Kernel) {
    this.#kernel = kernel;
    this.#details = new Details(kernel);
    this.connections = new ConnectionList(kernel, this.#names, (slot) => this.#containers.get(slot));
  }

  // --- News from the kernel -------------------------------------------------------------

  /** Deals with what has happened. The kernel thread calls this when the doorbell rings for the network. */
  answer(): void {
    for (let count = 0; count < EVENTS; count++) {
      const news = this.#kernel.host.gossamer_next();
      if (news === NOTHING) return;
      this.#handle(news);
    }
    void nextTurn().then(() => this.answer());
  }

  #handle(news: number): void {
    const { number, container: slot } = this.#details;
    if (news === CHANGED) {
      const request = this.#requests.get(number);
      // Before there is an answer, only one thing can happen.
      if (request) request.giveUp();
      else this.#ends.get(number)?.end.look();
      return;
    }
    const container = this.#containers.get(slot);
    if (news === ASKED) this.#asked(container, number);
    else if (news === ACCEPTED) this.#accepted(number);
    else if (container === undefined) return;
    else if (news === DATAGRAM) this.#datagram(container);
    else if (news === PING) this.#ping(container);
    else if (news === PORTS) for (const report of this.#watchers) attempt(() => report(container));
  }

  #open(container: string, number: number): End {
    const end = new End(this.#kernel, this.#details, number, () => this.#ends.delete(number));
    this.#ends.set(number, { container, end });
    return end;
  }

  // --- Connections --------------------------------------------------------------------

  /** A program wants to connect to the outside. */
  #asked(container: string | undefined, number: number): void {
    const { host } = this.#kernel;
    const { from, to } = this.#details;
    const { outside } = this;
    if (container === undefined || !outside) return void host.gossamer_answer(number, ERRORS.ENETUNREACH);
    const abort = new AbortController();
    const giveUp = () => {
      this.#requests.delete(number);
      host.gossamer_close(number, 1);
      abort.abort();
    };
    const request = { container, abort, giveUp };
    this.#requests.set(number, request);
    /** Returns whether the program still waits for this. */
    const answer = (error: number): boolean => {
      // The number can already belong to another connection.
      if (this.#requests.get(number) !== request) return false;
      if (host.gossamer_answer(number, error) < 0) {
        giveUp();
        return false;
      }
      return this.#requests.delete(number);
    };
    const accept = (): Connection => {
      const isWanted = answer(0);
      const end = this.#open(container, isWanted ? number : 0);
      if (!isWanted) end.reset();
      return { ...end, local: to, remote: from };
    };
    if (isNameServer(to)) return void this.#serveLookups(container, accept());
    const isDone = attempt(() => outside.connection({
      container,
      to,
      from,
      name: this.#names.remembered(container, to.address),
      signal: abort.signal,
      carriedBy: (carrier) => {
        if (this.#requests.get(number) === request) host.gossamer_through(number, CARRIERS.indexOf(carrier));
      },
      accept,
      refuse: (code) => void answer(ERRORS[code]),
    }));
    if (!isDone) answer(ERRORS.ECONNREFUSED);
  }

  async connect(
    container: string,
    port: number,
    { from, loopback, published, through }: ConnectOptions = {},
  ): Promise<Connection> {
    const slot = this.#slots.get(container);
    if (slot === undefined) throw new NetworkError('ENETUNREACH', `There is no container ${container}`);
    // Without an address, the kernel takes the gateway.
    this.#details.from = from ?? { address: '0.0.0.0', port: this.#freePort(() => false) };
    this.#details.number = published ?? 0;
    const number = this.#kernel.host.gossamer_connect(slot, port, loopback ? 1 : 0);
    check(number, `Port ${port}`);
    const { from: local, to: remote } = this.#details;
    if (through) this.#kernel.host.gossamer_through(number, CARRIERS.indexOf(through));
    return { ...this.#open(container, number), local, remote };
  }

  // --- Unix sockets -------------------------------------------------------------------

  async openSocket(
    container: string,
    path: string,
    accept: (connection: LocalConnection) => void,
    { mode = 0o660, uid = 0, gid = 0 }: SocketFileOptions = {},
  ): Promise<SocketFile> {
    const { host } = this.#kernel;
    const slot = this.#slots.get(container);
    if (slot === undefined) throw new NetworkError('EINVAL', `There is no container ${container}`);
    if (!path.startsWith('/')) throw new NetworkError('EINVAL', `${path} is not an absolute path`);
    const number = this.#kernel.withBytes(path, (address, length) =>
      host.gossamer_listen(slot, address, length, mode, uid, gid));
    check(number, path);
    const server: Server = { container, accept };
    this.#servers.set(number, server);
    return {
      close: () => {
        // The container may be gone, and somebody else may have the number.
        if (this.#servers.get(number) !== server) return;
        this.#servers.delete(number);
        host.gossamer_close(number, 0);
        this.#kernel.withBytes(path, (address, length) => host.gossamer_remove_file(slot, address, length));
      },
    };
  }

  async waitOnPort(container: string, port: number, accept: (connection: LocalConnection) => void): Promise<SocketPort> {
    const slot = this.#slots.get(container);
    if (slot === undefined) throw new NetworkError('EINVAL', `There is no container ${container}`);
    const number = check(this.#kernel.host.gossamer_listen_on(slot, port), `Port ${port}`);
    const server: Server = { container, accept };
    this.#servers.set(number, server);
    return {
      port: this.#details.to.port,
      close: () => {
        // As above.
        if (this.#servers.get(number) !== server) return;
        this.#servers.delete(number);
        this.#kernel.host.gossamer_close(number, 0);
      },
    };
  }

  #accepted(number: number): void {
    const { listener, program } = this.#details;
    const server = this.#servers.get(listener);
    if (!server) return this.#kernel.host.gossamer_close(number, 1);
    const end = this.#open(server.container, number);
    if (!attempt(() => server.accept({ ...end, program }))) end.reset();
  }

  // --- Packets ------------------------------------------------------------------------

  #datagram(container: string): void {
    const { from, to } = this.#details;
    const data = this.#details.copyData();
    if (isNameServer(to)) return void this.#lookUp(container, from, data);
    const flow = this.#flows.get(keyOf(container, to));
    if (flow) return void attempt(() => flow.onData?.(data));
    attempt(() => this.outside?.datagram({
      container,
      to,
      from,
      name: this.#names.remembered(container, to.address),
      data,
      carriedBy: (carrier) => this.#noteCarrier(container, from, to, carrier),
      reply: (data) => this.#deliver(container, to, from, data),
      refuse: (code) => this.#tell(container, from, to, (host, slot) => host.gossamer_fail(slot, ERRORS[code])),
    }));
  }

  /** Tells the kernel something about the packets that a program sends from one address to the other. */
  #tell(container: string, from: Endpoint, to: Endpoint, say: (host: Host, slot: number) => void): void {
    const slot = this.#slots.get(container);
    if (slot === undefined) return;
    [this.#details.from, this.#details.to] = [from, to];
    say(this.#kernel.host, slot);
  }

  #noteCarrier(container: string, from: Endpoint, to: Endpoint, carrier: Carrier): void {
    if (!this.connections.isWatching) return;
    this.#tell(container, from, to, (host, slot) => host.gossamer_packets_through(slot, CARRIERS.indexOf(carrier)));
  }

  /**
   * Gives a packet to a program. If nobody waits for it, it is lost, as usual with UDP. `published`
   * is the port on the PC that it came to.
   */
  #deliver(container: string, from: Endpoint, to: Endpoint, data: Uint8Array, { isPing = false, published = 0 } = {}): void {
    const { host } = this.#kernel;
    const slot = this.#slots.get(container);
    if (slot === undefined || data.length > MAX_DATAGRAM) return;
    const address = host.gossamer_packet(data.length);
    if (!address) return;
    this.#kernel.bytes(address, data.length).set(data);
    [this.#details.from, this.#details.to] = [from, to];
    this.#details.number = published;
    host.gossamer_deliver(slot, isPing ? 1 : 0);
  }

  datagrams(container: string, port: number, { from, published, through }: ConnectOptions = {}): DatagramFlow {
    // With another gateway, a program could not answer.
    const own = this.#names.connections(container).find(({ gateway }) => gateway);
    const address = own?.gateway ?? '0.0.0.0';
    const here = from ?? {
      address,
      port: this.#freePort((port) => this.#flows.has(keyOf(container, { address, port }))),
    };
    const key = keyOf(container, here);
    const flow: DatagramFlow = {
      onData: null,
      send: (data) => {
        if (!own) return;
        const to = { address: own.address, port };
        this.#deliver(container, here, to, data, { published });
        if (through) this.#noteCarrier(container, to, here, through);
      },
      close: () => {
        if (this.#flows.get(key) === flow) this.#flows.delete(key);
      },
    };
    this.#flows.set(key, flow);
    return flow;
  }

  /** The kernel has already prepared the answer, and only wants to know if there is one. */
  #ping(container: string): void {
    const { from, to } = this.#details;
    const answer = this.#details.copyData();
    const { address } = from;
    attempt(async () => {
      const isThere = await this.outside?.ping?.({
        container,
        address,
        name: this.#names.remembered(container, address),
      });
      if (isThere) this.#deliver(container, from, to, answer, { isPing: true });
    });
  }

  // --- Name lookups -------------------------------------------------------------------

  async #lookUp(container: string, from: Endpoint, query: Uint8Array): Promise<void> {
    const answer = await this.#ask(container, query, MAX_DATAGRAM);
    if (answer) this.#deliver(container, NAME_SERVER, from, answer);
  }

  /** The same over TCP, where the length comes before each message. */
  async #serveLookups(container: string, { readable, writable, reset }: Connection): Promise<void> {
    const received = new ByteQueue();
    const writer = writable.getWriter();
    try {
      for await (const chunk of readable) {
        received.push(chunk);
        while (received.length >= 2) {
          const end = 2 + ((received.at(0) << 8) | received.at(1));
          if (received.length < end) break;
          const answer = await this.#ask(container, received.take(end).slice(2), MAX_MESSAGE);
          if (!answer) return reset();
          const message = new Uint8Array(2 + answer.length);
          message.set([answer.length >> 8, answer.length & 255]);
          message.set(answer, 2);
          await writer.write(message);
        }
      }
      await writer.close();
    } catch {
      reset();
    }
  }

  async #ask(container: string, query: Uint8Array, limit: number): Promise<Uint8Array | null> {
    try {
      return (await this.outside?.lookup({ container, query, limit })) ?? null;
    } catch (error) {
      console.error(error);
      return null;
    }
  }

  resolve(container: string, name: string): string[] {
    return this.#names.resolve(container, name);
  }

  hasWayOut(container: string): boolean {
    return this.#names.hasWayOut(container);
  }

  isGateway(container: string, address: string): boolean {
    return this.#names.isGateway(container, address);
  }

  nameOf(container: string, address: string): string | null {
    return this.#names.nameOf(container, address);
  }

  remember(container: string, name: string, address: string): void {
    this.#names.remember(container, name, address);
  }

  // --- Ports ----------------------------------------------------------------------------

  listening(container: string): ListeningPort[] {
    // Several processes can wait on the same port.
    const ports = this.ports(container).map(({ pid: _, ...port }) => port);
    const unique = new Map(ports.map((port) => [`${port.protocol} ${port.address} ${port.port}`, port]));
    return [...unique.values()];
  }

  /** Every port that a program waits on, with the first process that has it open. */
  ports(container: string): (ListeningPort & { pid: number })[] {
    const slot = this.#slots.get(container);
    if (slot === undefined) return [];
    for (let limit = 64; ; ) {
      const found = this.#kernel.with(limit * PORT_SIZE, (address) => {
        const count = check(this.#kernel.host.gossamer_ports(slot, address, limit), 'The ports');
        if (count > limit) return count;
        return Array.from({ length: count }, (_, index) => {
          const at = address + index * PORT_SIZE;
          const view = this.#kernel.view(at, PORT_SIZE);
          const protocol: ListeningPort['protocol'] = view.getUint32(0, true) === TCP ? 'tcp' : 'udp';
          return { protocol, ...readEndpoint(this.#kernel, at + 4), pid: view.getInt32(24, true) };
        });
      });
      if (typeof found === 'object') return found;
      limit = found;
    }
  }

  /** The program that has opened a TCP connection from this end, or 0 if it is gone. */
  programOf(container: string, from: Endpoint): number {
    return this.connections.clientAt(container, from)?.pid ?? 0;
  }

  watchPorts(report: (container: string) => void): () => void {
    this.#watchers.add(report);
    return () => void this.#watchers.delete(report);
  }

  shareLoopback(container: string, isShared: boolean): void {
    const slot = this.#slots.get(container);
    if (slot !== undefined) this.#kernel.host.gossamer_share_loopback(slot, isShared ? 1 : 0);
  }

  // --- Looking at it --------------------------------------------------------------------

  /** What went through each network of a container since it started, for `Usage` in types.ts. */
  traffic(container: string): { network: string; received: Traffic; sent: Traffic }[] {
    const slot = this.#slots.get(container);
    return this.#names.connections(container).flatMap(({ network }) => {
      const number = this.#networks.get(network);
      if (slot === undefined || number === undefined) return [];
      const address = this.#kernel.host.gossamer_traffic(slot, number);
      if (address <= 0) return [];
      const view = this.#kernel.view(address, 32);
      const [received, sent] = [0, 16].map((at) => ({
        bytes: Number(view.getBigUint64(at, true)),
        packets: Number(view.getBigUint64(at + 8, true)),
      })) as [Traffic, Traffic];
      return [{ network, received, sent }];
    });
  }

  /** Any port, as long as `isUsed` does not object. */
  #freePort(isUsed: (port: number) => boolean): number {
    for (let tries = FIRST_PORT; tries < 65_536; tries++) {
      const port = this.#nextPort++;
      if (this.#nextPort > 65_535) this.#nextPort = FIRST_PORT;
      if (!isUsed(port)) return port;
    }
    throw new NetworkError('EADDRINUSE', 'All ports are in use');
  }

  // --- Moments of the machine -------------------------------------------------------------

  save(): SavedGossamer {
    return {
      containers: [...this.#slots],
      networks: [...this.#networks],
      names: this.#names.save(),
      nextPort: this.#nextPort,
    };
  }

  /** The kernel is as it was then. Everything that JavaScript had a part in breaks. */
  restore({ containers, networks, names, nextPort }: SavedGossamer): void {
    this.#kernel.host.gossamer_restored();
    for (const { end } of [...this.#ends.values()]) end.lose();
    for (const { abort } of this.#requests.values()) abort.abort();
    for (const known of [this.#ends, this.#requests, this.#servers, this.#flows, this.#slots, this.#containers, this.#networks]) {
      known.clear();
    }
    for (const [id, slot] of containers) {
      this.#slots.set(id, slot);
      this.#containers.set(slot, id);
    }
    for (const [network, number] of networks) this.#networks.set(network, number);
    this.#names.restore(names);
    this.#nextPort = nextPort;
  }

  // --- Containers -----------------------------------------------------------------------

  /** Also changes the networks of a container that is there already. Then it needs no `slot`. */
  addContainer(container: string, networks: NetworkConnection[], slot = this.#slots.get(container)): void {
    if (slot === undefined) throw new NetworkError('EINVAL', `There is no number for ${container}`);
    this.#slots.set(container, slot);
    this.#containers.set(slot, container);
    if (!this.#names.has(container)) this.#names.add(container, []);
    // It has no networks of its own.
    if (this.#names.isSharing(container)) return;
    const isWanted = ({ network }: NetworkConnection) => networks.some((other) => other.network === network);
    for (const old of this.#names.connections(container)) if (!isWanted(old)) this.leave(container, old.network);
    for (const connection of networks) this.join(container, connection);
  }

  share(container: string, owner: string): void {
    const [slot, other] = [container, owner].map((id) => this.#slots.get(id));
    if (slot === undefined || other === undefined) throw new NetworkError('EINVAL', `There is no container ${owner}`);
    this.#kernel.check(this.#kernel.host.gossamer_share(slot, other), `The network of ${owner}`);
    this.#names.share(container, owner);
  }

  /** Whether the container exists. It can have ended, or not have started yet. */
  has(container: string): boolean {
    return this.#slots.has(container);
  }

  removeContainer(container: string): void {
    const slot = this.#slots.get(container);
    if (slot === undefined) return;
    if (!this.#names.isSharing(container)) {
      for (const { network } of this.#names.connections(container)) this.leave(container, network);
    }
    for (const { container: owner, giveUp } of [...this.#requests.values()]) if (owner === container) giveUp();
    for (const { container: owner, end } of [...this.#ends.values()]) if (owner === container) end.reset();
    for (const [number, server] of [...this.#servers]) {
      if (server.container !== container) continue;
      this.#servers.delete(number);
      this.#kernel.host.gossamer_close(number, 1);
    }
    for (const key of [...this.#flows.keys()]) if (key.startsWith(`${container} `)) this.#flows.delete(key);
    this.connections.keepEnded();
    this.#names.remove(container);
    this.#slots.delete(container);
    this.#containers.delete(slot);
  }

  join(container: string, connection: NetworkConnection): void {
    const slot = this.#slots.get(container);
    if (slot === undefined) throw new NetworkError('EINVAL', `There is no container ${container}`);
    this.#names.checkOwn(container);
    const { network, address, prefixLength, gateway, mac } = connection;
    const old = this.#names.connections(container).find((other) => other.network === network);
    // Only the names can change while programs use the address.
    if (old && old.address === address) return this.#names.join(container, connection);
    if (old) this.leave(container, network);
    let number = this.#networks.get(network);
    if (number === undefined) this.#networks.set(network, (number = this.#networks.size + 1));
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = mac.split(':').map((part) => parseInt(part, 16));
    const macEnd = (c << 24) | (d << 16) | (e << 8) | f;
    const result = this.#kernel.host.gossamer_join(
      slot, number, numberOf(address), prefixLength, gateway ? numberOf(gateway) : 0, (a << 8) | b, macEnd);
    this.#kernel.check(result, `The address ${address} in the network ${network}`);
    this.#names.join(container, connection);
  }

  leave(container: string, network: string): void {
    const slot = this.#slots.get(container);
    const number = this.#networks.get(network);
    if (slot === undefined || number === undefined) return;
    this.#names.checkOwn(container);
    this.#kernel.host.gossamer_leave(slot, number);
    this.#names.leave(container, network);
  }
}

/** Runs code of others. If it fails, that is their mistake, and Gossamer goes on. */
function attempt(run: () => unknown): boolean {
  try {
    const result = run();
    if (result instanceof Promise) result.catch((error) => console.error(error));
    return true;
  } catch (error) {
    console.error(error);
    return false;
  }
}

const isNameServer = ({ address, port }: Endpoint): boolean =>
  address === NAME_SERVER.address && port === NAME_SERVER.port;

const keyOf = (container: string, { address, port }: Endpoint): string => `${container} ${address} ${port}`;

/** An IPv4 address as a number. The first byte is on top. */
function numberOf(address: string): number {
  const bytes = parseAddress(address);
  if (bytes?.length !== 4) throw new NetworkError('EINVAL', `${address} is not an IPv4 address`);
  return new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
}

function check(result: number, what: string): number {
  if (result >= 0) return result;
  const code = (Object.keys(ERRORS) as NetworkErrorCode[]).find((code) => ERRORS[code] === -result);
  throw new NetworkError(code ?? 'EINVAL', `${what}: ${code ?? `error ${-result}`}`);
}
