// Gossamer without a kernel, for tests. gossamer.ts describes how to use it.
//
// A test plays the programs in the containers, through `program`. It gets the
// same behaviour as from the real one where that matters for the other side:
// slow readers hold up the writer, each direction ends on its own, and a reset
// reaches the other end.

import {
  Names,
  NetworkError,
  type Connection,
  type ConnectOptions,
  type DatagramFlow,
  type Duplex,
  type Endpoint,
  type Gossamer,
  type ListeningPort,
  type LocalConnection,
  type NetworkErrorCode,
  type Outside,
  type SocketFile,
  type SocketPort,
} from './gossamer.ts';
import type { NetworkConnection } from './types.ts';

/** How much one direction of a connection holds, as in the kernel. */
const BUFFER_SIZE = 256 * 1024;

const CONTAINER_LOOPBACK = '127.0.0.1';
const ANY = ['0.0.0.0', '::'];
const LOOKUPS = { address: '127.0.0.11', port: 53 };

const bySize = { highWaterMark: BUFFER_SIZE, size: (chunk?: Uint8Array) => chunk?.byteLength ?? 1 };

/** Creates both ends of a TCP connection. */
export function createConnection(first: Endpoint, second: Endpoint): [Connection, Connection] {
  const [here, there] = createDuplex();
  return [
    { ...here, local: first, remote: second },
    { ...there, local: second, remote: first },
  ];
}

/** Creates two ends that are connected. */
export function createDuplex(): [Duplex, Duplex] {
  const there = direction();
  const back = direction();
  const closed = Promise.all([there.over, back.over]).then(() => {});
  const reset = () => {
    there.reset();
    back.reset();
  };
  return [
    { readable: back.readable, writable: there.writable, closed, reset },
    { readable: there.readable, writable: back.writable, closed, reset },
  ];
}

function direction() {
  const over = Promise.withResolvers<void>();
  let output: ReadableStreamDefaultController<Uint8Array>;
  let input: WritableStreamDefaultController;
  let room = Promise.withResolvers<void>();
  let isOver = false;
  const end = (finish: () => void) => {
    if (isOver) return;
    isOver = true;
    finish();
    room.resolve();
    over.resolve();
  };
  const reset = () =>
    end(() => {
      const error = new NetworkError('ECONNRESET');
      output.error(error);
      input.error(error);
    });
  const readable = new ReadableStream<Uint8Array>(
    {
      start: (controller) => void (output = controller),
      pull: () => room.resolve(),
      // What still arrives is thrown away.
      cancel: () => end(() => {}),
    },
    bySize,
  );
  const writable = new WritableStream<Uint8Array>({
    start: (controller) => void (input = controller),
    async write(chunk) {
      if (isOver) return;
      output.enqueue(chunk.slice());
      while (!isOver && (output.desiredSize ?? 0) <= 0) {
        room = Promise.withResolvers();
        await room.promise;
      }
    },
    close: () => end(() => output.close()),
    abort: reset,
  });
  return { readable, writable, over: over.promise, reset };
}

type Answer = (data: Uint8Array) => void;

/** A program in a container, played by a test. */
export class StubProgram {
  readonly #gossamer: StubGossamer;
  readonly #container: string;
  #nextPort = 32768;

  constructor(gossamer: StubGossamer, container: string) {
    this.#gossamer = gossamer;
    this.#container = container;
  }

  /** Connects like a program does: to another container, or to the outside. */
  async connect(address: string, port: number, signal?: AbortSignal): Promise<Connection> {
    const from = this.#from();
    const to = { address, port };
    const other = this.#gossamer.containerAt(this.#container, address);
    if (other && !this.#gossamer.isShared(this.#container, address, port)) return this.#gossamer.reach(other, address, port, from);
    const { outside } = this.#gossamer;
    if (!outside) throw new NetworkError('ENETUNREACH');
    const answer = Promise.withResolvers<Connection>();
    const gaveUp = new AbortController();
    signal?.addEventListener('abort', () => {
      gaveUp.abort();
      answer.reject(signal.reason);
    });
    outside.connection({
      container: this.#container,
      to,
      from,
      name: this.#gossamer.names.remembered(this.#container, address),
      signal: gaveUp.signal,
      carriedBy: () => {},
      accept: () => {
        const [here, there] = createConnection(to, from);
        answer.resolve(there);
        return here;
      },
      refuse: (code: NetworkErrorCode) => answer.reject(new NetworkError(code)),
    });
    return answer.promise;
  }

  /** Connects to a Unix socket that was opened with `openSocket`. */
  async open(path: string): Promise<Duplex> {
    const accept = this.#gossamer.sockets.get(this.#container)?.get(path);
    if (!accept) throw new NetworkError('ENOENT');
    const [here, there] = createDuplex();
    const program = { pid: 1, uid: 0, gid: 0 };
    queueMicrotask(() => accept({ ...there, program }));
    return here;
  }

  /** Waits for connections on a port. Returns a function that ends this. */
  listen(port: number, accept: (connection: Connection) => void, address = '0.0.0.0'): () => void {
    return this.#gossamer.addListener(this.#container, { protocol: 'tcp', address, port }, accept);
  }

  /** Waits for UDP packets on a port. Returns a function that ends this. */
  receive(port: number, onData: (data: Uint8Array, reply: Answer) => void, address = '0.0.0.0'): () => void {
    return this.#gossamer.addReceiver(this.#container, { protocol: 'udp', address, port }, onData);
  }

  /** Sends UDP packets, and calls `onData` for each answer. */
  socket(onData: (data: Uint8Array, from: Endpoint) => void, onError: (code: NetworkErrorCode) => void = () => {}) {
    const from = this.#from();
    return {
      send: (address: string, port: number, data: Uint8Array): void => {
        const to = { address, port };
        const { outside, names } = this.#gossamer;
        const answer = (data: Uint8Array) => onData(data.slice(), to);
        if (address === LOOKUPS.address && port === LOOKUPS.port) {
          outside
            ?.lookup({ container: this.#container, query: data.slice(), limit: 65535 })
            .then((reply) => void (reply && answer(reply)));
          return;
        }
        outside?.datagram({
          container: this.#container,
          to,
          from,
          name: names.remembered(this.#container, address),
          data: data.slice(),
          carriedBy: () => {},
          reply: answer,
          refuse: onError,
        });
      },
    };
  }

  /** Sends one UDP packet and waits for one answer. */
  query(address: string, port: number, data: Uint8Array): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      this.socket(resolve, (code) => reject(new NetworkError(code))).send(address, port, data);
    });
  }

  #from(): Endpoint {
    const address = this.#gossamer.names.connections(this.#container)[0]?.address ?? CONTAINER_LOOPBACK;
    return { address, port: this.#nextPort++ };
  }
}

type Listener = ListeningPort & { accept: (connection: Connection) => void };
type Receiver = ListeningPort & { onData: (data: Uint8Array, reply: Answer) => void };

export class StubGossamer implements Gossamer {
  outside: Outside | null = null;
  readonly names = new Names();
  /** By container and path. */
  readonly sockets = new Map<string, Map<string, (connection: LocalConnection) => void>>();
  readonly #listeners = new Map<string, Set<Listener>>();
  readonly #receivers = new Map<string, Set<Receiver>>();
  readonly #watchers = new Set<(container: string) => void>();
  readonly #sharing = new Set<string>();
  #nextPort = 49152;

  /** Plays a program in this container. */
  program(container: string): StubProgram {
    return new StubProgram(this, container);
  }

  async connect(container: string, port: number, { from, loopback }: ConnectOptions = {}): Promise<Connection> {
    const connection = this.names.connections(container)[0];
    if (!this.names.has(container)) throw new NetworkError('ENETUNREACH', `There is no container ${container}`);
    from ??= { address: connection?.gateway ?? CONTAINER_LOOPBACK, port: this.#nextPort++ };
    const addresses = connection ? [connection.address] : [];
    if (loopback) addresses.push('127.0.0.1', '::1');
    for (const address of addresses) {
      try {
        return this.reach(container, address, port, from);
      } catch {
        // The next address may work.
      }
    }
    throw new NetworkError('ECONNREFUSED');
  }

  datagrams(container: string, port: number): DatagramFlow {
    const flow: DatagramFlow = {
      onData: null,
      send: (data) => {
        for (const receiver of this.#receivers.get(container) ?? []) {
          if (receiver.port === port) receiver.onData(data.slice(), (reply) => flow.onData?.(reply.slice()));
        }
      },
      close: () => void (flow.onData = null),
    };
    return flow;
  }

  async openSocket(
    container: string,
    path: string,
    accept: (connection: LocalConnection) => void,
  ): Promise<SocketFile> {
    if (!this.names.has(container)) throw new NetworkError('EINVAL', `There is no container ${container}`);
    const sockets = this.sockets.get(container) ?? new Map();
    this.sockets.set(container, sockets.set(path, accept));
    return {
      close: () => {
        if (sockets.get(path) === accept) sockets.delete(path);
      },
    };
  }

  resolve(container: string, name: string): string[] {
    return this.names.resolve(container, name);
  }

  hasWayOut(container: string): boolean {
    return this.names.hasWayOut(container);
  }

  isGateway(container: string, address: string): boolean {
    return this.names.isGateway(container, address);
  }

  nameOf(container: string, address: string): string | null {
    return this.names.nameOf(container, address);
  }

  remember(container: string, name: string, address: string): void {
    this.names.remember(container, name, address);
  }

  /** Here, `listening` has it too. */
  async waitOnPort(container: string, wanted: number, accept: (connection: LocalConnection) => void): Promise<SocketPort> {
    const port = wanted || this.#nextPort++;
    if (this.listening(container).some((other) => other.protocol === 'tcp' && other.port === port)) throw new NetworkError('EADDRINUSE');
    const program = { pid: 0, uid: 0, gid: 0 };
    const close = this.addListener(container, { protocol: 'tcp', address: '127.0.0.1', port }, (connection) => accept({ ...connection, program }));
    return { port, close };
  }

  listening(container: string): ListeningPort[] {
    const all = [...(this.#listeners.get(container) ?? []), ...(this.#receivers.get(container) ?? [])];
    return all.map(({ protocol, address, port }) => ({ protocol, address, port }));
  }

  watchPorts(report: (container: string) => void): () => void {
    this.#watchers.add(report);
    return () => void this.#watchers.delete(report);
  }

  shareLoopback(container: string, isShared: boolean): void {
    if (isShared) this.#sharing.add(container);
    else this.#sharing.delete(container);
  }

  /** Whether a connection to 127.0.0.1 leaves the container, because nothing listens there. */
  isShared(container: string, address: string, port: number): boolean {
    if (!address.startsWith('127.') || !this.#sharing.has(container)) return false;
    return !this.listening(container).some((listener) => listener.protocol === 'tcp' && listener.port === port);
  }

  addContainer(container: string, networks: NetworkConnection[]): void {
    this.names.add(container, networks);
  }

  /** Only the names and addresses. What listens on a port is still found in its own container. */
  share(container: string, owner: string): void {
    this.names.share(container, owner);
  }

  removeContainer(container: string): void {
    this.names.remove(container);
    this.sockets.delete(container);
    this.#listeners.delete(container);
    this.#receivers.delete(container);
  }

  join(container: string, connection: NetworkConnection): void {
    this.names.join(container, connection);
  }

  leave(container: string, network: string): void {
    this.names.leave(container, network);
  }

  // --- For StubProgram -----------------------------------------------------------

  /** The container that has this address, as seen from another one. */
  containerAt(from: string, address: string): string | null {
    if (/^127\./.test(address) || address === '::1') return address === LOOKUPS.address ? null : from;
    for (const { network } of this.names.connections(from)) {
      const container = this.names.containerIn(network, address);
      if (container) return container;
    }
    return null;
  }

  reach(container: string, address: string, port: number, from: Endpoint): Connection {
    for (const listener of this.#listeners.get(container) ?? []) {
      if (listener.port !== port || !(ANY.includes(listener.address) || listener.address === address)) continue;
      const [here, there] = createConnection(from, { address, port });
      queueMicrotask(() => listener.accept(there));
      return here;
    }
    throw new NetworkError('ECONNREFUSED');
  }

  addListener(container: string, port: ListeningPort, accept: Listener['accept']): () => void {
    return this.#add(this.#listeners, container, { ...port, accept });
  }

  addReceiver(container: string, port: ListeningPort, onData: Receiver['onData']): () => void {
    return this.#add(this.#receivers, container, { ...port, onData });
  }

  #add<T>(map: Map<string, Set<T>>, container: string, item: T): () => void {
    if (!map.has(container)) map.set(container, new Set());
    map.get(container)!.add(item);
    const report = () => this.#watchers.forEach((watcher) => watcher(container));
    report();
    return () => {
      map.get(container)?.delete(item);
      report();
    };
  }
}
