// HTTP/1.1 as a server speaks it, on a pair of byte streams.

/** One header field. Every character of the value stands for one byte. */
export type Header = [name: string, value: string];

export interface RequestHead {
  method: string;
  /** A path, or a whole URL if the program uses Scry as a proxy. */
  target: string;
  /** 0 for HTTP/1.0, whose programs do not understand answers in chunks. */
  minorVersion: 0 | 1;
  headers: Header[];
}

export interface ResponseHead {
  status: number;
  reason: string;
  headers: Header[];
}

/** A request that breaks the rules of HTTP. Nothing after it can be read reliably. */
export class BadRequest extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Long enough for large cookies and addresses. */
const MAX_HEAD = 256 * 1024;

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function getHeader(headers: Header[], name: string): string | undefined {
  const values = headers.filter(([n]) => n.toLowerCase() === name).map(([, value]) => value);
  return values.length ? values.join(', ') : undefined;
}

/** Whether a header that holds a list, such as Connection, contains a word. */
function lists(headers: Header[], name: string, word: string): boolean {
  return (getHeader(headers, name) ?? '').toLowerCase().split(',').some((part) => part.trim() === word);
}

export function withoutHeaders(headers: Header[], names: ReadonlySet<string>): Header[] {
  return headers.filter(([name]) => !names.has(name.toLowerCase()));
}

/** Headers that only concern one connection. They are never passed on. */
export function connectionHeaders(headers: Header[]): Set<string> {
  const named = (getHeader(headers, 'connection') ?? '').toLowerCase().split(',').map((name) => name.trim());
  return new Set([
    'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', ...named.filter(Boolean),
  ]);
}

/** Whether the program wants to send another request on the same connection. */
export function keepsAlive(request: RequestHead): boolean {
  if (lists(request.headers, 'connection', 'close')) return false;
  return request.minorVersion === 1 || lists(request.headers, 'connection', 'keep-alive');
}

export function bytes(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
}

function text(data: Uint8Array): string {
  let result = '';
  for (let i = 0; i < data.length; i += 8192) result += String.fromCharCode(...data.subarray(i, i + 8192));
  return result;
}

/** Reads requests from the bytes that a program sends. */
export class RequestReader {
  readonly #source: ReadableStreamDefaultReader<Uint8Array>;
  #rest: Uint8Array = new Uint8Array(0);

  constructor(source: ReadableStream<Uint8Array>) {
    this.#source = source.getReader();
  }

  /** Reads the start of the next request. Returns undefined if the program has finished. */
  async next(): Promise<RequestHead | undefined> {
    const lines: string[] = [];
    let size = 0;
    while (true) {
      const line = await this.#line(MAX_HEAD - size);
      if (line === undefined) {
        if (lines.length === 0) return undefined;
        throw new BadRequest(400, 'The connection ended in the middle of a request');
      }
      size += line.length + 1;
      // Some programs send an empty line after a body, and it means nothing.
      if (line === '' && lines.length === 0) continue;
      if (line === '') return parseHead(lines);
      lines.push(line);
    }
  }

  /** Reads the body that belongs to a request, or returns undefined if it has none. */
  body(request: RequestHead): AsyncIterable<Uint8Array<ArrayBuffer>> | undefined {
    const length = getHeader(request.headers, 'content-length');
    const coding = getHeader(request.headers, 'transfer-encoding');
    if (coding !== undefined) {
      if (length !== undefined) throw new BadRequest(400, 'The request has two different lengths');
      if (coding.trim().toLowerCase() !== 'chunked') throw new BadRequest(501, `Scry does not know the transfer encoding ${coding}`);
      return this.#chunks();
    }
    if (length === undefined) return undefined;
    // The same length twice is allowed. Two different ones could hide a second request.
    const values = new Set(length.split(',').map((value) => value.trim()));
    const [value] = values;
    if (values.size !== 1 || !/^\d{1,15}$/.test(value!)) throw new BadRequest(400, 'The length of the request is not valid');
    return Number(value) === 0 ? undefined : this.#exactly(Number(value));
  }

  /** Stops reading. The program can no longer send anything. */
  async cancel(): Promise<void> {
    await this.#source.cancel().catch(() => {});
  }

  async #more(): Promise<boolean> {
    const { done, value } = await this.#source.read();
    if (done) return false;
    if (this.#rest.length === 0) {
      this.#rest = value;
    } else {
      const joined = new Uint8Array(this.#rest.length + value.length);
      joined.set(this.#rest);
      joined.set(value, this.#rest.length);
      this.#rest = joined;
    }
    return true;
  }

  async #line(limit: number): Promise<string | undefined> {
    let searched = 0;
    while (true) {
      const end = this.#rest.indexOf(10, searched);
      if ((end < 0 ? this.#rest.length : end) > limit) throw new BadRequest(431, 'The headers of the request are too long');
      if (end >= 0) {
        const line = text(this.#rest.subarray(0, this.#rest[end - 1] === 13 ? end - 1 : end));
        this.#rest = this.#rest.subarray(end + 1);
        return line;
      }
      searched = this.#rest.length;
      if (!(await this.#more())) {
        if (this.#rest.length === 0) return undefined;
        throw new BadRequest(400, 'The connection ended in the middle of a request');
      }
    }
  }

  async *#exactly(length: number): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    while (length > 0) {
      if (this.#rest.length === 0 && !(await this.#more())) throw new BadRequest(400, 'The connection ended in the middle of a request');
      const part = this.#rest.slice(0, length);
      this.#rest = this.#rest.subarray(part.length);
      length -= part.length;
      if (part.length) yield part;
    }
  }

  async *#chunks(): AsyncGenerator<Uint8Array<ArrayBuffer>> {
    while (true) {
      const line = await this.#line(1024);
      const size = line?.match(/^([0-9a-f]{1,8})\s*(;.*)?$/i)?.[1];
      if (size === undefined) throw new BadRequest(400, 'A chunk of the request is not valid');
      const length = parseInt(size, 16);
      if (length === 0) break;
      yield* this.#exactly(length);
      if ((await this.#line(1)) !== '') throw new BadRequest(400, 'A chunk of the request is not valid');
    }
    // Headers can follow the last chunk. Nothing here needs them.
    let skipped = 0;
    for (let line; (line = await this.#line(MAX_HEAD - skipped)); ) skipped += line.length + 1;
  }
}

function parseHead(lines: string[]): RequestHead {
  const [first, ...rest] = lines;
  const [, method, target, major, minor] = first!.match(/^(\S+) (\S+) HTTP\/(\d)\.(\d)$/) ?? [];
  if (!method || !TOKEN.test(method) || !target) throw new BadRequest(400, 'This is not an HTTP request');
  if (major !== '1') throw new BadRequest(505, 'Scry only understands HTTP/1.1');
  const headers = rest.map((line): Header => {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon);
    if (colon < 1 || !TOKEN.test(name)) throw new BadRequest(400, 'A header of the request is not valid');
    const value = line.slice(colon + 1).trim();
    if (/[\0\r]/.test(value)) throw new BadRequest(400, 'A header of the request is not valid');
    return [name, value];
  });
  return { method, target, minorVersion: minor === '0' ? 0 : 1, headers };
}

const NO_BODY = new Set([204, 304]);
const LINE_END = bytes('\r\n');
export const CONTINUE = bytes('HTTP/1.1 100 Continue\r\n\r\n');

/**
 * Writes one answer. Returns whether the connection can go on.
 *
 * If the body breaks off, this throws, and the connection has to end. The program then notices that
 * something is missing.
 */
export async function writeResponse(
  output: WritableStreamDefaultWriter<Uint8Array>,
  request: RequestHead,
  response: ResponseHead,
  body: ReadableStream<Uint8Array> | Uint8Array | null,
  keepAlive: boolean,
): Promise<boolean> {
  const headers = withoutHeaders(response.headers, connectionHeaders(response.headers));
  const hasBody = request.method !== 'HEAD' && !NO_BODY.has(response.status);
  let chunked = false;
  if (getHeader(headers, 'content-length') === undefined) {
    if (body === null || body instanceof Uint8Array) {
      if (hasBody) headers.push(['Content-Length', String(body?.length ?? 0)]);
    } else if (hasBody && request.minorVersion === 1) {
      chunked = true;
      headers.push(['Transfer-Encoding', 'chunked']);
    } else if (hasBody) {
      // An HTTP/1.0 program only knows that the body is complete when the connection ends.
      keepAlive = false;
    }
  }
  if (!keepAlive) headers.push(['Connection', 'close']);
  else if (request.minorVersion === 0) headers.push(['Connection', 'keep-alive']);

  const reason = response.reason.replace(/[^\t\x20-\x7e\x80-\xff]/g, ' ');
  const lines = headers.map(([name, value]) => `${name}: ${value.replace(/[\0\r\n]/g, ' ')}\r\n`).join('');
  await output.write(bytes(`HTTP/1.1 ${response.status} ${reason}\r\n${lines}\r\n`));

  if (!hasBody) {
    if (body instanceof ReadableStream) await body.cancel().catch(() => {});
  } else if (body instanceof Uint8Array) {
    await output.write(body);
  } else if (body) {
    const reader = body.getReader();
    try {
      for (let part; !(part = await reader.read()).done; ) {
        if (part.value.length === 0) continue;
        if (chunked) await output.write(bytes(`${part.value.length.toString(16)}\r\n`));
        await output.write(part.value);
        if (chunked) await output.write(LINE_END);
      }
    } catch (error) {
      await reader.cancel(error).catch(() => {});
      throw error;
    }
    if (chunked) await output.write(bytes('0\r\n\r\n'));
  }
  return keepAlive;
}
