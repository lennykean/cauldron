// Containers and this PC, in Node: published ports, and what containers reach.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { imagesFolder } from '../cli/images.ts';
import { inNetwork, Sandbox, until } from './sandbox.ts';

const images = imagesFolder() ?? '';
const isReady = existsSync(fileURLToPath(new URL('../../cpu/dist/emulator.wasm', import.meta.url))) && existsSync(join(images, 'alpine.tar'));
const options = { skip: isReady ? false : 'needs the emulator and alpine', timeout: 60_000 };
const read = async (path: string) => new Uint8Array(await readFile(join(images, path.replace('rootfs/', ''))));

/** A server on this PC, on a port that nobody uses. */
async function serve(accept: (socket: Socket) => void): Promise<{ server: Server; port: number }> {
  const server = createServer(accept).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, port: (server.address() as { port: number }).port };
}

/** A port that was free a moment ago. */
async function freePort(): Promise<number> {
  const { server, port } = await serve(() => {});
  await new Promise((resolve) => server.close(resolve));
  return port;
}

let sandbox: Sandbox;
before(async () => void (isReady && (sandbox = await Sandbox.start(read))));
after(() => sandbox?.stop());

test('a published port leads to a program in the container', options, async () => {
  const hostPort = await freePort();
  const port = { protocol: 'tcp', hostAddress: '127.0.0.1', hostPort, containerPort: 80 } as const;
  const container = await sandbox.container('alpine', { networks: [inNetwork(1, 2)], ports: [port] });
  const program = await container.start(['nc', '-l', '-p', '80'], { input: true });
  await until(async () => (await sandbox.machine.listening(container.spec.id)).length, 'The port does not open');
  const answer = fetch(`http://127.0.0.1:${hostPort}/hello`).then((response) => response.text());
  assert.match(await program.shows('\r\n\r\n'), /^GET \/hello HTTP\/1\.1\r\n/);
  const { connections } = await sandbox.machine.live();
  const connection = connections.find(({ published }) => published === hostPort);
  assert.deepEqual([connection?.client.container, connection?.client.address, connection?.server.pid], [null, '172.18.0.1', 1]);
  assert.equal(connection?.through, 'cauldron-bridge');
  await program.type('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi');
  assert.equal(await answer, 'hi');
  await program.handle.endInput();
  assert.equal((await program.result()).code, 0);
  // The port closes with the container.
  await until(async () => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const socket = connect(hostPort, '127.0.0.1').on('connect', () => resolve(false)).on('error', () => resolve(true));
    const isClosed = await promise;
    socket.destroy();
    return isClosed;
  }, 'The port stays open');
});

test('a container that wants a port of another program does not start', options, async () => {
  const { server, port: hostPort } = await serve(() => {});
  try {
    const port = { protocol: 'tcp', hostAddress: '127.0.0.1', hostPort, containerPort: 80 } as const;
    const container = await sandbox.container('alpine', { networks: [inNetwork(1, 3)], ports: [port] });
    await assert.rejects(container.start(['true']), { code: 'EADDRINUSE' });
  } finally {
    server.close();
  }
});

test('containers do not reach servers on this PC', options, async () => {
  let visitors = 0;
  const { server, port } = await serve((socket) => {
    visitors++;
    socket.end('secret');
  });
  try {
    const container = await sandbox.container('alpine', { networks: [inNetwork(1, 4)] });
    for (const address of ['127.0.0.1', '172.18.0.1', 'host.docker.internal']) {
      const { code, stdout, stderr } = await container.run(['nc', address, `${port}`]);
      assert.equal(code, 1, `${address}: ${stdout}${stderr}`);
    }
    assert.equal(visitors, 0);
  } finally {
    server.close();
  }
});
