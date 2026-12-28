// The world outside, for world.c. `createWorld` says what is at which port.
import type { Connection, Duplex, OutgoingConnection, SocketFile } from '../../../machine/src/gossamer.ts';
import type { KernelGossamer } from '../../../machine/src/kernel-gossamer.ts';
import type { ConnectionEnd } from '../../../machine/src/types.ts';

const SITE = '93.184.216.34';
const SOCKET = '/var/run/docker.sock';

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (data: Uint8Array) => new TextDecoder().decode(data);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readAll({ readable }: Duplex): Promise<string> {
  let text = '';
  for await (const chunk of readable) text += decode(chunk);
  return text;
}

async function answer({ writable }: Duplex, text: string): Promise<void> {
  const writer = writable.getWriter();
  await writer.write(encode(text));
  await writer.close();
}

/** Ends both directions, without waiting for the program. */
function hangUp({ readable, writable }: Duplex): void {
  void readable.cancel();
  void writable.close();
}

/** As in world.c. */
function addUp(sum: number, data: Uint8Array): number {
  for (const byte of data) sum = ((sum << 5) | (sum >>> 27)) ^ byte;
  return sum >>> 0;
}

const describe = (total: number, sum: number) => `${total} bytes, ${sum.toString(16).padStart(8, '0')}`;

/**
 * All connections besides those that ask, and the traffic since the last time, without what differs
 * in each run. The first time, everything begins.
 */
function createPicture(gossamer: KernelGossamer, own: string): () => string {
  let before: { received: number; sent: number } | undefined;
  /** Connections of other tests have lower numbers. */
  let first = 0;
  gossamer.remember(own, 'example.com', SITE);
  const describeEnd = ({ container, pid, address, port, name }: ConnectionEnd) => {
    const place = port === 0 ? address : `${address}:${port >= 32768 ? 'any' : port}`;
    return [container === own ? 'here' : (container ?? 'outside'), pid === null ? 'nobody' : pid > 0 ? 'a program' : pid, place, name].filter(Boolean).join(' ');
  };
  return () => {
    if (!before) gossamer.connections.watch(true);
    const { open, ended } = gossamer.connections.read();
    const connections = [...open, ...ended];
    const [{ received, sent }] = gossamer.traffic(own);
    if (!before) {
      first = Math.max(...connections.map(({ id }) => id));
      before = { sent: sent.bytes, received: received.bytes };
    }
    const shown = connections.filter(({ id, server }) => id > first && server.port !== 98).sort((a, b) => a.id - b.id);
    const lines = shown.map((connection) => {
      const { protocol, client, server, sent, received, opened, closed, sentAt, receivedAt, error, published, through } = connection;
      // Our clock only has whole milliseconds.
      const now = Date.now() + 1;
      const times = [sentAt, receivedAt, closed ?? now].filter((time) => time !== null);
      const isInOrder = opened <= Math.min(...times) && Math.max(...times) <= (closed ?? now);
      return `  ${protocol}: ${describeEnd(client)} -> ${describeEnd(server)}, ${sent} there, ${received} back` +
        `${published ? `, published as ${published}` : ''}${through ? `, through ${through}` : ''}${error ? `, ${error}` : ''}${closed ? ', closed' : ''}${isInOrder ? '' : `, but at strange times: ${times}`}\n`;
    });
    const traffic = `  ${sent.bytes - before.sent} bytes sent, ${received.bytes - before.received} received\n`;
    before = { sent: sent.bytes, received: received.bytes };
    return lines.join('') + traffic;
  };
}

export async function createWorld(gossamer: KernelGossamer, container: string): Promise<void> {
  const describeConnections = createPicture(gossamer, container);
  let givenUp = 0;
  let visit = 'nobody came';
  let file: SocketFile;
  const openApi = async (greeting: string) => {
    file = await gossamer.openSocket(container, SOCKET, async (connection) => {
      const { pid, uid, gid } = connection.program;
      const question = await readAll(connection);
      await answer(connection, `${greeting} ${question}, says ${pid > 1 || pid === 1 ? 'a program' : pid} of ${uid}:${gid}`);
    });
  };
  await openApi('OK');
  // For programs/sockets.c, which is a wosix program.
  await gossamer.openSocket(container, '/run/http.sock', async (connection) => {
    const { value } = await connection.readable.getReader().read();
    const [request] = decode(value!).split('\r\n');
    await answer(connection, `HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nYou asked for ${request}\n`);
  });

  /** What happens at each port. */
  const ports: Record<number, (connection: Connection) => unknown> = {
    80: async (connection) => answer(connection, (await readAll(connection)).toUpperCase()),
    84: async (connection) => {
      await connection.readable.getReader().read();
      connection.reset();
    },
    85: async (connection) => {
      void connection.readable.cancel();
      const writer = connection.writable.getWriter();
      let sum = 0;
      let total = 0;
      for (let i = 0; i < 40; i++) {
        // Uint8Array.from would take a second for all of them, and much longer on a busy PC.
        const part = new Uint8Array(77_777 * ((i % 5) + 1));
        for (let j = 0; j < part.length; j++) part[j] = i * 3 + j * 5;
        sum = addUp(sum, part);
        total += part.length;
        await writer.write(part);
      }
      await writer.close();
      console.error(`download: ${describe(total, sum)}`);
    },
    86: async (connection) => {
      let sum = 0;
      let total = 0;
      for await (const chunk of connection.readable) {
        sum = addUp(sum, chunk);
        total += chunk.length;
      }
      await answer(connection, describe(total, sum));
    },
    87: () => {},
    90: async (connection) => {
      void connection.readable.cancel();
      await answer(connection, String(givenUp));
    },
    91: async (connection) => {
      void connection.readable.cancel();
      await answer(connection, visit);
    },
    92: async (connection) => {
      const flow = gossamer.datagrams(container, 5353, { published: 5300, through: 'cauldron-bridge' });
      flow.onData = (data) => {
        visit = `the answer: ${decode(data)}`;
        flow.close();
      };
      hangUp(connection);
      await sleep(5);
      flow.send(encode('a packet'));
    },
    93: (connection) => {
      file.close();
      hangUp(connection);
    },
    94: async (connection) => {
      await openApi('Again');
      hangUp(connection);
    },
    95: async (connection) => {
      void connection.readable.cancel();
      const writer = connection.writable.getWriter();
      const part = new Uint8Array(1 << 20);
      for (let i = 0; i < 1000; i++) await writer.write(part);
      await writer.close();
    },
    96: async (connection) => {
      for await (const _ of connection.readable);
      await answer(connection, 'done');
    },
    97: async (connection) => {
      const writer = connection.writable.getWriter();
      for await (const chunk of connection.readable) await writer.write(chunk);
      await writer.close();
    },
    98: async (connection) => {
      void connection.readable.cancel();
      await answer(connection, describeConnections());
    },
  };

  const refusals: Record<number, (request: OutgoingConnection) => void> = {
    81: (request) => request.refuse('ECONNREFUSED'),
    82: (request) => void setTimeout(() => request.refuse('EHOSTUNREACH'), 10),
    83: (request) => request.signal.addEventListener('abort', () => givenUp++),
    88: () => {
      throw new Error('This is on purpose');
    },
  };

  gossamer.outside = {
    connection(request) {
      const { address, port } = request.to;
      if (address !== SITE) return request.refuse('ENETUNREACH');
      if (refusals[port]) return refusals[port](request);
      request.carriedBy(port === 80 ? 'scry' : 'cauldron-bridge');
      const connection = request.accept();
      Promise.resolve(ports[port]!(connection)).catch((error) => console.error(port, error));
    },
    datagram({ to, data, carriedBy, reply, refuse }) {
      carriedBy('cauldron-bridge');
      if (to.port === 7) reply(encode(decode(data).toUpperCase()));
      if (to.port === 1) refuse('ECONNREFUSED');
    },
    lookup: async ({ query, limit }) => encode(`${decode(query)} ${limit}`),
    ping: async ({ address }) => address === SITE,
  };

  // Visits every TCP port that opens.
  gossamer.watchPorts(async () => {
    const port = gossamer.listening(container).find(({ protocol }) => protocol === 'tcp');
    if (!port) return void (visit += ', and then the port closed');
    try {
      const connection = await gossamer.connect(container, port.port);
      await answer(connection, 'good evening');
      visit = `the visitor got: ${await readAll(connection)}`;
    } catch (error) {
      visit = `the visitor failed: ${error}`;
    }
  });
}
