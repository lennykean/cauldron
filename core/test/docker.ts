/** A direct connection to the real Docker that `tools/env.sh` selects. */

import { execFileSync } from 'node:child_process';
import http from 'node:http';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import type { ApiRequest, ApiResponse, Connection } from '../../extension/api-client/src/index.ts';

/** The path of its socket file. */
export function dockerSocket(): string {
  const host = execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' }).trim();
  if (!host.startsWith('unix://')) throw new Error(`Cannot use Docker at ${host}`);
  return host.slice('unix://'.length);
}

export class SocketConnection implements Connection {
  readonly #socketPath: string;

  constructor(socketPath: string) {
    this.#socketPath = socketPath;
  }

  request({ method, path, headers, body, upgrade, signal }: ApiRequest): Promise<ApiResponse> {
    return new Promise((resolve, reject) => {
      const more = upgrade ? { connection: 'Upgrade', upgrade: 'tcp' } : {};
      const request = http.request({ socketPath: this.#socketPath, method, path, headers: { ...headers, ...more }, signal, agent: false });
      const answer = ({ statusCode, headers }: http.IncomingMessage) => ({
        status: statusCode!,
        headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)])),
      });
      request.on('response', (response) => resolve({ ...answer(response), body: chunks(response, signal) }));
      request.on('upgrade', (response, socket: Socket, head) => {
        socket.unshift(head);
        const input = new WritableStream<Uint8Array>({
          write: (data) => new Promise((resolve, reject) => socket.write(data, (error) => (error ? reject(error) : resolve()))),
          close: () => void socket.end(),
          abort: () => void socket.destroy(),
        });
        resolve({ ...answer(response), body: chunks(socket, signal), input });
      });
      request.on('error', reject);
      request.end(body);
    });
  }
}

function chunks(source: Readable, signal: AbortSignal | undefined): ReadableStream<Uint8Array> {
  // Node only says that the connection has ended, and not why.
  signal?.addEventListener('abort', () => source.destroy(signal.reason as Error));
  return Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>;
}
