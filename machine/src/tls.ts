// HTTPS for registries over a raw bridge connection. The handshake must finish
// before the caller can write anything (especially a registry login).

import { parseAddress } from './addresses.ts';
import { bridgeInstance, bridgeModule } from './bridge-module.ts';
import { NetworkError } from './gossamer.ts';
import type { Line } from './http.ts';
import type { WayOut } from './way-out.ts';

// See bridge/client/src/tls.rs.
interface Tls {
  memory: WebAssembly.Memory;
  tls_input(): number;
  tls_step(action: number, length: number): number;
}

const HELLO = 0, RECEIVE = 1, SEND = 2, CLOSE = 3;
const HANDSHAKE = 0, CLOSED = 2;
const CHUNK = 16384;

/** Leave time for other addresses and TLS within the registry's 30-second deadline. */
async function tryAddress(
  bridge: Pick<WayOut, 'connect'>, address: string, port: number, signal: AbortSignal, wait: number,
): Promise<Line> {
  const timeout = new AbortController();
  const attempt = AbortSignal.any([signal, timeout.signal]);
  const result = Promise.withResolvers<Line>();
  const cancel = () => result.reject(attempt.reason);
  attempt.addEventListener('abort', cancel);
  const timer = setTimeout(() => timeout.abort(), wait);
  try {
    bridge.connect({ address, port }, attempt).then(line => {
      // A bridge that finished opening just as we gave up can still hand us a socket.
      if (attempt.aborted) line.reset();
      else result.resolve(line);
    }).catch(result.reject);
    return await result.promise;
  } finally {
    clearTimeout(timer);
    attempt.removeEventListener('abort', cancel);
  }
}

/** DNS can return several servers. Try another only if opening TCP failed. */
export async function secureRegistry(
  bridge: Pick<WayOut, 'lookup' | 'connect'>, host: string, port: number, signal: AbortSignal, base?: string,
): Promise<Line> {
  signal.throwIfAborted();
  const addresses = parseAddress(host) ? [host] : await bridge.lookup(host);
  signal.throwIfAborted();
  if (!addresses.length) throw new Error('No address for ' + host);
  let last: unknown;
  const wait = Math.max(500, Math.min(3000, 15_000 / addresses.length));
  for (const [i, address] of addresses.entries()) {
    signal.throwIfAborted();
    let line: Line;
    try {
      line = i === addresses.length - 1
        ? await bridge.connect({ address, port }, signal)
        : await tryAddress(bridge, address, port, signal, wait);
    } catch (error) {
      last = error;
      continue;
    }
    return secure(host, line, base, signal);
  }
  signal.throwIfAborted();
  throw last;
}

export async function secure(host: string, line: Line, base?: string, signal?: AbortSignal): Promise<Line> {
  const reader = line.readable.getReader();
  const writer = line.writable.getWriter();
  let stopped = false;
  const reset = () => {
    if (stopped) return;
    stopped = true;
    line.reset?.();
    void reader.cancel().catch(() => {});
    void writer.abort().catch(() => {});
  };

  let state = HANDSHAKE;
  let encrypted: Uint8Array | undefined;
  let error = '';
  const clear: Uint8Array[] = [];
  let tls: Tls;
  let input: number;
  const copy = (at: number, length: number) => new Uint8Array(tls.memory.buffer, at, length).slice();

  // Both directions may be busy. Put all records from one step on the wire
  // before yielding, then wait for room before taking more input.
  async function step(action: number, data: Uint8Array) {
    if (stopped) throw new NetworkError('ECONNRESET', 'TLS connection closed');
    new Uint8Array(tls.memory.buffer, input, CHUNK).set(data);
    state = tls.tls_step(action, data.length);
    if (state < 0) throw new Error('TLS: ' + error);
    if (encrypted) {
      const bytes = encrypted;
      encrypted = undefined;
      await writer.write(bytes);
    }
  }

  async function receive() {
    const { value, done } = await reader.read();
    if (done) throw new NetworkError('ECONNRESET', 'TLS connection ended without close_notify');
    for (let i = 0; i < value.length && state !== CLOSED; i += CHUNK) {
      await step(RECEIVE, value.subarray(i, i + CHUNK));
    }
  }

  const timer = setTimeout(reset, 30_000);
  signal?.addEventListener('abort', reset);
  try {
    signal?.throwIfAborted();
    tls = bridgeInstance(await bridgeModule(base), {
      tls: {
        clear: (at: number, length: number) => { clear.push(copy(at, length)); },
        encrypted: (at: number, length: number) => { encrypted = copy(at, length); },
        failed: (at: number, length: number) => { error = new TextDecoder().decode(copy(at, length)); },
      },
    }) as unknown as Tls;
    input = tls.tls_input();
    await step(HELLO, new TextEncoder().encode(host));
    while (state === HANDSHAKE) await receive();
    if (state === CLOSED) throw new Error('Server closed during TLS handshake');
  } catch (error) {
    reset();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', reset);
  }

  return {
    reset,
    readable: new ReadableStream({
      async pull(controller) {
        try {
          while (!clear.length && state !== CLOSED) await receive();
          for (const bytes of clear.splice(0)) controller.enqueue(bytes);
          if (state === CLOSED) controller.close();
        } catch (error) {
          reset();
          throw streamFailure(error);
        }
      },
      cancel: reset,
    }),
    writable: new WritableStream({
      async write(data: Uint8Array) {
        try {
          for (let i = 0; i < data.length; i += CHUNK) await step(SEND, data.subarray(i, i + CHUNK));
        } catch (error) {
          reset();
          throw streamFailure(error);
        }
      },
      async close() {
        await step(CLOSE, new Uint8Array());
        await writer.close();
      },
      abort: reset,
    }),
  };
}

// Stream errors cross the worker boundary via structured clone. It preserves
// DOMException names, but drops the class and code of an Error subclass.
function streamFailure(error: unknown): unknown {
  return error instanceof NetworkError ? new DOMException(error.message, 'NetworkError') : error;
}
