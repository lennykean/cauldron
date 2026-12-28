import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http, { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CHANNEL_PATH, CHANNEL_PROTOCOL, ConnectionError, errorResponse, serveMessages, webSocketChannel, type ApiRequest, type ApiResponse, type Connection } from '@cauldron/api-client';
import { WebSocketServer } from 'ws';
import { bothWays, endSocket } from './docker.ts';
import { Refusal } from './options.ts';
import { Rules } from './rules.ts';

/** Not an option: this proxy must never be reachable from the network. */
const HOST = '127.0.0.1';

const MAX_BODY = 1024 * 1024;

export interface Proxy {
  /** For example `http://127.0.0.1:23750`. */
  address: string;
  /** New each time the proxy starts. Every request needs it. */
  token: string;
  close(): Promise<void>;
}

/**
 * Clients can connect in three ways, and the same rules apply to all of them:
 *
 * - normal HTTP requests, as in Docker's API
 * - Docker's own two-way connections (`Upgrade: tcp`), for the `docker` command
 * - messages over a WebSocket, for the panel and the editor, because a browser can do neither
 *   two-way connections nor more than six requests at once
 */
export async function startProxy({ docker, port = 0 }: { docker: Connection; port?: number }): Promise<Proxy> {
  const token = randomBytes(32).toString('hex');
  const rules = new Rules(docker);
  const webSockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY, handleProtocols: () => CHANNEL_PROTOCOL });

  const server = http.createServer(async (request, response) => {
    const abort = new AbortController();
    response.on('close', () => abort.abort());
    try {
      const answer = isSecret(request.headers.authorization, `Bearer ${token}`) ? await rules.request({ ...(await read(request)), signal: abort.signal }) : unauthorized();
      await send(response, answer);
    } catch (error) {
      if (error instanceof Refusal) return await send(response, errorResponse(error.status, error.message));
      if (!abort.signal.aborted) report(error);
      response.destroy();
    }
  });

  server.on('upgrade', async (request: IncomingMessage, socket: Socket, head: Buffer) => {
    const abort = new AbortController();
    socket.on('error', () => socket.destroy());
    socket.on('close', () => abort.abort());
    try {
      if (request.headers.upgrade?.toLowerCase() === 'websocket') {
        const protocols = (request.headers['sec-websocket-protocol'] ?? '').split(',').map((protocol) => protocol.trim());
        if (!protocols.some((protocol) => isSecret(protocol, `token.${token}`))) return await sendRaw(socket, unauthorized());
        if (request.url !== CHANNEL_PATH) return await sendRaw(socket, errorResponse(404, `There is no WebSocket at ${request.url}`));
        webSockets.handleUpgrade(request, socket, head, (webSocket) => serveMessages(webSocketChannel(webSocket as unknown as WebSocket), rules));
        return;
      }
      if (!isSecret(request.headers.authorization, `Bearer ${token}`)) return await sendRaw(socket, unauthorized());
      const answer = await rules.request({ ...(await read(request)), upgrade: true, signal: abort.signal });
      if (!answer.input) return await sendRaw(socket, answer);
      socket.write(`HTTP/1.1 101 UPGRADED\r\nContent-Type: ${answer.headers['content-type']}\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n`);
      const client = bothWays(socket, head, endSocket);
      client.body.pipeTo(answer.input).catch(() => {});
      await answer.body.pipeTo(client.input);
    } catch (error) {
      if (error instanceof Refusal) return await sendRaw(socket, errorResponse(error.status, error.message));
      if (!abort.signal.aborted) report(error);
      socket.destroy();
    }
  });

  // The server itself forgets about two-way connections.
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, resolve);
  });
  return {
    address: `http://${HOST}:${(server.address() as AddressInfo).port}`,
    token,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

/** That Docker stopped is not a mistake in the proxy, so it does not need a stack trace. */
function report(error: unknown): void {
  console.error(error instanceof ConnectionError ? error.message : error);
}

function unauthorized(): ApiResponse {
  return errorResponse(401, 'The access token is missing or wrong. The proxy creates a new one each time it starts');
}

/** Compares in constant time, so that the time it takes gives nothing away. */
function isSecret(given: string | undefined, expected: string): boolean {
  const hash = (text: string) => createHash('sha256').update(text).digest();
  return given !== undefined && timingSafeEqual(hash(given), hash(expected));
}

async function read(request: IncomingMessage): Promise<ApiRequest> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Refusal(413, 'The request is too large');
    chunks.push(chunk);
  }
  return {
    method: request.method as ApiRequest['method'],
    path: request.url!,
    headers: Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, String(value)])),
    body: size > 0 ? Buffer.concat(chunks).toString() : undefined,
  };
}

async function send(response: ServerResponse, { status, headers, body }: ApiResponse): Promise<void> {
  response.writeHead(status, headers);
  // Streams such as events can take a long time until the first data arrives.
  response.flushHeaders();
  await pipeline(Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]), response);
}

/** Answers an upgrade request that failed. Node does not do this for us. */
async function sendRaw(socket: Socket, { status, headers, body }: ApiResponse): Promise<void> {
  const text = Buffer.from(await new Response(body as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer());
  const lines = Object.entries({ ...headers, 'content-length': text.length, connection: 'close' }).map(([name, value]) => `${name}: ${value}\r\n`);
  socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${lines.join('')}\r\n`), text]));
}
