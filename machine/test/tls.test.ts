import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import test from 'node:test';
import { createServer } from 'node:tls';
import { bridgeModule } from '../src/bridge-module.ts';
import { BridgeLink } from '../src/bridge-link.ts';
import { type Connection, NetworkError } from '../src/gossamer.ts';
import { HttpClient } from '../src/http.ts';
import { secure, secureRegistry } from '../src/tls.ts';
import { connectionOf } from '../src/way-out-node.ts';

const skip = !existsSync(new URL('../../bridge/client/build/bridge-client.wasm', import.meta.url)) && 'needs bridge/client/build.sh';

test('the same module starts a bridge link and rejects an untrusted certificate before sending HTTP', { skip }, async t => {
  const link = new BridgeLink(await bridgeModule(), { bufferedAmount: 0 } as WebSocket, {
    address: '10.0.0.2', gateway: '10.0.0.1', mtu: 1500, onBroken(error) { throw error; },
  });
  t.after(() => link.close());

  const server = createServer({
    key: readFileSync(new URL('../../tests/images/node/tls-key.pem', import.meta.url)),
    cert: readFileSync(new URL('../../tests/images/node/tls-cert.pem', import.meta.url)),
  }, () => assert.fail('the handshake should have failed'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const tried: string[] = [];
  const opening = secureRegistry({
    lookup: async () => ['192.0.2.1', '192.0.2.2', '192.0.2.3'],
    connect: async ({ address, port }) => {
      tried.push(address);
      if (address === '192.0.2.1') throw new NetworkError('ECONNREFUSED');
      const socket = connect(port, '127.0.0.1');
      t.after(() => { socket.destroy(); });
      await once(socket, 'connect');
      return connectionOf(socket);
    },
  }, 'localhost', (server.address() as AddressInfo).port, new AbortController().signal);
  await assert.rejects(opening, (error: Error) => {
    assert.ok(!(error instanceof NetworkError));
    assert.match(error.message, /TLS: .*certificate/i);
    return true;
  });
  // A failed TCP attempt can try the next address. A failed certificate cannot.
  assert.deepEqual(tried, ['192.0.2.1', '192.0.2.2']);
});

test('a stalled first address leaves time for fallback and closes a late socket', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = Promise.withResolvers<Connection>();
  const started = Promise.withResolvers<AbortSignal>();
  const tried: string[] = [];
  const stop = new AbortController();
  const opening = secureRegistry({
    lookup: async () => ['192.0.2.1', '192.0.2.2'],
    connect: async ({ address }, signal) => {
      tried.push(address);
      if (address === '192.0.2.1') {
        started.resolve(signal!);
        return first.promise;
      }
      throw new NetworkError('ECONNREFUSED');
    },
  }, 'registry.example', 443, stop.signal);
  const attempt = await started.promise;
  assert.equal(attempt.aborted, false);
  t.mock.timers.tick(5000);
  assert.equal(attempt.aborted, true);
  assert.equal(stop.signal.aborted, false);
  await assert.rejects(opening, { code: 'ECONNREFUSED' });
  assert.deepEqual(tried, ['192.0.2.1', '192.0.2.2']);
  const closed = Promise.withResolvers<void>();
  first.resolve({ reset: closed.resolve } as Connection);
  await closed.promise;
});

test('cancelling a registry connection stops address fallback', async () => {
  const stop = new AbortController();
  const tried: string[] = [];
  await assert.rejects(secureRegistry({
    lookup: async () => ['192.0.2.1', '192.0.2.2'],
    connect: async ({ address }, signal) => {
      tried.push(address);
      stop.abort();
      assert.equal(signal?.aborted, true);
      throw new NetworkError('ECONNRESET');
    },
  }, 'registry.example', 443, stop.signal), { name: 'AbortError' });
  assert.deepEqual(tried, ['192.0.2.1']);
});

test('cancelling a TLS handshake closes the underlying connection', { skip, timeout: 5000 }, async () => {
  const stop = new AbortController();
  let resets = 0;
  const result = secure('registry.example', {
    readable: new ReadableStream(),
    writable: new WritableStream({ write() { stop.abort(); } }),
    reset() { resets++; },
  }, undefined, stop.signal);
  await assert.rejects(result);
  assert.equal(resets, 1);
});

test('an incomplete TLS handshake never yields a writable line', { skip }, async () => {
  let reset = false;
  const hello: Uint8Array[] = [];
  await assert.rejects(secure('registry.example', {
    readable: new ReadableStream({ start(controller) { controller.close(); } }),
    writable: new WritableStream({ write(bytes) { hello.push(bytes); } }),
    reset() { reset = true; },
  }), { code: 'ECONNRESET', message: /TLS connection ended/ });
  assert.equal(hello[0][0], 22); // TLS handshake
  assert.ok(reset);
});

test('a reset on a reused TLS line retries once across a worker transfer', async t => {
  let connections = 0;
  let requests = 0;
  const client = new HttpClient(async () => {
    connections++;
    let replies!: ReadableStreamDefaultController<Uint8Array>;
    const readable = new ReadableStream<Uint8Array>({ start(controller) { replies = controller; } });
    const writable = new WritableStream<Uint8Array>({
      write() {
        if (++requests === 2) {
          replies.error(new DOMException('TLS connection ended without close_notify', 'NetworkError'));
          return;
        }
        replies.enqueue(new TextEncoder().encode('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
      },
    });
    return structuredClone({ readable, writable }, { transfer: [readable, writable] });
  });
  t.after(() => client.close());
  for (let i = 0; i < 2; i++) {
    const response = await client.request({ method: 'GET', target: '/', headers: [['Host', 'registry.example']] });
    assert.equal(await new Response(response.body).text(), 'ok');
  }
  assert.equal(requests, 3);
  assert.equal(connections, 2);
});
