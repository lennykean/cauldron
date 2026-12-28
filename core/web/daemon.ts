/**
 * A Docker host in Node. The commands `docker` and `docker compose`, and everything else that knows
 * Docker, can use the containers in here:
 *
 *     node core/web/daemon.ts --socket /tmp/cauldron.sock
 *     DOCKER_HOST=unix:///tmp/cauldron.sock docker run --rm alpine echo hi
 *
 * This only passes on bytes. The engine reads and writes HTTP itself, because a socket in a container
 * leads to it as well. See crates/wci-core/src/http.rs.
 */

import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { type Connection, MessageConnection, messagePortChannel } from '../../extension/api-client/src/index.ts';
import { Cauldron, type CauldronOptions } from './cauldron.ts';

/** Where the daemon waits for clients. */
export type Address = { socket: string } | { host?: string; port: number };

export interface Daemon {
  /** What `DOCKER_HOST` has to be. */
  url: string;
  close(): Promise<void>;
}

/** How long a client may take to hang up when the engine has nothing more to say, in milliseconds. */
const LAST_WORDS = 2000;

/** Serves Docker's API at an address of this PC. */
export async function serve(cauldron: Cauldron, address: Address): Promise<Daemon> {
  const { port, disconnect } = await cauldron.connect();
  const engine = new MessageConnection(messagePortChannel(port));
  const sockets = new Set<Socket>();
  // Every web page can send requests to a port on this PC. The engine only answers to these names,
  // which a page of somebody else does not have.
  const path = '/cauldron/v1/http' + ('socket' in address ? '' : '?hosts=localhost,127.0.0.1');
  // A client that has nothing more to say still wants the answer.
  const server = createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    void pass(engine, path, socket);
  });
  if ('socket' in address) await rm(address.socket, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    if ('socket' in address) server.listen(address.socket, resolve);
    else server.listen(address.port, address.host ?? '127.0.0.1', resolve);
  });
  return {
    url: 'socket' in address ? `unix://${address.socket}` : `tcp://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closed;
      disconnect();
    },
  };
}

/** Connects a client with the engine, until the engine has nothing more to say. */
async function pass(engine: Connection, path: string, socket: Socket): Promise<void> {
  const gone = new AbortController();
  // An error is always followed by `close`.
  socket.on('error', () => {});
  socket.once('close', () => gone.abort());
  try {
    const { status, body, input } = await engine.request({ method: 'POST', path, upgrade: true, signal: gone.signal });
    if (!input) throw new Error(`The engine does not speak HTTP: ${status}`);
    const hearing = hear(socket, input).catch(() => {});
    for await (const piece of body) {
      if (!socket.write(piece)) await once(socket, 'drain', { signal: gone.signal });
    }
    await new Promise<void>((resolve) => socket.end(() => resolve()));
    // Closing while the client still sends could take away what it has not read yet.
    await Promise.race([hearing, sleep(LAST_WORDS, undefined, { ref: false })]);
  } catch {
    // The client is gone, or the engine is.
  } finally {
    socket.destroy();
  }
}

/**
 * Passes on what a client sends. `docker run -i` ends its input long before the output ends, and
 * `Readable.toWeb` only tells when both are over.
 */
async function hear(socket: Socket, input: WritableStream<Uint8Array>): Promise<void> {
  const writer = input.getWriter();
  for await (const piece of socket.iterator({ destroyOnReturn: false })) await writer.write(piece);
  await writer.close();
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      socket: { type: 'string' },
      port: { type: 'string' },
      folder: { type: 'string' },
      // Another build of the machine, as a URL that ends with `machine/src/`.
      base: { type: 'string' },
      'stand-ins': { type: 'boolean' },
    },
  });
  const { socket, port, folder = '.cauldron', base } = values;
  if (!socket && !port) {
    console.error('usage: node core/web/daemon.ts [--socket PATH] [--port NUMBER] [--folder PATH] [--base URL] [--stand-ins]');
    process.exit(2);
  }
  const parts: CauldronOptions['parts'] = values['stand-ins'] ? 'stand-ins' : 'machine';
  const onBroken = ({ message }: Error) => {
    console.error(`Everything has stopped: ${message}`);
    process.exit(1);
  };
  const cauldron = await Cauldron.start({ folder, parts, base, onBroken });
  const addresses: Address[] = [];
  if (socket) addresses.push({ socket });
  if (port) addresses.push({ port: Number(port) });
  const daemons = await Promise.all(addresses.map((address) => serve(cauldron, address)));
  for (const { url } of daemons) console.log(`DOCKER_HOST=${url}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, async () => {
      await Promise.all(daemons.map((daemon) => daemon.close()));
      await cauldron.sync().catch(({ message }) => console.error(`Not everything is safe: ${message}`));
      cauldron.stop();
      process.exit(0);
    });
  }
}
