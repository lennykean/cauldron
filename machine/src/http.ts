// An HTTP/1.1 client for servers in containers. The browser's own `fetch` cannot be used,
// because it only reaches real addresses.
//
// It keeps connections open and uses them again, streams both ways, and hands over a
// connection after `Upgrade`, for WebSockets.

import { ByteQueue } from './byte-queue.ts';
import { NetworkError, type Duplex } from './gossamer.ts';

/** In the order in which they were sent. A name can be there more than once. */
export type HeaderList = [name: string, value: string][];

export interface HttpRequest {
  method: string;
  /** Path and query. */
  target: string;
  /** All of them, with `Host`. The client adds those about the connection and the length. */
  headers: HeaderList;
  body?: Blob | null;
  /** Learns how many bytes of the body the server has taken. */
  onSent?(bytes: number): void;
  signal?: AbortSignal;
}

export interface HttpResponse {
  status: number;
  statusText: string;
  headers: HeaderList;
  /** Null if this kind of response has none. */
  body: ReadableStream<Uint8Array> | null;
}

/** What the client needs of a connection. One that comes from another thread has only its two streams. */
export type Line = Pick<Duplex, 'readable' | 'writable'> & Partial<Pick<Duplex, 'reset'>>;

/** The server said something that is not HTTP. */
export class HttpError extends Error {}

export interface HttpClientOptions {
  /** How many requests can wait for the server at the same time. Browsers allow 6 for each host. */
  limit?: number;
  /** How long to keep a connection that nobody uses, in milliseconds. */
  idle?: number;
}

/** The headers of a response together, in bytes. Chrome allows as much. */
const MAX_HEAD = 256 * 1024;

export class HttpClient {
  readonly #connect: (signal?: AbortSignal) => Promise<Line>;
  readonly #limit: number;
  readonly #idleTime: number;
  readonly #idle: Wire[] = [];
  readonly #waiting: (() => void)[] = [];
  #busy = 0;
  #isClosed = false;

  constructor(connect: (signal?: AbortSignal) => Promise<Line>, { limit = 6, idle = 30_000 }: HttpClientOptions = {}) {
    this.#connect = connect;
    this.#limit = limit;
    this.#idleTime = idle;
  }

  /** Resolves when the headers are here. Fails with a NetworkError or an HttpError. */
  async request(request: HttpRequest): Promise<HttpResponse> {
    await this.#turn(request.signal);
    let isBusy = true;
    const done = () => {
      if (isBusy) this.#next();
      isBusy = false;
    };
    try {
      for (;;) {
        request.signal?.throwIfAborted();
        const used = this.#idle.pop();
        const wire = used ?? await this.#open(request.signal);
        try {
          return await this.#exchange(wire, request, done);
        } catch (error) {
          wire.reset();
          // Servers close connections that nobody uses, perhaps at this very moment.
          const isStale = used !== undefined && !wire.hasAnswered && error instanceof NetworkError;
          if (!isStale || request.signal?.aborted) throw error;
        }
      }
    } catch (error) {
      done();
      throw request.signal?.aborted ? request.signal.reason : error;
    }
  }

  /**
   * Asks for another protocol on a connection of its own. After status 101 the connection
   * is the caller's. For any other status, `connection` is null.
   */
  async upgrade(request: HttpRequest): Promise<{ response: HttpResponse; connection: Wire | null }> {
    const wire = await this.#open(request.signal);
    const abort = () => wire.reset();
    request.signal?.addEventListener('abort', abort);
    try {
      request.signal?.throwIfAborted();
      await wire.send(writeHead(request, 'upgrade'));
      const head = await wire.readHead();
      if (head.status === 101) return { response: { ...head, body: null }, connection: wire };
      return { response: { ...head, body: this.#body(wire, request.method, head, () => {}) }, connection: null };
    } catch (error) {
      wire.reset();
      throw request.signal?.aborted ? request.signal.reason : error;
    } finally {
      request.signal?.removeEventListener('abort', abort);
    }
  }

  /** Closes what nobody uses. Requests that are under way can finish. */
  close(): void {
    this.#isClosed = true;
    for (const wire of this.#idle.splice(0)) wire.reset();
  }

  // --- One request ---------------------------------------------------------------

  async #exchange(wire: Wire, request: HttpRequest, done: () => void): Promise<HttpResponse> {
    request.signal?.throwIfAborted();
    const abort = () => wire.reset();
    request.signal?.addEventListener('abort', abort);
    let isSent = false;
    // A server can answer before it has everything, for example that a file is too large, and
    // then break the connection. So that only counts if there is no answer. If the request is at
    // fault, such as a file that cannot be read any more, the server would wait for ever.
    const sending = send(wire, request).then(() => void (isSent = true));
    const fault = new Promise<never>((_, reject) => {
      sending.catch((error) => !(error instanceof NetworkError) && reject(error));
    });
    try {
      const head = await Promise.race([wire.readHead(), fault]);
      const body = this.#body(wire, request.method, head, (canGoOn) => {
        request.signal?.removeEventListener('abort', abort);
        if (canGoOn && isSent && !request.signal?.aborted) this.#keep(wire);
        else wire.reset();
        done();
      });
      // Others would have to wait for as long as the page is open.
      if (isEndless(head.headers)) done();
      return { status: head.status, statusText: head.statusText, headers: head.headers, body };
    } catch (error) {
      request.signal?.removeEventListener('abort', abort);
      throw error;
    }
  }

  /** The body, without its transfer encoding. `finish` hears whether the connection can be used again. */
  #body(wire: Wire, method: string, head: Head, finish: (canGoOn: boolean) => void): ReadableStream<Uint8Array> | null {
    const isNone = method === 'HEAD' || head.status < 200 || head.status === 204 || head.status === 304;
    const length = isNone ? 0 : bodyLength(head.headers);
    const canGoOn = head.keepsOpen && length !== null;
    if (length === 0) {
      finish(canGoOn);
      return isNone ? null : new Blob([]).stream();
    }
    const read = length === 'chunked' ? wire.chunkedReader() : wire.reader(length);
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        try {
          const piece = await read();
          if (piece) return controller.enqueue(piece);
          controller.close();
          finish(canGoOn);
        } catch (error) {
          controller.error(error);
          finish(false);
        }
      },
      cancel: () => finish(false),
    }, { highWaterMark: 0 }); // The program in the container waits while nobody reads.
  }

  // --- Connections ---------------------------------------------------------------

  /** A port or worker can finish opening after the caller has already given up. */
  async #open(signal?: AbortSignal): Promise<Wire> {
    if (!signal) return new Wire(await this.#connect());
    signal.throwIfAborted();
    const opening = Promise.withResolvers<Wire>();
    const abort = () => opening.reject(signal.reason);
    signal.addEventListener('abort', abort);
    try {
      this.#connect(signal).then(line => {
        const wire = new Wire(line);
        if (signal.aborted) wire.reset();
        else opening.resolve(wire);
      }).catch(opening.reject);
      return await opening.promise;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  #turn(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#busy < this.#limit) {
      this.#busy++;
      return Promise.resolve();
    }
    if (!signal) return new Promise(resolve => this.#waiting.push(resolve));
    return new Promise((resolve, reject) => {
      const ready = () => {
        signal.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        this.#waiting.splice(this.#waiting.indexOf(ready), 1);
        reject(signal.reason);
      };
      this.#waiting.push(ready);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  #next(): void {
    const next = this.#waiting.shift();
    if (next) next();
    else this.#busy--;
  }

  #keep(wire: Wire): void {
    if (this.#isClosed) return wire.reset();
    this.#idle.push(wire);
    wire.whenUseless(this.#idleTime, () => {
      const index = this.#idle.indexOf(wire);
      if (index >= 0) this.#idle.splice(index, 1);
    });
  }
}

async function send(wire: Wire, request: HttpRequest): Promise<void> {
  const { body } = request;
  if (body && !(body instanceof Blob)) throw new HttpError('This is not a body');
  await wire.send(writeHead(request, body?.size));
  if (!body?.size) return;
  let sent = 0;
  for await (const piece of body.stream()) {
    await wire.send(piece);
    request.onSent?.((sent += piece.length));
  }
}

// --- Reading and writing -----------------------------------------------------------

interface Head {
  status: number;
  statusText: string;
  headers: HeaderList;
  /** Whether the connection can be used again after this response. */
  keepsOpen: boolean;
}

/** One end of a connection for HTTP. */
export class Wire {
  readonly #connection: Line;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #queue = new ByteQueue();
  /** Started while nobody reads, to notice when the other end closes the connection. */
  #early: Promise<boolean> | null = null;
  #stopWaiting: () => void = () => {};
  /** Whether something arrived since the last request. */
  hasAnswered = false;

  constructor(connection: Line) {
    this.#connection = connection;
    this.#reader = connection.readable.getReader();
    this.#writer = connection.writable.getWriter();
    this.#reader.closed.catch(() => {});
    this.#writer.closed.catch(() => {});
  }

  reset(): void {
    this.#stopWaiting();
    if (this.#connection.reset) return this.#connection.reset();
    this.#writer.abort().catch(() => {});
    this.#reader.cancel().catch(() => {});
  }

  /** Waits until the program can take more. */
  async send(bytes: Uint8Array): Promise<void> {
    this.#stopWaiting();
    await this.#writer.write(bytes).catch(lineFailure);
  }

  /** Nothing more will be sent. */
  end(): void {
    this.#writer.close().catch(() => {});
  }

  /** Calls `onUseless` when the server closes the connection, or says something unasked, or after this time. */
  whenUseless(time: number, onUseless: () => void): void {
    this.hasAnswered = false;
    let isWaiting = true;
    const timer = setTimeout(() => give(), time);
    const give = () => {
      if (!isWaiting) return;
      onUseless();
      this.reset();
    };
    this.#stopWaiting = () => {
      isWaiting = false;
      clearTimeout(timer);
    };
    if (this.#queue.length) return give();
    this.peek().then(give, give);
  }

  /** Resolves when something arrives, or with false at the end. Whoever reads next still gets it. */
  peek(): Promise<boolean> {
    if (this.#queue.length) return Promise.resolve(true);
    this.#early ??= this.#fill().finally(() => (this.#early = null));
    return this.#early;
  }

  /** Whatever comes next, at most this many bytes. Null at the end. */
  async some(limit = Infinity): Promise<Uint8Array | null> {
    if (!this.#queue.length && !(await this.#more())) return null;
    return this.#queue.takeSome(limit);
  }

  /** The final headers of a response. Skips `100 Continue` and `103 Early Hints`. */
  async readHead(): Promise<Head> {
    for (;;) {
      const head = await this.#head();
      if (head.status === 101 || head.status >= 200) return head;
    }
  }

  /** Reads a body of this length, or until the server closes the connection. */
  reader(length: number | null): () => Promise<Uint8Array | null> {
    let left = length ?? Infinity;
    return async () => {
      if (left === 0) return null;
      const piece = await this.some(left);
      if (piece) left -= piece.length;
      else if (length !== null) throw cutOff();
      return piece;
    };
  }

  chunkedReader(): () => Promise<Uint8Array | null> {
    let left = 0;
    let isFirst = true;
    return async () => {
      if (left === 0) {
        if (!isFirst) await this.#line(MAX_HEAD);
        isFirst = false;
        const line = await this.#line(MAX_HEAD);
        const [size] = /^[\da-f]+/i.exec(line.trim()) ?? [];
        if (!size) throw new HttpError('The length of a piece is missing');
        left = parseInt(size, 16);
        if (left === 0) {
          while (await this.#line(MAX_HEAD)); // Headers can follow. Nobody wants them.
          return null;
        }
      }
      const piece = await this.some(left);
      if (!piece) throw cutOff();
      left -= piece.length;
      return piece;
    };
  }

  async #head(): Promise<Head> {
    const { first, headers } = await this.readStart(/^HTTP\/1\.(\d) +(\d{3})(?: (.*))?$/);
    const [, minor, status, statusText = ''] = first;
    // The browser refuses other characters.
    const text = statusText.replace(/[^\t\x20-\x7e\x80-\xff]/g, '');
    return { status: Number(status), statusText: text, headers, keepsOpen: keepsOpen(headers, minor === '0') };
  }

  /** The first line of a message, if it is what the pattern says, and its headers. */
  async readStart(pattern: RegExp): Promise<{ first: RegExpExecArray; headers: HeaderList }> {
    let left = MAX_HEAD;
    const line = async () => {
      const text = await this.#line(left);
      left -= text.length;
      return text;
    };
    const first = pattern.exec(await line());
    if (!first) throw new HttpError('This is not HTTP');
    const headers: HeaderList = [];
    for (let text; (text = await line()); ) {
      const last = headers.at(-1);
      // An old way to continue a header on the next line.
      if (last && /^[ \t]/.test(text)) last[1] += ` ${text.trim()}`;
      const [, name, value] = /^([!#$%&'*+.^_`|~\w-]+)[ \t]*:(.*)$/.exec(text) ?? [];
      if (name) headers.push([name, value!.replace(/[\0\r]/g, ' ').trim()]);
    }
    return { first, headers };
  }

  /** The next line, without its end. */
  async #line(limit: number): Promise<string> {
    for (let from = 0; ; from = this.#queue.length) {
      while (from >= this.#queue.length) if (!(await this.#more())) throw cutOff();
      const end = this.#queue.indexOf(10, from);
      if ((end < 0 ? this.#queue.length : end) > limit) throw new HttpError('The headers are too long');
      if (end < 0) continue;
      return toText(this.#queue.take(end + 1)).replace(/\r?\n$/, '');
    }
  }

  #more(): Promise<boolean> {
    const early = this.#early;
    this.#early = null;
    return early ?? this.#fill();
  }

  async #fill(): Promise<boolean> {
    const { done, value } = await this.#reader.read().catch(lineFailure);
    if (done) return false;
    this.hasAnswered = true;
    this.#queue.push(value);
    return this.#queue.length > 0 || this.#fill();
  }
}

// A TLS line from another worker carries connection failures as DOMExceptions.
function lineFailure(error: unknown): never {
  if (error instanceof DOMException && error.name === 'NetworkError') throw new NetworkError('ECONNRESET', error.message);
  throw error;
}

const cutOff = () => new NetworkError('ECONNRESET', 'The server has closed the connection in the middle of its answer');

/** Whether the connection can be used for more after a message with these headers. */
export function keepsOpen(headers: HeaderList, isOld: boolean): boolean {
  const connection = valueOf(headers, 'connection')?.toLowerCase() ?? '';
  return isOld ? /\bkeep-alive\b/.test(connection) : !/\bclose\b/.test(connection);
}

/** How long the body is. Null means until the connection ends. */
export function bodyLength(headers: HeaderList): number | 'chunked' | null {
  const coding = valueOf(headers, 'transfer-encoding');
  if (coding !== null) return /\bchunked\s*$/i.test(coding) ? 'chunked' : null;
  const lengths = new Set(valueOf(headers, 'content-length')?.split(',').map((length) => length.trim()));
  if (!lengths.size) return null;
  const [length] = lengths;
  if (lengths.size > 1 || !/^\d+$/.test(length!)) throw new HttpError('The message has several lengths');
  return Number(length);
}

const isEndless = (headers: HeaderList) => /^text\/event-stream\b/i.test(valueOf(headers, 'content-type') ?? '');

/** The value of a header, or null. Several with the same name are joined. */
export function valueOf(headers: HeaderList, name: string): string | null {
  const values = headers.filter(([other]) => other.toLowerCase() === name).map(([, value]) => value);
  return values.length ? values.join(', ') : null;
}

/** These say something about one connection, and are up to the client. */
const OWN_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'content-length', 'expect']);

/** Pages of apps can ask for anything here. What becomes a line break would start a header or a request of its own. */
function writeHead({ method, target, headers }: HttpRequest, body: number | 'upgrade' | undefined): Uint8Array {
  if (!/^[\w!#$%&'*+.^`|~-]+$/.test(method) || !/^[\x21-\xff]+$/.test(target)) throw new HttpError('This is not a request');
  const lines = [`${method} ${target} HTTP/1.1`];
  for (const [name, value] of headers) {
    if (body !== 'upgrade' && name.toLowerCase() === 'upgrade') continue;
    if (OWN_HEADERS.has(name.toLowerCase())) continue;
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(name) || /[\r\n\0]|[^\0-\xff]/.test(value)) throw new HttpError(`The header ${JSON.stringify(name)} cannot be sent`);
    lines.push(`${name}: ${value}`);
  }
  lines.push(`Connection: ${body === 'upgrade' ? 'Upgrade' : 'keep-alive'}`);
  // Servers expect a length for these methods, even if there is nothing.
  if (typeof body === 'number' || /^(POST|PUT|PATCH)$/.test(method)) lines.push(`Content-Length: ${body || 0}`);
  return toBytes(`${lines.join('\r\n')}\r\n\r\n`);
}

/** Each byte becomes the character with the same number. That is how browsers read headers. */
function toText(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 4096) text += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return text;
}

/** The other way around. Characters above 255 would lose a part, so nothing here may have one. */
export function toBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}
