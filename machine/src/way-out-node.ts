// The way out in Node, for tests: sockets of this PC, within the rules of
// addresses.ts. The registry proxy in server/ follows the same rules.

import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import { AddressPolicy, isV6, normalizeAddress, type AddressRules } from './addresses.ts';
import {
  NetworkError,
  type Connection,
  type DatagramFlow,
  type Endpoint,
  type NetworkErrorCode,
} from './gossamer.ts';
import { BlockedError, HOST_ADDRESS, LookupError, type Listener, type WayOut } from './way-out.ts';

/** How long to wait for one name server, and how often to go through all of them. */
const NAME_SERVER_TIMEOUT = 2000;
const NAME_SERVER_ROUNDS = 2;
const LOOKUP_TIMEOUT = 10_000;
const PING_TIMEOUT = 5;
/** Addresses of this PC change when it joins another network. */
const REMEMBER_OWN_ADDRESSES = 5000;

/** Opens sockets on this PC, if the rules allow it. */
export class HostSockets {
  readonly #policy: AddressPolicy;
  readonly #mayReachHost: boolean;
  #own = { until: 0, addresses: new Set<string>() };

  constructor(rules: AddressRules = {}) {
    this.#policy = new AddressPolicy(rules);
    this.#mayReachHost = this.#policy.check('127.0.0.1') === null;
  }

  /** Opens a TCP connection. Either side can end its direction first. */
  async connect({ address, port }: Endpoint, signal?: AbortSignal): Promise<net.Socket> {
    if (address !== HOST_ADDRESS) return connectTo(this.check(address), port, signal);
    this.#checkHost();
    try {
      return await connectTo('127.0.0.1', port, signal);
    } catch (error) {
      // Many development servers only listen on ::1.
      if (error instanceof NetworkError && error.code === 'ECONNREFUSED') return connectTo('::1', port, signal);
      throw error;
    }
  }

  /** Returns a UDP socket that only talks to one address. */
  async packets({ address, port }: Endpoint): Promise<dgram.Socket> {
    if (address === HOST_ADDRESS) this.#checkHost();
    const target = address === HOST_ADDRESS ? '127.0.0.1' : this.check(address);
    const socket = dgram.createSocket({ type: isV6(target) ? 'udp6' : 'udp4', recvBufferSize: 1 << 20 });
    return settle(socket, 'connect', () => socket.connect(port, target), () => socket.close());
  }

  /** The IPv4 addresses of a name that may be reached. Uses the PC's own lookup, with its hosts file and VPN. */
  async lookup(name: string): Promise<string[]> {
    const plain = name.replace(/\.$/, '').toLowerCase();
    // These names only lead to addresses in the local network, and asking for one that does not exist takes 5 seconds.
    const isHopeless = plain.endsWith('.local') && !this.#mayReachHost;
    if (!plain || isHopeless) throw new LookupError('ENOTFOUND');
    let addresses: string[];
    try {
      const answer = dns.promises.lookup(plain, { all: true, family: 4 });
      addresses = (await withTimeout(answer, LOOKUP_TIMEOUT)).map(({ address }) => address);
    } catch (error) {
      throw new LookupError((error as NodeJS.ErrnoException).code === 'ENOTFOUND' ? 'ENOTFOUND' : 'EAGAIN');
    }
    const allowed = addresses.filter((address) => !this.#policy.check(address));
    if (allowed.length === 0 && addresses[0]) this.check(addresses[0]);
    return allowed;
  }

  /** Passes a DNS message on to the PC's name servers. */
  async query(message: Uint8Array): Promise<Uint8Array> {
    const query = Buffer.from(message);
    const id = query.readUInt16BE(0);
    // A number that nobody can guess, or somebody could send a wrong answer.
    query.writeUInt16BE(randomInt(65536), 0);
    const servers = dns.getServers().map(readServer);
    for (let round = 0; round < NAME_SERVER_ROUNDS; round++) {
      for (const server of servers) {
        try {
          let answer = await askOverUdp(server, query);
          if (answer[2]! & 2) answer = await askOverTcp(server, query);
          answer.writeUInt16BE(id, 0);
          return answer;
        } catch {
          // The next one may know.
        }
      }
    }
    throw new LookupError('EAGAIN', 'No name server answered');
  }

  /** Only the system's own command may send pings without administrator rights. */
  async ping(address: string): Promise<boolean> {
    if (address === HOST_ADDRESS) return this.#mayReachHost;
    const target = this.check(address);
    const timeout = { darwin: ['-t', `${PING_TIMEOUT}`], win32: ['-w', `${PING_TIMEOUT * 1000}`] }[process.platform as string];
    const once = process.platform === 'win32' ? '-n' : '-c';
    const args = [once, '1', ...(timeout ?? ['-W', `${PING_TIMEOUT}`]), target];
    const command = process.platform === 'darwin' && isV6(target) ? 'ping6' : 'ping';
    return new Promise((resolve) => {
      execFile(command, args, { timeout: (PING_TIMEOUT + 1) * 1000 }, (error) => resolve(!error));
    });
  }

  /** Opens a TCP port, only for programs on this PC. */
  async listen(at: Endpoint, accept: (socket: net.Socket) => void): Promise<net.Server> {
    const address = checkLoopback(at.address);
    const server = net.createServer({ allowHalfOpen: true, noDelay: true }, accept);
    return settle(server, 'listening', () => server.listen(at.port, address), () => server.close());
  }

  /** The same for UDP. */
  async listenPackets(at: Endpoint): Promise<dgram.Socket> {
    const address = checkLoopback(at.address);
    const socket = dgram.createSocket({ type: isV6(address) ? 'udp6' : 'udp4', recvBufferSize: 1 << 20 });
    return settle(socket, 'listening', () => socket.bind(at.port, address), () => socket.close());
  }

  /** Returns the address in its usual form, or fails with a `BlockedError`. */
  check(text: string): string {
    const address = normalizeAddress(text) ?? text;
    let blocked = this.#policy.check(address);
    // Traffic to a public address of this PC never leaves it, so the firewall treats it like loopback.
    if (!blocked && !this.#policy.allows(address) && this.#isOwn(address)) {
      blocked = { what: "one of this PC's own addresses", canAllow: true };
    }
    if (!blocked) return address;
    const { what, canAllow } = blocked;
    throw new BlockedError({ address, what, option: canAllow ? `--allow ${address}` : null });
  }

  #checkHost(): void {
    if (this.#mayReachHost) return;
    throw new BlockedError({ address: HOST_ADDRESS, what: 'this PC', option: '--allow 127.0.0.1' });
  }

  #isOwn(address: string): boolean {
    if (Date.now() > this.#own.until) {
      const all = Object.values(os.networkInterfaces()).flatMap((addresses) => addresses ?? []);
      const addresses = new Set(all.map(({ address }) => address));
      this.#own = { until: Date.now() + REMEMBER_OWN_ADDRESSES, addresses };
    }
    return this.#own.addresses.has(address);
  }
}

/** Published ports are for this PC only, whatever address the container asked for. */
function checkLoopback(address: string): string {
  if (address === '127.0.0.1' || address === '::1') return address;
  throw new NetworkError('EACCES', `Ports only open on 127.0.0.1 or ::1, not on ${address}`);
}

function connectTo(host: string, port: number, signal?: AbortSignal): Promise<net.Socket> {
  const socket = net.connect({ host, port, noDelay: true, keepAlive: true, allowHalfOpen: true });
  const giveUp = () => socket.destroy(new NetworkError('ETIMEDOUT', 'Nobody waits for it any more'));
  if (signal?.aborted) giveUp();
  signal?.addEventListener('abort', giveUp, { once: true });
  return settle(socket, 'connect', () => {}, () => socket.destroy()).finally(() => {
    signal?.removeEventListener('abort', giveUp);
  });
}

/** Waits until a socket is ready, or throws the error in the way that programs know it. */
function settle<T extends NodeJS.EventEmitter>(socket: T, event: string, start: () => void, stop: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      socket.off(event, onReady);
      stop();
      reject(toNetworkError(error));
    };
    const onReady = () => {
      socket.off('error', onError);
      resolve(socket);
    };
    socket.once('error', onError);
    socket.once(event, onReady);
    try {
      start();
    } catch (error) {
      onError(error as Error);
    }
  });
}

const KNOWN: Record<string, NetworkErrorCode> = {
  ECONNREFUSED: 'ECONNREFUSED',
  ECONNRESET: 'ECONNRESET',
  EPIPE: 'ECONNRESET',
  ECONNABORTED: 'ECONNRESET',
  EHOSTUNREACH: 'EHOSTUNREACH',
  EHOSTDOWN: 'EHOSTUNREACH',
  ENETUNREACH: 'ENETUNREACH',
  ENETDOWN: 'ENETUNREACH',
  ETIMEDOUT: 'ETIMEDOUT',
  EACCES: 'EACCES',
  EPERM: 'EACCES',
  EADDRINUSE: 'EADDRINUSE',
  EADDRNOTAVAIL: 'EADDRINUSE',
};

export function toNetworkError(error: Error): NetworkError {
  if (error instanceof NetworkError) return error;
  const code = (error as NodeJS.ErrnoException).code ?? '';
  return new NetworkError(KNOWN[code] ?? 'EINVAL', error.message);
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error('It took too long')), milliseconds);
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Reads `1.2.3.4`, `1.2.3.4:53`, `::1` or `[::1]:53`. */
function readServer(text: string): Endpoint {
  const [, bracketed, plain, port] = /^(?:\[(.+)\]|([\d.]+))(?::(\d+))?$/.exec(text) ?? [];
  return { address: bracketed ?? plain ?? text, port: Number(port ?? 53) };
}

function askOverUdp({ address, port }: Endpoint, query: Buffer): Promise<Buffer> {
  const socket = dgram.createSocket(isV6(address) ? 'udp6' : 'udp4');
  const answer = new Promise<Buffer>((resolve, reject) => {
    socket.on('error', reject);
    // Because the socket is connected, only answers of this server arrive.
    socket.on('message', (message) => {
      if (message.length >= 12 && message.readUInt16BE(0) === query.readUInt16BE(0)) resolve(message);
    });
    socket.connect(port, address, () => socket.send(query));
  });
  return withTimeout(answer, NAME_SERVER_TIMEOUT).finally(() => socket.close());
}

function askOverTcp({ address, port }: Endpoint, query: Buffer): Promise<Buffer> {
  const socket = net.connect(port, address);
  const answer = new Promise<Buffer>((resolve, reject) => {
    let received = Buffer.alloc(0);
    socket.on('error', reject);
    socket.on('end', () => reject(new Error('The connection ended too early')));
    socket.on('data', (data) => {
      received = Buffer.concat([received, data as Buffer]);
      const length = received.length >= 2 ? received.readUInt16BE(0) : Infinity;
      if (received.length >= 2 + length && length >= 12) resolve(Buffer.from(received.subarray(2, 2 + length)));
    });
    const length = Buffer.alloc(2);
    length.writeUInt16BE(query.length);
    socket.write(Buffer.concat([length, query]));
  });
  return withTimeout(answer, NAME_SERVER_TIMEOUT * 2).finally(() => socket.destroy());
}

/** How much of a connection to keep while the program does not read. */
const BUFFER_SIZE = 256 * 1024;

export function connectionOf(socket: net.Socket): Connection {
  const closed = Promise.withResolvers<void>();
  socket.on('close', () => closed.resolve());
  // A reset fails after `end`, and then Node never exits: the handle stays open.
  const reset = () => void (socket.writableEnded ? socket.destroy() : socket.resetAndDestroy());
  let isReading = true;
  const readable = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const finish = (last: () => void) => {
          if (isReading) last();
          isReading = false;
        };
        socket.on('data', (data) => {
          if (!isReading) return;
          // A Buffer is a Uint8Array too, but its `slice` does not copy.
          const { buffer, byteOffset, length } = data as Buffer<ArrayBuffer>;
          controller.enqueue(new Uint8Array(buffer, byteOffset, length));
          if ((controller.desiredSize ?? 0) <= 0) socket.pause();
        });
        socket.on('end', () => finish(() => controller.close()));
        socket.on('error', (error) => finish(() => controller.error(toNetworkError(error))));
        socket.on('close', () => finish(() => controller.error(new NetworkError('ECONNRESET'))));
      },
      pull: () => void socket.resume(),
      cancel() {
        // What still arrives is thrown away.
        isReading = false;
        socket.resume();
      },
    },
    { highWaterMark: BUFFER_SIZE, size: (chunk) => chunk.length },
  );
  const writable = new WritableStream<Uint8Array>({
    start: (controller) => void socket.on('close', () => controller.error(new NetworkError('ECONNRESET'))),
    write: (chunk) =>
      new Promise((resolve, reject) => {
        socket.write(chunk, (error) => (error ? reject(toNetworkError(error)) : resolve()));
      }),
    close: () => new Promise((resolve) => socket.end(() => resolve())),
    abort: reset,
  });
  const local = { address: socket.localAddress ?? '', port: socket.localPort ?? 0 };
  const remote = { address: socket.remoteAddress ?? '', port: socket.remotePort ?? 0 };
  return { readable, writable, local, remote, closed: closed.promise, reset };
}

export class NodeWayOut implements WayOut {
  readonly isUp = true;
  readonly #sockets: HostSockets;
  readonly #open = new Set<{ destroy?(): void; close?(): void }>();

  constructor(rules: AddressRules = {}) {
    this.#sockets = new HostSockets(rules);
  }

  async connect(to: Endpoint, signal?: AbortSignal): Promise<Connection> {
    const socket = await this.#sockets.connect(to, signal);
    this.#keep(socket);
    return connectionOf(socket);
  }

  datagrams(to: Endpoint, onError: (error: NetworkError) => void): DatagramFlow {
    // Packets can already be sent while the socket is being opened.
    let waiting: Uint8Array[] | null = [];
    let isClosed = false;
    let socket: dgram.Socket | undefined;
    const flow: DatagramFlow = {
      onData: null,
      send: (data) => (waiting ? waiting.push(data) : socket?.send(data)),
      close: () => {
        if (isClosed) return;
        isClosed = true;
        waiting = null;
        socket?.close();
        socket = undefined;
      },
    };
    this.#sockets.packets(to).then(
      (opened) => {
        if (isClosed) return void opened.close();
        socket = opened;
        this.#keep(socket);
        socket.on('message', (data) => flow.onData?.(data));
        socket.on('error', (error) => onError(toNetworkError(error)));
        for (const data of waiting ?? []) socket.send(data);
        waiting = null;
      },
      (error) => {
        waiting = null;
        if (!isClosed) onError(error);
      },
    );
    return flow;
  }

  lookup(name: string): Promise<string[]> {
    return this.#sockets.lookup(name);
  }

  query(message: Uint8Array): Promise<Uint8Array> {
    return this.#sockets.query(message);
  }

  ping(address: string): Promise<boolean> {
    return this.#sockets.ping(address);
  }

  async listen(at: Endpoint, accept: (connection: Connection) => void): Promise<Listener> {
    const server = await this.#sockets.listen(at, (socket) => {
      this.#keep(socket);
      accept(connectionOf(socket));
    });
    this.#keep(server);
    return { port: (server.address() as net.AddressInfo).port, close: () => void server.close() };
  }

  async listenDatagrams(at: Endpoint, accept: (flow: DatagramFlow, from: Endpoint) => void): Promise<Listener> {
    const socket = await this.#sockets.listenPackets(at);
    this.#keep(socket);
    const flows = new Map<string, DatagramFlow>();
    socket.on('error', () => {});
    socket.on('message', (data, { address, port }) => {
      const sender = `${address} ${port}`;
      let flow = flows.get(sender);
      if (!flow) {
        flow = {
          onData: null,
          send: (data) => socket.send(data, port, address),
          close: () => void flows.delete(sender),
        };
        flows.set(sender, flow);
        accept(flow, { address, port });
      }
      flow.onData?.(data);
    });
    return { port: socket.address().port, close: () => void socket.close() };
  }

  close(): void {
    for (const socket of this.#open) socket.destroy ? socket.destroy() : socket.close?.();
    this.#open.clear();
  }

  #keep(socket: net.Socket | net.Server | dgram.Socket): void {
    this.#open.add(socket);
    (socket as NodeJS.EventEmitter).once('close', () => this.#open.delete(socket));
  }
}
