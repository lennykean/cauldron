// An HTTP/1.1 server for programs in containers. It gets connections that are already open, one by
// one. The editor answers the agents with it that work there.

import { NetworkError } from './gossamer.ts';
import { bodyLength, HttpError, keepsOpen, toBytes, valueOf, Wire, type HeaderList, type Line } from './http.ts';
import { WebSocketConnection } from './websocket.ts';

export interface ServerRequest {
  method: string;
  /** Path and query. */
  target: string;
  headers: HeaderList;
  body: Uint8Array<ArrayBuffer>;
  /** Aborted when nobody waits for the answer any more. */
  signal: AbortSignal;
}

export interface Site {
  answer(request: ServerRequest): Response | Promise<Response>;
  /** Somebody asks for a WebSocket. Returns what gets it, or null to refuse. */
  connect?(request: ServerRequest): ((socket: WebSocketConnection) => void) | null;
}

const MAX_BODY = 64 * 1024 * 1024;

const encoder = new TextEncoder();

/** Answers the requests of a connection, one after the other, until its end. */
export async function serve(connection: Line, site: Site): Promise<void> {
  const wire = new Wire(connection);
  try {
    while (await wire.peek()) {
      const { first, headers } = await wire.readStart(/^(\S+) (\S+) HTTP\/1\.(\d)$/);
      const [, method = '', target = '', minor] = first;
      const gone = new AbortController();
      const request = { method, target, headers, body: await readBody(wire, headers), signal: gone.signal };

      if (valueOf(headers, 'upgrade')?.toLowerCase() === 'websocket') {
        const use = site.connect?.(request);
        if (use) return use(await WebSocketConnection.accept(wire, headers));
        await send(wire, new Response('This is not for you\n', { status: 403 }), request);
        break;
      }
      wire.peek().then((isThere) => isThere || gone.abort(), () => gone.abort());
      await send(wire, await answer(site, request), request);
      if (gone.signal.aborted || !keepsOpen(headers, minor === '0')) break;
    }
    wire.end();
  } catch (error) {
    if (error instanceof HttpError) {
      await send(wire, new Response(`${error.message}\n`, { status: 400 })).catch(() => {});
      wire.end();
    } else {
      wire.reset();
      if (!(error instanceof NetworkError)) throw error;
    }
  }
}

async function answer(site: Site, request: ServerRequest): Promise<Response> {
  try {
    return await site.answer(request);
  } catch (error) {
    return new Response(`${error instanceof Error ? error.message : error}\n`, { status: 500 });
  }
}

async function readBody(wire: Wire, headers: HeaderList): Promise<Uint8Array<ArrayBuffer>> {
  const length = bodyLength(headers) ?? 0;
  if (length !== 0 && /100-continue/i.test(valueOf(headers, 'expect') ?? '')) await wire.send(toBytes('HTTP/1.1 100 Continue\r\n\r\n'));
  const read = length === 'chunked' ? wire.chunkedReader() : wire.reader(length);
  const pieces: Uint8Array[] = [];
  let size = 0;
  for (let piece; (piece = await read()); ) {
    size += piece.length;
    if (size > MAX_BODY) throw new HttpError('This is too long');
    pieces.push(piece);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const piece of pieces) {
    body.set(piece, at);
    at += piece.length;
  }
  return body;
}

/** Always in pieces, because a `Response` does not say how long it is. */
async function send(wire: Wire, { status, headers, body }: Response, request?: ServerRequest): Promise<void> {
  const lines = [`HTTP/1.1 ${status} ${REASONS[status] ?? ''}`, ...[...headers].map(([name, value]) => `${name}: ${value}`)];
  const isNone = !body || request?.method === 'HEAD';
  if (status !== 204) lines.push(isNone ? 'content-length: 0' : 'transfer-encoding: chunked');
  await wire.send(toBytes(`${lines.join('\r\n')}\r\n\r\n`));
  if (isNone) return;
  const reader = body.getReader();
  const stop = () => void reader.cancel().catch(() => {});
  request?.signal.addEventListener('abort', stop);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length) await wire.send(join(encoder.encode(`${value.length.toString(16)}\r\n`), value, encoder.encode('\r\n')));
    }
    if (!request?.signal.aborted) await wire.send(toBytes('0\r\n\r\n'));
  } finally {
    request?.signal.removeEventListener('abort', stop);
    stop();
  }
}

function join(...parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** For people who read what is sent. No program needs these words. */
const REASONS: Record<number, string> = {
  200: 'OK', 202: 'Accepted', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed',
  500: 'Internal Server Error',
};
