import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect, createServer as socketServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { DockerConnection } from '@cauldron/dev-proxy';
import { prefix } from '@cauldron/test-support';
import { Relay } from '@cauldron/test-support/relay';

const path = process.platform === 'win32' ? `//./pipe/${prefix}source` : join(tmpdir(), `${prefix}source`);

test('the relay delivers a large answer even when Docker closes before the panel has read it', async (t) => {
  const answer = JSON.stringify(Array.from({ length: 1024 }, (_, i) => ({ Id: String(i), Command: 'a'.repeat(1024) })));
  let requests = 0;
  const server = createServer((_, response) => {
    requests++;
    response.setHeader('Connection', 'close').end(answer);
  });
  server.listen(path);
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());

  const relay = new Relay();
  await relay.start(path);
  t.after(() => relay.stop());
  const { body } = await new DockerConnection(relay.host).request({ method: 'GET', path: '/containers/json' });
  assert.equal(requests, 1);
  const hash = createHash('sha256');
  let received = 0;
  for await (const part of body) {
    received += part.byteLength;
    hash.update(part);
    // Let the sender fill the socket while the reader is busy.
    await pause(2);
  }
  assert.equal(received, answer.length);
  assert.equal(hash.digest('hex'), createHash('sha256').update(answer).digest('hex'));
});

test('leaving the panel closes a Docker stream that can outlive its input', { timeout: 3000 }, async (t) => {
  const server = socketServer({ allowHalfOpen: true });
  server.listen(path);
  await once(server, 'listening');
  const relay = new Relay();
  await relay.start(path);
  const client = connect(relay.host.replace(/^\w+:\/\//, ''));
  const [source] = await once(server, 'connection') as [Socket];
  const closed = new Promise<void>((resolve) => source.once('close', () => resolve()));
  // Like an attached terminal, Docker can still write after it receives EOF.
  source.resume();
  source.on('error', (error: NodeJS.ErrnoException) => assert.match(error.code!, /^(EPIPE|ECONNRESET)$/));
  const writing = setInterval(() => source.write('output'), 5);
  t.after(async () => {
    clearInterval(writing);
    client.destroy();
    source.destroy();
    await relay.stop();
    await server[Symbol.asyncDispose]();
  });
  await once(client, 'data');
  client.destroy();
  await closed;
});
