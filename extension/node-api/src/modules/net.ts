// `net`. A server is a socket in the container, at a path or on a port of 127.0.0.1, where programs can connect to it. That
// is also so for a server that wants all addresses. A connection to a port on 127.0.0.1 that nobody in the page listens on
// leads into the container, and one to another name to the container that has it.

import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { Duplex } from 'stream';
import { getHost, systemError, type Streams } from '../host.ts';

/** The servers in the page, by path or by port. */
const servers = new Map<string | number, Server>();

/** Something in the container that leads to a server in the page. The server waits until it is `ready`, and fails with it. */
interface Door {
  /** With the port, if it has one. */
  ready: Promise<number | void>;
  close(): void;
}

/**
 * Called for each server that listens at a path. js-debug has one there for programs in the container. With this, servers
 * with a port only exist in the page.
 */
let onListen: ((path: string) => Door | undefined) | undefined;
export function setOnListen(listener: typeof onListen): void {
  onListen = listener;
}

type Done = (error?: Error | null) => void;

/** How the bytes of a socket travel. */
interface Line {
  write(data: Uint8Array, done: Done): void;
  /** Nothing more to say. The other side can still talk. */
  end(done: Done): void;
  /** The reader wants more. */
  more(): void;
  close(): void;
}

export class Socket extends Duplex {
  #line: Line | undefined;
  connecting = false;
  remoteAddress: string | undefined;
  remotePort: number | undefined;
  readonly remoteFamily = 'IPv4';
  readonly localAddress = '127.0.0.1';
  readonly localPort = 0;
  readonly encrypted = false;
  #timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  constructor({ allowHalfOpen = false }: { allowHalfOpen?: boolean } = {}) {
    super({ allowHalfOpen });
  }

  get pending(): boolean {
    return !this.#line;
  }

  get readyState(): string {
    return this.connecting ? 'opening' : this.destroyed ? 'closed' : 'open';
  }

  /** Not part of Node. */
  attach(line: Line): void {
    this.connecting = false;
    this.#line = line;
    this.emit('connect');
    this.emit('ready');
    line.more();
  }

  connect(...args: unknown[]): this {
    const { path, port, host, listener } = readTarget(args);
    if (listener) this.once('connect', listener);
    this.connecting = true;
    this.remoteAddress = path ?? host;
    this.remotePort = port;
    const server = servers.get(path ?? port!);
    queueMicrotask(() => {
      if (this.destroyed) return;
      if (server) server.accept(this);
      else if (path !== undefined) this.destroy(systemError('ENOENT', 'connect', path));
      else void this.#reach(port!, isHere(host) ? undefined : host);
    });
    return this;
  }

  /** Not part of Node. The other side is a program in a container. */
  join({ readable, writable }: Streams): void {
    const reader = readable.getReader();
    const writer = writable.getWriter();
    let isReading = false;
    const line: Line = {
      write: (data, done) => void writer.write(data).then(() => done(), done),
      end: (done) => void writer.close().then(() => done(), () => done()),
      close: () => {
        reader.cancel().catch(() => {});
        writer.close().catch(() => {});
      },
      more: async () => {
        if (isReading) return;
        isReading = true;
        try {
          for (let wantsMore = true; wantsMore; ) {
            const { value, done } = await reader.read();
            if (this.destroyed) return;
            wantsMore = this.push(done ? null : Buffer.from(value.buffer, value.byteOffset, value.byteLength)) && !done;
          }
        } catch (error) {
          this.destroy(Object.assign(systemError('ECONNRESET', 'read'), { cause: error }));
        } finally {
          isReading = false;
        }
      },
    };
    if (this.destroyed) line.close();
    else this.attach(line);
  }

  /** Connects with the container, or with another one. */
  async #reach(port: number, name?: string): Promise<void> {
    try {
      this.join(await getHost().connect(port, name));
    } catch (error) {
      const { code = 'ECONNREFUSED' } = error as { code?: string };
      this.destroy(code === 'ENOTFOUND' ? Object.assign(systemError(code, 'getaddrinfo'), { hostname: name }) : Object.assign(systemError(code, 'connect'), { address: name ?? '127.0.0.1', port }));
    }
  }

  override _read(): void {
    this.#line?.more();
  }

  override _write(data: Uint8Array, _encoding: string, done: Done): void {
    if (this.#line) this.#line.write(data, done);
    else this.once('connect', () => this.#line!.write(data, done));
  }

  override _final(done: Done): void {
    if (this.#line) this.#line.end(done);
    else if (this.connecting) this.once('connect', () => this.#line!.end(done));
    else done();
  }

  override _destroy(error: Error | null, done: Done): void {
    globalThis.clearTimeout(this.#timer);
    this.connecting = false;
    this.#line?.close();
    done(error);
  }

  address(): { address: string; family: string; port: number } {
    return { address: '127.0.0.1', family: 'IPv4', port: this.localPort };
  }

  setTimeout(ms: number, listener?: () => void): this {
    globalThis.clearTimeout(this.#timer);
    if (listener) this.once('timeout', listener);
    if (ms > 0) this.#timer = globalThis.setTimeout(() => this.emit('timeout'), ms);
    return this;
  }

  setNoDelay(): this {
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  destroySoon(): void {
    if (this.writable) this.end();
    if (this.writableFinished) this.destroy();
    else this.once('finish', () => this.destroy());
  }
}

/** Two sockets that talk with each other, without leaving the page. */
export function socketPair(a = new Socket(), b = new Socket()): [Socket, Socket] {
  // What a full socket still has to take. Reading from it makes room.
  const waiting = new Map<Socket, () => void>();
  const goOn = (socket: Socket) => {
    const next = waiting.get(socket);
    waiting.delete(socket);
    next?.();
  };
  const lineTo = (other: Socket, own: Socket): Line => ({
    write(data, done) {
      if (other.destroyed) done(systemError('EPIPE', 'write'));
      else if (other.push(data)) done();
      else waiting.set(other, done);
    },
    end(done) {
      if (!other.destroyed) other.push(null);
      done();
    },
    more: () => goOn(own),
    close() {
      if (!other.destroyed && !other.readableEnded) other.push(null);
      goOn(own);
    },
  });
  a.attach(lineTo(b, a));
  b.attach(lineTo(a, b));
  return [a, b];
}

let nextPort = 49152;

export class Server extends EventEmitter {
  listening = false;
  #place: string | number | undefined;
  readonly #sockets = new Set<Socket>();
  #door: Door | undefined;

  constructor(...args: unknown[]) {
    super();
    const listener = args.find((arg) => typeof arg === 'function');
    if (listener) this.on('connection', listener as (socket: Socket) => void);
  }

  listen(...args: unknown[]): this {
    const { path, port, listener } = readTarget(args);
    if (listener) this.once('listening', listener);
    queueMicrotask(() => void this.#open(path ?? port ?? 0));
    return this;
  }

  async #open(wanted: string | number): Promise<void> {
    const fail = (cause?: unknown) => {
      if (servers.get(wanted) === this) servers.delete(wanted);
      this.#place = undefined;
      this.emit('error', Object.assign(systemError('EADDRINUSE', 'listen', String(wanted)), { cause }));
    };
    if (servers.has(wanted)) return fail();
    // Port 0 is for everybody.
    if (wanted !== 0) this.#settle(wanted);
    const door = onListen ? (typeof wanted === 'string' ? onListen(wanted) : undefined) : this.#openSocket(wanted);
    this.#door = door;
    let port: number | void;
    try {
      port = await door?.ready;
    } catch (error) {
      return fail(error);
    }
    // Somebody can have closed it in the meantime.
    if (this.#door !== door || (wanted !== 0 && servers.get(wanted) !== this)) return;
    if (wanted === 0) this.#settle(port || nextPort++);
    this.listening = true;
    this.emit('listening');
  }

  #settle(place: string | number): void {
    this.#place = place;
    servers.set(place, this);
  }

  /** Not part of Node. */
  accept(client: Socket): void {
    this.#meet(socketPair(client)[1]);
  }

  #meet(own: Socket): void {
    this.#sockets.add(own);
    own.once('close', () => this.#sockets.delete(own));
    this.emit('connection', own);
  }

  /** The same path or port in the container. */
  #openSocket(place: string | number): Door | undefined {
    const listening = getHost().listen?.(typeof place === 'string' ? { path: place } : { port: place });
    if (!listening) return undefined;
    let isClosed = false;
    const reader = listening.then(({ connections }) => connections.getReader());
    const read = async () => {
      const connections = await reader;
      for (let next; !(next = await connections.read()).done; ) {
        const own = new Socket();
        own.join(next.value);
        this.#meet(own);
      }
      // The container has ended, and its socket with it.
      if (!isClosed) this.close();
    };
    read().catch((error: unknown) => {
      if (this.listening) this.emit('error', Object.assign(systemError('ECONNRESET', 'accept', String(place)), { cause: error }));
    });
    return {
      ready: listening.then(({ port }) => port ?? undefined),
      close: () => {
        isClosed = true;
        reader.then((connections) => connections.cancel()).catch(() => {});
      },
    };
  }

  address(): string | { address: string; family: string; port: number } | null {
    if (this.#place === undefined) return null;
    return typeof this.#place === 'string' ? this.#place : { address: '127.0.0.1', family: 'IPv4', port: this.#place };
  }

  close(callback?: (error?: Error) => void): this {
    if (callback) this.once('close', callback);
    if (this.#place !== undefined && servers.get(this.#place) === this) servers.delete(this.#place);
    this.listening = false;
    this.#door?.close();
    this.#door = undefined;
    queueMicrotask(() => this.emit('close'));
    return this;
  }

  getConnections(callback: (error: Error | null, count: number) => void): void {
    callback(null, this.#sockets.size);
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
  [Symbol.asyncDispose](): Promise<void> {
    return new Promise((resolve) => this.close(() => resolve()));
  }
}

interface Target {
  path?: string;
  port?: number;
  host: string;
  listener?: () => void;
}

/** Node takes `(options)`, `(path)` and `(port, host)`, each with a listener at the end. */
function readTarget(args: unknown[]): Target {
  const listener = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
  const [first, second] = args;
  if (first && typeof first === 'object') {
    const { path, port, host, hostname } = first as { path?: string; port?: number | string; host?: string; hostname?: string };
    // `http` passes the path of its request here as well.
    return { path: port === undefined ? path : undefined, port: Number(port), host: host ?? hostname ?? 'localhost', listener };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { path: first, host: '', listener };
  return { port: Number(first ?? 0), host: typeof second === 'string' ? second : 'localhost', listener };
}

const isHere = (host: string) => /^(localhost|127(\.\d+){3}|::1|\[::1\]|0\.0\.0\.0)$/.test(host);

export const createServer = (...args: unknown[]) => new Server(...args);
export function createConnection(...args: unknown[]): Socket {
  const [options] = args;
  return new Socket(options && typeof options === 'object' ? options : {}).connect(...args);
}
export { createConnection as connect, Socket as Stream };

export const isIPv4 = (text: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(text) && text.split('.').every((part) => Number(part) < 256);
export const isIPv6 = (text: string) => /^[\da-f:.]*:[\da-f:.]*$/i.test(text.replace(/%.*$/, ''));
export const isIP = (text: string) => (isIPv4(text) ? 4 : isIPv6(text) ? 6 : 0);
export class BlockList {
  addAddress(): void {}
  addRange(): void {}
  addSubnet(): void {}
  check(): boolean {
    return false;
  }
}
export const getDefaultAutoSelectFamily = () => false;
export const setDefaultAutoSelectFamily = (): void => {};
export const getDefaultAutoSelectFamilyAttemptTimeout = () => 250;

export default {
  Socket, Stream: Socket, Server, BlockList, createServer, createConnection, connect: createConnection, isIP, isIPv4, isIPv6, getDefaultAutoSelectFamily, setDefaultAutoSelectFamily, getDefaultAutoSelectFamilyAttemptTimeout,
};
