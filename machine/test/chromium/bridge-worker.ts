// The side of bridge.ts that uses the bridge. It runs in a worker of the page, or in one of Node.
import { platform } from '#platform';
import { BridgeWayOut } from '../../src/way-out-bridge.ts';
import type { Connection } from '../../src/gossamer.ts';

const PC = '127.0.0.1';
let way: BridgeWayOut;
const held: Connection[] = [];

const now = () => performance.now();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The SHA-256 of some data, as text. */
async function digest(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return `${data.length} bytes, ${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function readAll({ readable }: Connection): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(readable as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer());
}

async function send({ writable }: Connection, data: Uint8Array): Promise<void> {
  const writer = writable.getWriter();
  for (let at = 0; at < data.length; at += 65536) await writer.write(data.subarray(at, at + 65536));
  await writer.close();
}

/** Sends a few bytes, and waits until they come back. */
async function greet({ readable, writable }: Connection): Promise<void> {
  const writer = writable.getWriter();
  const reader = readable.getReader();
  await writer.write(new TextEncoder().encode('hello'));
  await reader.read();
  writer.releaseLock();
  reader.releaseLock();
}

function randomData(length: number): Uint8Array<ArrayBuffer> {
  const data = new Uint8Array(length);
  for (let at = 0; at < length; at += 65536) crypto.getRandomValues(data.subarray(at, at + 65536));
  return data;
}

const calls = {
  /** `origin` is for Node, where it is not the browser that says which page this is. */
  async start({ origin, ...options }: { url: string; token: string; origin?: string }) {
    const open = origin ? (url: string) => new WebSocket(url, { headers: { origin } } as never) : undefined;
    way = new BridgeWayOut({ ...options, open });
    while (way.state.status === 'connecting') await sleep(5);
    return way.state;
  },
  state: async () => way.state,
  stop: async () => way.close(),

  // --- Checks --------------------------------------------------------------------------

  async download(port: number) {
    const connection = await way.connect({ address: PC, port });
    await connection.writable.close();
    return digest(await readAll(connection));
  },
  /** Returns what the server received, in its words, and what we sent. */
  async upload(port: number) {
    const data = randomData(30_000_000);
    const connection = await way.connect({ address: PC, port });
    const [answer] = await Promise.all([readAll(connection), send(connection, data)]);
    return [new TextDecoder().decode(answer), await digest(data)];
  },
  /** Opens a port that sends everything back, and returns its number. */
  async publish() {
    const { port } = await way.listen({ address: PC, port: 0 }, ({ readable, writable }) => void readable.pipeTo(writable));
    return port;
  },
  async refusals(port: number) {
    const code = (error: { code: string }) => error.code;
    return [await way.connect({ address: PC, port }).catch(code), await way.connect({ address: '10.0.0.1', port }).catch(code)];
  },
  ping: async () => way.ping(PC),

  // --- Measurements ----------------------------------------------------------------------

  /** MB/s from a server that sends as fast as it can. */
  async speedDown({ port, seconds }: { port: number; seconds: number }) {
    const connection = await way.connect({ address: PC, port });
    const reader = connection.readable.getReader();
    // The first moments are slower, because the code is not compiled well yet.
    for (const end = now() + 500; now() < end; ) await reader.read();
    const start = now();
    let bytes = 0;
    while (now() - start < seconds * 1000) bytes += (await reader.read()).value!.length;
    const speed = bytes / (now() - start) / 1000;
    connection.reset();
    return speed;
  },
  /** MB/s to a server that throws everything away. */
  async speedUp({ port, seconds, chunk = 65536 }: { port: number; seconds: number; chunk?: number }) {
    const connection = await way.connect({ address: PC, port });
    const writer = connection.writable.getWriter();
    const data = new Uint8Array(chunk);
    for (const end = now() + 500; now() < end; ) await writer.write(data);
    const start = now();
    let bytes = 0;
    while (now() - start < seconds * 1000) {
      await writer.write(data);
      bytes += chunk;
    }
    const speed = bytes / (now() - start) / 1000;
    connection.reset();
    return speed;
  },
  /** Milliseconds to open one connection after the other: the median, and the slowest of 100. */
  async timeToOpen({ port, count }: { port: number; count: number }) {
    const times: number[] = [];
    for (let i = 0; i < count; i++) {
      const start = now();
      const connection = await way.connect({ address: PC, port });
      times.push(now() - start);
      connection.reset();
    }
    times.sort((a, b) => a - b);
    return { median: times[count >> 1]!, slow: times[Math.floor(count * 0.99)]! };
  },
  /** Opens many connections to a server that sends everything back, and keeps them. Returns how long that took. */
  async hold({ port, count }: { port: number; count: number }) {
    const start = now();
    // On macOS, only 128 can wait until the server takes them. The answers show that it has.
    for (let left = count; left > 0; left -= 100) {
      const more = await Promise.all(Array.from({ length: Math.min(left, 100) }, () => way.connect({ address: PC, port })));
      await Promise.all(more.map(greet));
      held.push(...more);
    }
    return now() - start;
  },
  /** Uses all connections that are held at once. Returns how long that took. */
  async useHeld() {
    const start = now();
    await Promise.all(held.map(greet));
    return now() - start;
  },
  async letGo() {
    for (const { reset } of held.splice(0)) reset();
  },
};

export type Calls = typeof calls;

platform.parent.listen(async ({ id, name, argument }: { id: number; name: keyof Calls; argument: never }) => {
  try {
    platform.parent.post({ id, result: await calls[name](argument) });
  } catch (error) {
    platform.parent.post({ id, error: (error as Error).stack ?? String(error) });
  }
});
