// HTTP/1.1 over the simulated connections, for servers and clients.

import { join } from './tar.ts';
import type { Process, Socket } from './process.ts';

/** In the order in which they were sent. */
export type HeaderList = [name: string, value: string][];

export interface HttpRequest {
  method: string;
  /** Path and query. */
  target: string;
  /** `1.1` or `1.0`. */
  version: string;
  headers: HeaderList;
  body: Uint8Array;
}

type Send = (data: Uint8Array | string) => Promise<void>;

export interface HttpResponse {
  status: number;
  headers?: HeaderList;
  /** A function sends it piece by piece, for as long as it wants. */
  body?: Uint8Array | string | ((send: Send) => Promise<void>);
}

export interface HttpAnswer {
  status: number;
  version: string;
  headers: HeaderList;
  /** The next piece of the body, or null at the end. */
  read(): Promise<Uint8Array | null>;
}

export const REASONS: Record<number, string> = {
  200: 'OK', 201: 'Created', 204: 'No Content', 301: 'Moved Permanently', 304: 'Not Modified', 400: 'Bad Request', 403: 'Forbidden',
  404: 'Not Found', 405: 'Method Not Allowed', 500: 'Internal Server Error', 501: 'Unsupported method', 502: 'Bad Gateway', 504: 'Gateway Time-out',
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytesOf = (data: Uint8Array | string) => (typeof data === 'string' ? encoder.encode(data) : data);

export const headerOf = (headers: HeaderList, name: string) => headers.find(([other]) => other.toLowerCase() === name)?.[1];

/** Reads lines and pieces of a known size from a connection. */
export class SocketReader {
  readonly #socket: Socket;
  #rest: Uint8Array = new Uint8Array();

  constructor(socket: Socket) {
    this.#socket = socket;
  }

  /** Without its end. Null if the connection has ended. */
  async line(): Promise<string | null> {
    for (let from = 0; ; ) {
      const end = this.#rest.indexOf(10, from);
      if (end >= 0) {
        const line = this.#rest.subarray(0, this.#rest[end - 1] === 13 ? end - 1 : end);
        this.#rest = this.#rest.subarray(end + 1);
        return decoder.decode(line);
      }
      from = this.#rest.length;
      if (!(await this.#more())) return null;
    }
  }

  async exactly(size: number): Promise<Uint8Array> {
    while (this.#rest.length < size) if (!(await this.#more())) throw new Error('The connection ended too early');
    const data = this.#rest.subarray(0, size);
    this.#rest = this.#rest.subarray(size);
    return data;
  }

  /** What is there, but at most `limit` bytes. */
  async some(limit = Infinity): Promise<Uint8Array | null> {
    if (this.#rest.length === 0 && !(await this.#more())) return null;
    const data = this.#rest.subarray(0, Math.min(limit, this.#rest.length));
    this.#rest = this.#rest.subarray(data.length);
    return data;
  }

  async #more(): Promise<boolean> {
    const data = await this.#socket.read();
    if (!data) return false;
    this.#rest = this.#rest.length === 0 ? data : join([this.#rest, data]);
    return true;
  }
}

async function readHeaders(reader: SocketReader): Promise<HeaderList> {
  const headers: HeaderList = [];
  for (let line = await reader.line(); line; line = await reader.line()) {
    const colon = line.indexOf(':');
    headers.push([line.slice(0, colon), line.slice(colon + 1).trim()]);
  }
  return headers;
}

/** Returns a function that reads the body piece by piece. `untilEnd` is for a body without a length. */
function bodyReader(reader: SocketReader, headers: HeaderList, untilEnd: boolean): () => Promise<Uint8Array | null> {
  if (/chunked/i.test(headerOf(headers, 'transfer-encoding') ?? '')) {
    let left = 0;
    let isOver = false;
    return async () => {
      if (isOver) return null;
      if (left === 0) {
        left = parseInt((await reader.line()) ?? '0', 16);
        if (!left) {
          isOver = true;
          while (await reader.line());
          return null;
        }
      }
      const data = await reader.some(left);
      if (!data) throw new Error('The connection ended too early');
      left -= data.length;
      if (left === 0) await reader.line();
      return data;
    };
  }
  const length = headerOf(headers, 'content-length');
  if (length === undefined) return untilEnd ? () => reader.some() : async () => null;
  let left = Number(length);
  return async () => {
    if (left === 0) return null;
    const data = await reader.some(left);
    if (!data) throw new Error('The connection ended too early');
    left -= data.length;
    return data;
  };
}

export async function readAll(read: () => Promise<Uint8Array | null>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for (let chunk = await read(); chunk; chunk = await read()) chunks.push(chunk);
  return join(chunks);
}

/** Answers one request after the other, until the client closes the connection. */
export async function serveHttp(socket: Socket, answer: (request: HttpRequest, socket: Socket) => Promise<HttpResponse>): Promise<void> {
  const reader = new SocketReader(socket);
  for (;;) {
    const line = await reader.line();
    if (line === null) return;
    if (line === '') continue;
    const [method = '', target = '/', protocol = 'HTTP/1.0'] = line.split(' ');
    const headers = await readHeaders(reader);
    const body = await readAll(bodyReader(reader, headers, false));
    const version = protocol.replace('HTTP/', '');
    const wish = (headerOf(headers, 'connection') ?? '').toLowerCase();
    const response = await answer({ method, target, version, headers, body }, socket);
    const stays = await sendResponse(socket, response, { version, isHead: method === 'HEAD', keep: version === '1.1' ? wish !== 'close' : wish === 'keep-alive' });
    if (!stays) return;
  }
}

/** Returns whether the connection can be used again. */
async function sendResponse(socket: Socket, { status, headers = [], body = '' }: HttpResponse, { version, isHead, keep }: { version: string; isHead: boolean; keep: boolean }): Promise<boolean> {
  const lines = [`HTTP/1.1 ${status} ${REASONS[status] ?? 'Unknown'}`, ...headers.map(([name, value]) => `${name}: ${value}`)];
  const has = (name: string) => headerOf(headers, name) !== undefined;
  if (typeof body !== 'function') {
    const data = bytesOf(body);
    if (!has('content-length') && status !== 304 && status !== 204) lines.push(`Content-Length: ${data.length}`);
    if (!has('connection')) lines.push(`Connection: ${keep ? 'keep-alive' : 'close'}`);
    const head = encoder.encode(`${lines.join('\r\n')}\r\n\r\n`);
    await socket.write(isHead || data.length === 0 ? head : join([head, data]));
    return keep;
  }
  const isChunked = !has('content-length') && version === '1.1';
  const stays = keep && (isChunked || has('content-length'));
  if (isChunked) lines.push('Transfer-Encoding: chunked');
  if (!has('connection')) lines.push(`Connection: ${stays ? 'keep-alive' : 'close'}`);
  await socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  if (isHead) return stays;
  await body(async (piece) => {
    const data = bytesOf(piece);
    if (data.length === 0) return;
    await socket.write(isChunked ? join([encoder.encode(`${data.length.toString(16)}\r\n`), data, encoder.encode('\r\n')]) : data);
  });
  if (isChunked) await socket.write('0\r\n\r\n');
  return stays;
}

/** A connection to a server that can be used for several requests, one after the other. */
export class HttpClient {
  readonly socket: Socket;
  readonly #reader: SocketReader;

  constructor(socket: Socket) {
    this.socket = socket;
    this.#reader = new SocketReader(socket);
  }

  async request({ method = 'GET', target, headers, body = new Uint8Array(), version = '1.1' }: { method?: string; target: string; headers: HeaderList; body?: Uint8Array; version?: string }): Promise<HttpAnswer> {
    const lines = [`${method} ${target} HTTP/${version}`, ...headers.map(([name, value]) => `${name}: ${value}`)];
    if (body.length > 0 && headerOf(headers, 'content-length') === undefined) lines.push(`Content-Length: ${body.length}`);
    const head = encoder.encode(`${lines.join('\r\n')}\r\n\r\n`);
    await this.socket.write(body.length > 0 ? join([head, body]) : head);
    const line = await this.#reader.line();
    if (line === null) throw new Error('The server closed the connection without an answer');
    const [protocol = '', status = '0'] = line.split(' ');
    const answer = { status: Number(status), version: protocol.replace('HTTP/', ''), headers: await readHeaders(this.#reader) };
    const isEmpty = method === 'HEAD' || answer.status === 204 || answer.status === 304;
    return { ...answer, read: isEmpty ? async () => null : bodyReader(this.#reader, answer.headers, true) };
  }
}

/** One request with a connection of its own. */
export async function fetchOnce(process: Process, host: string, port: number, request: Parameters<HttpClient['request']>[0]): Promise<HttpAnswer & { close: () => void }> {
  const socket = await process.connect(host, port);
  try {
    return { ...(await new HttpClient(socket).request(request)), close: () => socket.close() };
  } catch (error) {
    socket.close();
    throw error;
  }
}

export const TYPES: Record<string, string> = {
  html: 'text/html', css: 'text/css', js: 'application/javascript', mjs: 'application/javascript', json: 'application/json', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', txt: 'text/plain',
  xml: 'text/xml', wasm: 'application/wasm', woff2: 'font/woff2', mp4: 'video/mp4', pdf: 'application/pdf',
};

export const typeOf = (path: string, other = 'application/octet-stream') => TYPES[/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? ''] ?? other;
