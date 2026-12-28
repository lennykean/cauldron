// Runs the same programs with Node's own modules and with ours, and compares what they see. The computer behind our
// modules is this PC.

import { deepEqual } from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { nodeApi } from '../bundle.ts';
import { programs } from './programs.ts';
import { thisPc } from './this-pc.ts';

let folder: string;
let server: Server;
let ours: Pick<typeof import('./bundled.ts'), 'programs' | 'setHost'>;

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'node-api-'));
  await using build = await rolldown({ input: join(import.meta.dirname, 'bundled.ts'), ...nodeApi() });
  const file = join(folder, 'bundled.mjs');
  await build.write({ file, format: 'esm', codeSplitting: false });
  ours = await import(pathToFileURL(file).href);
  ours.setHost(thisPc);

  server = createServer((request, response) => {
    if (request.url === '/echo') {
      response.setHeader('Content-Type', 'text/plain');
      request.setEncoding('utf8').on('data', (text) => response.write(`${request.headers['x-word']} ${text}`)).on('end', () => response.end());
    } else if (request.url === '/pieces') {
      for (let i = 0; i < 100; i++) response.write(`piece ${i} `.repeat(100));
      response.end('ended.');
    } else response.writeHead(404, 'Nobody here').end();
  });
  // Says twice something, and then what it has heard.
  server.on('upgrade', (_request, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: words\r\n\r\none ');
    setTimeout(() => socket.write('two '), 100);
    socket.on('data', (data) => socket.end(data));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(folder, { recursive: true, force: true });
});

for (const [name, program] of Object.entries(programs)) {
  test(name, { timeout: 30_000 }, async () => {
    const { port } = server.address() as AddressInfo;
    // Both get the same path, because it is a part of messages.
    const place = join(folder, name);
    const run = async (program: (folder: string, port: number) => Promise<unknown>) => {
      await mkdir(place);
      try {
        return await program(place, port);
      } finally {
        await rm(place, { recursive: true });
      }
    };
    const wanted = await run(program);
    deepEqual(await run(ours.programs[name]!), wanted);
  });
}
