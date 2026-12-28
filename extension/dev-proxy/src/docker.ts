import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { ConnectionError, type ApiRequest, type ApiResponse, type Connection } from '@cauldron/api-client';

const DEFAULT_DOCKER_HOST = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';

/**
 * Where Docker is, in the format of the `DOCKER_HOST` variable. This looks at the same places in the
 * same order as the `docker` command: `DOCKER_HOST`, then the context in `DOCKER_CONTEXT`, then the
 * one that `docker context use` has chosen. On a Mac, Docker is often not in the usual place.
 */
export function dockerHost(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DOCKER_HOST) return env.DOCKER_HOST;
  const folder = env.DOCKER_CONFIG || join(homedir(), '.docker');
  const context = env.DOCKER_CONTEXT || readJson(join(folder, 'config.json'))?.currentContext;
  if (!context || context === 'default') return DEFAULT_DOCKER_HOST;
  const hash = createHash('sha256').update(context).digest('hex');
  const host = readJson(join(folder, 'contexts/meta', hash, 'meta.json'))?.Endpoints?.docker?.Host;
  if (!host) throw new Error(`There is no Docker context with the name ${context}.`);
  return host;
}

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Cannot read ${file}`, { cause: error });
  }
}

/** A direct connection to a real Docker, over its named pipe (Windows) or socket file. */
export class DockerConnection implements Connection {
  readonly #host: string;
  readonly #socketPath: string;

  /** `host` has the same format as the `DOCKER_HOST` variable. */
  constructor(host: string = dockerHost()) {
    const match = /^(?:npipe|unix):\/\/(.+)$/.exec(host);
    if (!match) throw new Error(`Cannot use Docker at ${host}. Only npipe:// and unix:// addresses are supported.`);
    this.#host = host;
    this.#socketPath = match[1]!;
  }

  request({ method, path, headers, body, upgrade, signal }: ApiRequest): Promise<ApiResponse> {
    return new Promise((resolve, reject) => {
      const request = http.request({
        socketPath: this.#socketPath,
        method,
        path,
        headers: {
          ...headers,
          ...(method === 'POST' && { 'content-length': Buffer.byteLength(body ?? '') }),
          ...(upgrade && { connection: 'Upgrade', upgrade: 'tcp' }),
        },
        signal,
        agent: false,
      });
      request.on('response', (response) => {
        resolve({ status: response.statusCode!, headers: plainHeaders(response), body: incoming(response, signal) });
      });
      request.on('upgrade', (response, socket, head) => {
        signal?.addEventListener('abort', () => socket.destroy());
        const endInput = process.platform === 'win32' ? endNamedPipe : endSocket;
        resolve({ status: response.statusCode!, headers: plainHeaders(response), ...bothWays(socket as Socket, head, endInput, signal) });
      });
      request.on('error', (cause) => {
        reject(signal?.aborted ? signal.reason : new ConnectionError(`Cannot connect to the Docker daemon at ${this.#host}. Is the docker daemon running?`, { cause }));
      });
      request.end(body);
    });
  }
}

function plainHeaders(response: http.IncomingMessage): Record<string, string> {
  return Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, String(value)]));
}

/** Turns a socket into two streams: `body` is what arrives, and `input` is what we send. */
export function bothWays(socket: Socket, head: Buffer, endInput: (socket: Socket) => void, signal?: AbortSignal): { body: ReadableStream<Uint8Array>; input: WritableStream<Uint8Array> } {
  return {
    body: incoming(socket, signal, head),
    input: new WritableStream<Uint8Array>({
      // An empty write to a named pipe would end the input. See `endNamedPipe`.
      write: (data) => (data.byteLength > 0 ? write(socket, data) : undefined),
      close: () => endInput(socket),
      abort: () => void socket.destroy(),
    }),
  };
}

/** What arrives, piece by piece, and only as fast as it is read. */
function incoming(source: Readable, signal?: AbortSignal, head?: Buffer): ReadableStream<Uint8Array> {
  let open = true;
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const finish = (error?: Error) => {
          if (!open) return;
          open = false;
          if (signal?.aborted) controller.error(signal.reason);
          else if (error) controller.error(new ConnectionError('The connection to Docker broke', { cause: error }));
          else controller.close();
        };
        if (head?.length) controller.enqueue(head);
        source.on('data', (data: Buffer) => {
          if (!open) return;
          controller.enqueue(data);
          if (controller.desiredSize! <= 0) source.pause();
        });
        source.on('end', () => finish());
        source.on('error', finish);
        source.on('close', () => finish());
      },
      pull() {
        source.resume();
      },
      cancel() {
        open = false;
        source.destroy();
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
  );
}

function write(socket: Socket, data: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => socket.write(data, (error) => (error ? reject(error) : resolve())));
}

/** Ends the input, but keeps the output open. */
export function endSocket(socket: Socket): void {
  socket.end();
}

/**
 * The same for a Windows named pipe, which cannot be closed in one direction. `end()` would
 * lose the rest of the output. Docker's own programs send an empty message instead.
 *
 * Docker only notices that message if it has already read everything before it, and Node cannot
 * tell when that is. So this repeats the message until the connection ends, each time after a
 * longer pause. The message never overtakes any data, and it does no harm to send it too often.
 */
function endNamedPipe(socket: Socket, pause = 10): void {
  if (socket.destroyed) return;
  socket.write(new Uint8Array(0));
  setTimeout(endNamedPipe, pause, socket, pause * 1.5).unref();
}
