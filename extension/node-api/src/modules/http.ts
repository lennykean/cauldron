// `http`: a client that speaks HTTP/1.1 over a socket. It can do what clients in extensions need: requests with a
// body, answers with a length, in chunks or until the end, and connections that change to another protocol, which is
// how a WebSocket starts.

import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { Readable, Writable } from 'stream';
import { systemError } from '../host.ts';
import { createConnection, Server as NetServer, type Socket } from './net.ts';

type Headers = Record<string, string | string[] | number | undefined>;

export interface RequestOptions {
  protocol?: string;
  host?: string;
  hostname?: string;
  port?: number | string | null;
  path?: string;
  method?: string;
  headers?: Headers | string[];
  auth?: string;
  agent?: Agent | false;
  timeout?: number;
  signal?: AbortSignal;
  createConnection?: (options: object, done?: (error: Error | null, socket: Socket) => void) => Socket | undefined;
}

type Listener = (response: IncomingMessage) => void;

export class Agent extends EventEmitter {
  readonly options: object;
  readonly sockets = {};
  readonly freeSockets = {};
  readonly requests = {};
  maxSockets = Infinity;
  maxFreeSockets = 256;
  maxTotalSockets = Infinity;
  keepAlive = false;
  defaultPort = 80;
  protocol = 'http:';

  constructor(options: object = {}) {
    super();
    this.options = options;
  }

  createConnection(options: object, done?: (error: Error | null, socket: Socket) => void): Socket | undefined {
    const socket = createConnection(options);
    if (done) socket.once('connect', () => done(null, socket));
    return socket;
  }

  getName({ host, port }: { host?: string; port?: number } = {}): string {
    return `${host ?? 'localhost'}:${port ?? ''}:`;
  }

  destroy(): void {}
}
export const globalAgent = new Agent();

/** An answer, as a stream of its body. */
export class IncomingMessage extends Readable {
  readonly socket: Socket;
  readonly connection: Socket;
  httpVersion = '1.1';
  readonly httpVersionMajor = 1;
  readonly httpVersionMinor = 1;
  statusCode: number | undefined;
  statusMessage: string | undefined;
  readonly headers: Record<string, string | string[] | undefined> = {};
  readonly rawHeaders: string[] = [];
  readonly trailers = {};
  readonly rawTrailers: string[] = [];
  complete = false;
  aborted = false;
  url = '';

  constructor(socket: Socket) {
    super({ read: () => socket.resume() });
    this.socket = this.connection = socket;
  }

  /** Reads what comes before the body. */
  readHead(text: string): void {
    const [first, ...lines] = text.split('\r\n');
    const [, version, status, message] = /^HTTP\/(\d\.\d) (\d+) ?(.*)$/.exec(first!) ?? [];
    if (!status) throw new Error(`This is not HTTP: ${first}`);
    this.httpVersion = version!;
    this.statusCode = Number(status);
    this.statusMessage = message;
    for (const line of lines) {
      const at = line.indexOf(':');
      const [name, value] = [line.slice(0, at).trim(), line.slice(at + 1).trim()];
      this.rawHeaders.push(name, value);
      const key = name.toLowerCase();
      const before = this.headers[key];
      if (key === 'set-cookie') this.headers[key] = [...((before as string[]) ?? []), value];
      else this.headers[key] = before === undefined ? value : `${before}, ${value}`;
    }
  }

  setTimeout(ms: number, listener?: () => void): this {
    this.socket.setTimeout(ms, listener);
    return this;
  }
}

/** Takes the body out of what arrives. Returns what comes after it, or undefined if there is more to come. */
type BodyReader = (data: Buffer, message: IncomingMessage) => Buffer | undefined;

function bodyReader(message: IncomingMessage, method: string): BodyReader | 'until the end' {
  const { statusCode = 200, headers } = message;
  if (method === 'HEAD' || statusCode === 204 || statusCode === 304) return (data) => data;
  if (/chunked/i.test(String(headers['transfer-encoding'] ?? ''))) return chunks();
  if (headers['content-length'] === undefined) return 'until the end';
  let rest = Number(headers['content-length']);
  return (data, to) => {
    const piece = data.subarray(0, rest);
    rest -= piece.length;
    if (piece.length) to.push(piece);
    return rest === 0 ? data.subarray(piece.length) : undefined;
  };
}

function chunks(): BodyReader {
  let waiting = Buffer.alloc(0);
  return (data, to) => {
    waiting = Buffer.concat([waiting, data]);
    for (;;) {
      const end = waiting.indexOf('\r\n');
      if (end < 0) return undefined;
      const size = parseInt(waiting.subarray(0, end).toString(), 16);
      if (waiting.length < end + 2 + size + 2) return undefined;
      if (size === 0) return waiting.subarray(end + 4);
      to.push(waiting.subarray(end + 2, end + 2 + size));
      waiting = waiting.subarray(end + 2 + size + 2);
    }
  };
}

export class ClientRequest extends Writable {
  readonly method: string;
  readonly path: string;
  readonly host: string;
  readonly protocol: string;
  readonly #headers = new Map<string, { name: string; value: string | string[] | number }>();
  socket: Socket | null = null;
  /** The answer, as soon as there is one. Node does not describe it, but `got` looks at it: without it, a connection that closes is one that broke. */
  res: IncomingMessage | null = null;
  aborted = false;
  reusedSocket = false;
  headersSent = false;
  readonly #options: RequestOptions;

  constructor(options: RequestOptions, defaultPort: number, listener?: Listener) {
    super({
      write: (data, encoding, done) => this.#send(typeof data === 'string' ? Buffer.from(data, encoding) : data, done),
      final: (done) => this.#finish(done),
      destroy: (error, done) => {
        this.socket?.destroy();
        done(error);
      },
      // The answer comes after the end of the request, over the same socket.
      autoDestroy: false,
    });
    this.#options = options;
    this.method = (options.method ?? 'GET').toUpperCase();
    this.path = options.path ?? '/';
    this.host = options.hostname ?? options.host ?? 'localhost';
    this.protocol = options.protocol ?? 'http:';
    const port = Number(options.port) || defaultPort;
    if (Array.isArray(options.headers)) for (let at = 0; at < options.headers.length; at += 2) this.setHeader(options.headers[at]!, options.headers[at + 1]!);
    else for (const [name, value] of Object.entries(options.headers ?? {})) if (value !== undefined) this.setHeader(name, value);
    if (!this.hasHeader('host')) {
      const host = this.host.includes(':') ? `[${this.host}]` : this.host;
      this.setHeader('Host', port === defaultPort ? host : `${host}:${port}`);
    }
    if (options.auth) this.setHeader('Authorization', `Basic ${Buffer.from(options.auth).toString('base64')}`);
    if (listener) this.once('response', listener);
    options.signal?.addEventListener('abort', () => this.destroy(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })), { once: true });
    // The caller sets its listeners first.
    queueMicrotask(() => {
      if (!this.destroyed) this.#open({ ...options, host: this.host, hostname: this.host, port, path: undefined, servername: this.host });
    });
  }

  #open(target: object): void {
    const { agent, createConnection: open, timeout } = this.#options;
    const create = open ?? (agent ? agent.createConnection.bind(agent) : createConnection);
    const socket = create(target) as Socket;
    this.socket = socket;
    socket.once('error', (error) => this.destroy(error));
    if (timeout) socket.setTimeout(timeout, () => this.emit('timeout'));
    this.emit('socket', socket);
    this.#receive(socket);
    this.emit('open socket');
  }

  #whenOpen(run: () => void): void {
    if (this.socket) run();
    else this.once('open socket', run);
  }

  setHeader(name: string, value: string | string[] | number): this {
    this.#headers.set(name.toLowerCase(), { name, value });
    return this;
  }
  getHeader(name: string): string | string[] | number | undefined {
    return this.#headers.get(name.toLowerCase())?.value;
  }
  hasHeader(name: string): boolean {
    return this.#headers.has(name.toLowerCase());
  }
  removeHeader(name: string): void {
    this.#headers.delete(name.toLowerCase());
  }
  getHeaders(): Headers {
    return Object.fromEntries([...this.#headers].map(([name, { value }]) => [name, value]));
  }
  getHeaderNames(): string[] {
    return [...this.#headers.keys()];
  }

  #head(): Buffer {
    this.headersSent = true;
    if (!this.hasHeader('connection')) this.setHeader('Connection', 'close');
    const lines = [...this.#headers.values()].flatMap(({ name, value }) => (Array.isArray(value) ? value : [value]).map((one) => `${name}: ${one}`));
    return Buffer.from([`${this.method} ${this.path} HTTP/1.1`, ...lines, '', ''].join('\r\n'));
  }

  flushHeaders(): void {
    this.#whenOpen(() => {
      if (!this.headersSent) this.socket!.write(this.#head());
    });
  }

  #send(data: Buffer, done: () => void): void {
    if (!this.headersSent && !this.hasHeader('content-length')) this.setHeader('Transfer-Encoding', 'chunked');
    const isChunked = this.getHeader('transfer-encoding') === 'chunked';
    this.#whenOpen(() => {
      if (!this.headersSent) this.socket!.write(this.#head());
      if (data.length) this.socket!.write(isChunked ? Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from('\r\n')]) : data);
      done();
    });
  }

  #finish(done: () => void): void {
    this.#whenOpen(() => {
      if (!this.headersSent) this.socket!.write(this.#head());
      else if (this.getHeader('transfer-encoding') === 'chunked') this.socket!.write('0\r\n\r\n');
      done();
    });
  }

  #receive(socket: Socket): void {
    const response = new IncomingMessage(socket);
    // With the socket, or if that stays for the next request, when somebody has read the answer.
    let isClosed = false;
    const close = () => {
      if (!isClosed && !this.destroyed) this.emit('close');
      isClosed = true;
    };
    response.once('close', close);
    socket.once('close', close);
    let waiting = Buffer.alloc(0);
    let read: BodyReader | 'until the end' | undefined;
    const finish = () => {
      response.complete = true;
      response.push(null);
      socket.removeListener('data', onData);
      if (!this.#options.agent) socket.end();
    };
    const onData = (data: Buffer) => {
      if (read === 'until the end') return void response.push(data);
      if (read) {
        if (read(data, response)) finish();
        return;
      }
      waiting = Buffer.concat([waiting, data]);
      const end = waiting.indexOf('\r\n\r\n');
      if (end < 0) return;
      const rest = waiting.subarray(end + 4);
      try {
        response.readHead(waiting.subarray(0, end).toString('latin1'));
      } catch (error) {
        this.destroy(error as Error);
        return;
      }
      this.res = response;
      if (response.statusCode === 101) {
        socket.removeListener('data', onData);
        socket.removeListener('end', onEnd);
        // Listening to `data` starts it again. After `pause` alone it would not.
        socket.pause();
        Object.assign(socket, { readableFlowing: null });
        this.emit('upgrade', response, socket, rest);
        return;
      }
      read = bodyReader(response, this.method);
      this.emit('response', response);
      if (read === 'until the end' ? rest.length > 0 : true) onData(rest);
    };
    const onEnd = () => {
      if (read === 'until the end') finish();
      else if (!response.complete) {
        const error = Object.assign(systemError('ECONNRESET', 'read'), { message: 'socket hang up' });
        if (read) response.destroy(error);
        else this.destroy(error);
      }
    };
    socket.on('data', onData);
    socket.once('end', onEnd);
  }

  setNoDelay(): void {}
  setSocketKeepAlive(): void {}
  setTimeout(ms: number, listener?: () => void): this {
    if (listener) this.once('timeout', listener);
    this.#whenOpen(() => this.socket!.setTimeout(ms, () => this.emit('timeout')));
    return this;
  }
  abort(): void {
    this.aborted = true;
    this.destroy();
  }
}

/** Node takes a URL, options, or both. */
export function readRequest(args: unknown[]): { options: RequestOptions; listener?: Listener } {
  const listener = args.find((arg) => typeof arg === 'function') as Listener | undefined;
  let options: RequestOptions = {};
  for (const arg of args) {
    if (typeof arg === 'string' || arg instanceof URL) {
      const { protocol, hostname, port, pathname, search, username, password } = new URL(arg);
      options = { ...options, protocol, hostname: hostname.replace(/^\[|\]$/g, ''), port, path: pathname + search, ...(username ? { auth: `${decodeURIComponent(username)}:${decodeURIComponent(password)}` } : {}) };
    } else if (arg && typeof arg === 'object') options = { ...options, ...arg };
  }
  return { options, listener };
}

export function request(...args: unknown[]): ClientRequest {
  const { options, listener } = readRequest(args);
  return new ClientRequest(options, 80, listener);
}

export function get(...args: unknown[]): ClientRequest {
  const sent = request(...args);
  sent.end();
  return sent;
}

/** Nothing in the page answers requests. */
export class Server extends NetServer {}
export const createServer = (...args: unknown[]) => new Server(...args);
export class ServerResponse extends Writable {}
export class OutgoingMessage extends Writable {}

export const METHODS = ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'PATCH', 'POST', 'PUT'];
export const STATUS_CODES: Record<number, string> = { 200: 'OK', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 426: 'Upgrade Required', 500: 'Internal Server Error', 503: 'Service Unavailable' };
export const maxHeaderSize = 16384;
export const validateHeaderName = (): void => {};
export const validateHeaderValue = (): void => {};

export default {
  Agent, ClientRequest, IncomingMessage, OutgoingMessage, Server, ServerResponse, METHODS, STATUS_CODES, createServer, get, globalAgent, maxHeaderSize, request, validateHeaderName, validateHeaderValue,
};
