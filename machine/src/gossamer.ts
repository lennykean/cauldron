// Gossamer, the virtual network of a machine, as JavaScript sees it.
//
// Connections between containers never come here: the kernel joins the two ends.
// JavaScript is the other end of everything else:
//
// - Outgoing: a program opens a connection to an address that no container has,
//   sends a UDP packet there, or looks up a name. Gossamer calls `outside`.
// - Incoming: something outside wants to reach a port of a container, such as a
//   published port or an app preview. It calls `connect`.
// - Local: a program opens a Unix socket whose server is JavaScript, such as the
//   Docker API at /var/run/docker.sock. The server calls `openSocket`.
//
// Everything here runs on the thread that has the kernel, which is a worker.
// To use it from another thread, transfer the two streams of a `Connection`.
//
// ## Without a kernel
//
// `StubGossamer` in gossamer-stub.ts has the same interface and needs no kernel. A
// test plays the part of the programs in the containers:
//
//   const gossamer = new StubGossamer();
//   gossamer.addContainer('c1', [{ network: 'app', address: '172.18.0.2', prefixLength: 16,
//     gateway: '172.18.0.1', mac: '02:42:ac:12:00:02', names: ['web'] }]);
//   gossamer.outside = theCodeToTest;
//
//   const web = gossamer.program('c1');
//   const connection = await web.connect('93.184.216.34', 80); // Arrives at outside.connection.
//   const answer = await web.query('127.0.0.11', 53, dnsMessage); // Arrives at outside.lookup.
//   web.listen(8080, (connection) => { ... });
//   const preview = await gossamer.connect('c1', 8080); // Arrives at that function.
//
//   await gossamer.openSocket('c1', '/var/run/docker.sock', theServerToTest);
//   const api = await web.open('/var/run/docker.sock'); // Arrives at the server.

import type { Carrier, NetworkConnection } from './types.ts';

/** An address and a port. An IPv6 address has no brackets. */
export interface Endpoint {
  address: string;
  port: number;
}

/** What can go wrong, with the names that Linux has for it. */
export type NetworkErrorCode =
  | 'ECONNREFUSED'
  | 'ECONNRESET'
  | 'EHOSTUNREACH'
  | 'ENETUNREACH'
  | 'ETIMEDOUT'
  | 'EACCES'
  | 'EADDRINUSE'
  | 'EINVAL'
  | 'ENOENT'
  | 'ENOTDIR'
  | 'EROFS';

export class NetworkError extends Error {
  readonly code: NetworkErrorCode;

  constructor(code: NetworkErrorCode, message: string = code) {
    super(message);
    this.name = 'NetworkError';
    this.code = code;
  }
}

/**
 * One end of a connection. A program in a container has the other end.
 *
 * Each direction ends on its own, as in TCP. The connection is over when both
 * have ended. Whoever gets a connection has to end both, or call `reset`.
 */
export interface Duplex {
  /**
   * What the program sends. While nobody reads, the program has to wait once the
   * buffer is full. It ends when the program ends its side. It fails with
   * ECONNRESET if the connection breaks. Cancelling it throws away what still
   * arrives.
   */
  readonly readable: ReadableStream<Uint8Array>;
  /**
   * What the program receives. Wait for `ready` or for `write`, so that a slow
   * program does not fill the memory. Closing it is the end of the input for the
   * program. Aborting it is the same as `reset`.
   */
  readonly writable: WritableStream<Uint8Array>;
  /** Resolves when the connection is over, for whatever reason. Never fails. */
  readonly closed: Promise<void>;
  /** Breaks the connection. The program gets ECONNRESET. */
  reset(): void;
}

/** A TCP connection. */
export interface Connection extends Duplex {
  readonly local: Endpoint;
  /** The program's end. */
  readonly remote: Endpoint;
}

/** A connection that a program made to a Unix socket of JavaScript. */
export interface LocalConnection extends Duplex {
  /** Who connected, as SO_PEERCRED reports it. The numbers are those in the container. */
  readonly program: { readonly pid: number; readonly uid: number; readonly gid: number };
}

/** A Unix socket in a container whose server is JavaScript. */
export interface SocketFile {
  /** Accepts no more connections, and removes the file. Connections that exist go on. */
  close(): void;
}

export interface SocketPort {
  readonly port: number;
  /** Accepts no more connections. Connections that exist go on. */
  close(): void;
}

export interface SocketFileOptions {
  /** The permissions. Whoever may write to the file can connect. Usually 0o660, as for Docker's. */
  mode?: number;
  /** Who the file belongs to. Usually root. */
  uid?: number;
  gid?: number;
}

/** A program wants to connect to an address that no container has. */
export interface OutgoingConnection {
  /** The ID of the container. */
  readonly container: string;
  /** Where the program wants to go. */
  readonly to: Endpoint;
  /** The name that the container looked up to get this address, if `remember` was told. */
  readonly name: string | null;
  /** The program's end. */
  readonly from: Endpoint;
  /** Aborted when the program gives up before there is an answer. */
  readonly signal: AbortSignal;
  /** Says what carries it to the outside, for the picture of all connections. This has to come before the answer. */
  carriedBy(carrier: Carrier): void;
  /** The connection exists from here on. The program's `connect` succeeds. */
  accept(): Connection;
  /** The program's `connect` fails with this error. */
  refuse(error: NetworkErrorCode): void;
}

/** A program sent a UDP packet to an address that no container has. */
export interface OutgoingDatagram {
  readonly container: string;
  readonly to: Endpoint;
  /** As for `OutgoingConnection`. */
  readonly name: string | null;
  /** The program's end. The same one means the same socket, for as long as it is open. */
  readonly from: Endpoint;
  readonly data: Uint8Array;
  /** As for `OutgoingConnection`. */
  carriedBy(carrier: Carrier): void;
  /**
   * Sends a packet back that comes from `to`. This can be done any number of
   * times. It does nothing once the program has closed its socket.
   */
  reply(data: Uint8Array): void;
  /** Tells the program that this did not work. Its next call on the socket fails. */
  refuse(error: NetworkErrorCode): void;
}

/** A name lookup that a program sent to 127.0.0.11, over UDP or TCP. */
export interface Lookup {
  readonly container: string;
  /** A DNS message. For TCP, without the length in front of it. */
  readonly query: Uint8Array;
  /** The longest answer that fits. A longer one has to be cut off, with the TC bit set. */
  readonly limit: number;
}

/** A program sent a ping to an address that no container has. */
export interface OutgoingPing {
  readonly container: string;
  readonly address: string;
  readonly name: string | null;
}

/**
 * The way out. Whoever implements this decides what containers can reach.
 *
 * None of these may throw. If they do, the program sees the same as when nobody
 * answers: the connection is refused, the packet is lost.
 */
export interface Outside {
  /** Has to call `accept` or `refuse`, now or later. The program waits until then. */
  connection(connection: OutgoingConnection): void;
  /** Can do nothing at all, as if the packet got lost. */
  datagram(datagram: OutgoingDatagram): void;
  /** Resolves to a DNS message, or to null to say nothing. */
  lookup(lookup: Lookup): Promise<Uint8Array | null>;
  /** Resolves to whether there was an answer. Without this function, there is none. */
  ping?(ping: OutgoingPing): Promise<boolean>;
}

export interface ConnectOptions {
  /**
   * Where the connection comes from, as the program sees it. Normally that is the
   * gateway of the container's network, as for a published port in Docker.
   */
  from?: Endpoint;
  /**
   * Also try servers that only listen on 127.0.0.1 or ::1. Published ports do not
   * do that in Docker. It is for app previews, because many development servers
   * listen there.
   */
  loopback?: boolean;
  /** The port on the PC that this comes in through, for the picture of all connections. */
  published?: number;
  /** What carries it from the PC, for the same picture. */
  through?: Carrier;
}

/** UDP packets between one place outside and one port of a container. */
export interface DatagramFlow {
  send(data: Uint8Array): void;
  /** Called for each packet that the program sends back. */
  onData: ((data: Uint8Array) => void) | null;
  close(): void;
}

/** A port that a program waits on. */
export interface ListeningPort {
  protocol: 'tcp' | 'udp';
  /** `0.0.0.0` or `::` means all addresses. */
  address: string;
  port: number;
}

export interface Gossamer {
  /** Everything that leaves the containers goes here. While it is null, nothing gets out. */
  outside: Outside | null;

  /**
   * Connects to a TCP port of a container. Fails with ECONNREFUSED if no program
   * listens there, and with ENETUNREACH if there is no such container.
   */
  connect(container: string, port: number, options?: ConnectOptions): Promise<Connection>;

  /** Sends UDP packets to a port of a container, and gets the answers. */
  datagrams(container: string, port: number, options?: ConnectOptions): DatagramFlow;

  /**
   * Opens a Unix socket at an absolute path in a container, and calls `accept` for
   * each program that connects to it. The program's `connect` succeeds at once, as
   * with every Unix socket.
   *
   * The container has to exist, but nothing has to run in it yet: call this before
   * its first program starts, if that needs the socket. Folders that are missing are
   * created. A socket that was left at this path is replaced, and so is a link or an
   * empty file: images have one there for Docker, which mounts the socket over it.
   * Fails with EADDRINUSE if there is anything else. Removing the container closes the
   * socket.
   */
  openSocket(
    container: string,
    path: string,
    accept: (connection: LocalConnection) => void,
    options?: SocketFileOptions,
  ): Promise<SocketFile>;

  /**
   * Waits on a TCP port of 127.0.0.1 in a container, and calls `accept` for each program that connects. Port 0 means
   * any that is free. Fails with EADDRINUSE if somebody has it. It is not in `listening`, because no
   * program of the container is behind it. Removing the container closes it.
   *
   * Only programs of this container get there. For those of another one that shares its network, nobody listens.
   */
  waitOnPort(container: string, port: number, accept: (connection: LocalConnection) => void): Promise<SocketPort>;

  /**
   * The addresses of a name, as this container sees it: other containers in the
   * same networks, and itself. Empty if it is not the name of a container. The
   * server for name lookups should ask here first.
   */
  resolve(container: string, name: string): string[];

  /** The name of the container with this address, for lookups in reverse, or null. */
  nameOf(container: string, address: string): string | null;

  /**
   * Does one of its networks have a gateway? Without one, nothing may get from this
   * container to the outside, not even the names that it wants to look up there.
   */
  hasWayOut(container: string): boolean;

  /** Is this the gateway of one of its networks? In Docker, that is the PC. */
  isGateway(container: string, address: string): boolean;

  /**
   * Notes that a container was told this address for a name. Connections there
   * then come with the name. The last name counts. The server for name lookups
   * calls this for every answer about the outside.
   */
  remember(container: string, name: string, address: string): void;

  /** The ports that programs in a container wait on right now, without those of others that share its network. */
  listening(container: string): ListeningPort[];

  /** Calls `report` when a container's ports change. Returns a function that ends this. */
  watchPorts(report: (container: string) => void): () => void;

  /**
   * Whether connections to 127.0.0.1 go to `outside` if nothing listens there in
   * the container. Without this, they are refused at once, as everywhere.
   */
  shareLoopback(container: string, isShared: boolean): void;

  // --- For the machine ---------------------------------------------------------

  /**
   * Gives a container its connections. Only then does it have more than loopback.
   * `slot` is the number of the container in the kernel.
   */
  addContainer(container: string, networks: NetworkConnection[], slot?: number): void;
  /**
   * From now on, a container has the network of another one: the same addresses, the same loopback
   * and the same ports. None of its programs may run. The other one can end and start again.
   */
  share(container: string, owner: string): void;
  /** Ends all connections of a container that is gone. */
  removeContainer(container: string): void;
  /** `docker network connect` and `disconnect`. They work while the container runs. */
  join(container: string, connection: NetworkConnection): void;
  leave(container: string, network: string): void;
}

/** How many names from outside to keep for each container. */
const MAX_REMEMBERED = 10_000;

export interface SavedNames {
  containers: [container: string, connections: NetworkConnection[]][];
  sharing: [container: string, owner: string][];
  outside: [container: string, names: [address: string, name: string][]][];
}

/**
 * Which container has which names and addresses. Only containers in the same
 * network know each other.
 */
export class Names {
  readonly #containers = new Map<string, NetworkConnection[]>();
  /** Those that have the network of another one, which can be gone. */
  readonly #sharing = new Map<string, string>();
  /** By container and address. */
  readonly #outside = new Map<string, Map<string, string>>();

  has(container: string): boolean {
    return this.#containers.has(container);
  }

  add(container: string, networks: NetworkConnection[]): void {
    this.#containers.set(container, [...networks]);
  }

  remove(container: string): void {
    this.#containers.delete(container);
    this.#sharing.delete(container);
    this.#outside.delete(container);
  }

  share(container: string, owner: string): void {
    this.#sharing.set(container, owner);
  }

  isSharing(container: string): boolean {
    return this.#sharing.has(container);
  }

  /** Fails if this is not a container with a network of its own. */
  checkOwn(container: string): void {
    this.#of(container);
  }

  join(container: string, connection: NetworkConnection): void {
    this.leave(container, connection.network);
    this.#of(container).push(connection);
  }

  leave(container: string, network: string): void {
    this.#containers.set(
      container,
      this.#of(container).filter((connection) => connection.network !== network),
    );
  }

  /** The connections of a container, or of the one whose network it has. */
  connections(container: string): readonly NetworkConnection[] {
    const owner = this.#sharing.get(container);
    return owner === undefined ? (this.#containers.get(container) ?? []) : this.connections(owner);
  }

  resolve(container: string, name: string): string[] {
    const wanted = name.replace(/\.$/, '').toLowerCase();
    const found: string[] = [];
    for (const { network, links = [] } of this.connections(container)) {
      const linked = links.filter(([name]) => name.toLowerCase() === wanted).map(([, other]) => other.toLowerCase());
      for (const connections of this.#containers.values()) {
        for (const other of connections) {
          if (other.network !== network) continue;
          // Docker also answers for the name followed by that of the network. A link wins over the names of others.
          const matches = other.names.some((known) =>
            linked.length > 0
              ? linked.includes(known.toLowerCase())
              : [known, `${known}.${other.networkName ?? network}`].some((known) => known.toLowerCase() === wanted));
          if (matches && !found.includes(other.address)) found.push(other.address);
        }
      }
    }
    return found;
  }

  hasWayOut(container: string): boolean {
    return this.connections(container).some(({ gateway }) => gateway !== null);
  }

  isGateway(container: string, address: string): boolean {
    return this.connections(container).some(({ gateway }) => gateway === address);
  }

  nameOf(container: string, address: string): string | null {
    for (const { network } of this.connections(container)) {
      for (const connections of this.#containers.values()) {
        const other = connections.find((other) => other.network === network && other.address === address);
        if (other?.names[0]) return `${other.names[0]}.${other.networkName ?? network}`;
      }
    }
    return null;
  }

  /** The container with this address in a network, or null. */
  containerIn(network: string, address: string): string | null {
    for (const [container, connections] of this.#containers) {
      if (connections.some((other) => other.network === network && other.address === address)) return container;
    }
    return null;
  }

  remember(container: string, name: string, address: string): void {
    let names = this.#outside.get(container);
    if (!names) this.#outside.set(container, (names = new Map()));
    names.delete(address); // So that it becomes the newest one.
    names.set(address, name.replace(/\.$/, ''));
    if (names.size > MAX_REMEMBERED) names.delete(names.keys().next().value!);
  }

  /** The name outside that led to this address. */
  remembered(container: string, address: string): string | null {
    return this.#outside.get(container)?.get(address) ?? null;
  }

  /** For a moment of the machine. */
  save(): SavedNames {
    return {
      containers: [...this.#containers].map(([id, connections]) => [id, [...connections]]),
      sharing: [...this.#sharing],
      outside: [...this.#outside].map(([id, names]) => [id, [...names]]),
    };
  }

  restore({ containers, sharing, outside }: SavedNames): void {
    this.#containers.clear();
    this.#sharing.clear();
    this.#outside.clear();
    for (const [id, owner] of sharing) this.#sharing.set(id, owner);
    for (const [id, connections] of containers) this.#containers.set(id, [...connections]);
    for (const [id, names] of outside) this.#outside.set(id, new Map(names));
  }

  #of(container: string): NetworkConnection[] {
    const connections = this.#containers.get(container);
    if (!connections) throw new NetworkError('EINVAL', `There is no container ${container}`);
    if (this.isSharing(container)) throw new NetworkError('EINVAL', `${container} has the network of another container`);
    return connections;
  }
}
