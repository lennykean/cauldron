// A copy from extension/api-client/test, made by scripts/copy-client-tests.ts. Do not change it here.

// Everything that does not need Docker.

import assert from 'node:assert/strict';
import { afterEach, suite, test } from 'node:test';
import { ApiError, ConnectionError, DockerClient, isUnsupported, jsonResponse, MessageConnection, messagePortChannel, PullTracker, serveMessages, splitImageName, streamOf, WebSocketConnection, type ApiRequest, type ApiResponse } from '../../../extension/api-client/src/index.ts';

const encode = (text: string) => new TextEncoder().encode(text);

// Open ports would keep the test process running.
const ports: MessagePort[] = [];
afterEach(() => ports.splice(0).forEach((port) => port.close()));

/** A client whose requests are answered by `answer`, over a real message channel. */
function clientFor(answer: (request: ApiRequest) => Promise<ApiResponse>) {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1);
  serveMessages(messagePortChannel(port1), { request: answer });
  const connection = new MessageConnection(messagePortChannel(port2));
  return { connection, docker: new DockerClient(connection), breakConnection: () => port1.close() };
}

test('image names are split as the docker command does', () => {
  assert.deepEqual(splitImageName('nginx'), { name: 'nginx', tag: 'latest' });
  assert.deepEqual(splitImageName('nginx:alpine'), { name: 'nginx', tag: 'alpine' });
  assert.deepEqual(splitImageName('localhost:5000/team/app'), { name: 'localhost:5000/team/app', tag: 'latest' });
  assert.deepEqual(splitImageName('localhost:5000/team/app:1.2'), { name: 'localhost:5000/team/app', tag: '1.2' });
  assert.deepEqual(splitImageName('nginx:alpine@sha256:abc'), { name: 'nginx', tag: 'sha256:abc' });
});

test('an engine that lacks a request is not mistaken for one that lacks an object', () => {
  for (const [status, message] of [
    [404, 'page not found'],
    [404, 'GET /cauldron/v1/files is not part of the API that wci supports'],
    [404, 'GET /cauldron/v1/files is not part of the first version of the API'],
    [501, 'This machine has no method readFiles'],
  ] as const) assert.equal(isUnsupported(new ApiError(status, message)), true, message);
  for (const [status, message] of [
    [404, 'No such container: web'],
    [404, 'open /app: no such file or directory'],
    [500, 'page not found'],
  ] as const) assert.equal(isUnsupported(new ApiError(status, message)), false, message);
  assert.equal(isUnsupported(new Error('page not found')), false);
});

test('pull progress never goes back and ends at 1', () => {
  const tracker = new PullTracker();
  const messages = [
    { status: 'Pulling from library/nginx', id: 'alpine' },
    { status: 'Already exists', id: 'a' },
    { status: 'Pulling fs layer', id: 'b' },
    { status: 'Downloading', id: 'description', progressDetail: { current: 1, total: 2 } },
    { status: 'Download complete', id: 'description' },
    { status: 'Downloading', id: 'b', progressDetail: { current: 50, total: 100 } },
    { status: 'Download complete', id: 'b' },
    { status: 'Downloading', id: 'b', progressDetail: { current: 60, total: 100 } },
    { status: 'Extracting', id: 'b', progressDetail: { current: 100, total: 100 } },
    { status: 'Pull complete', id: 'b' },
    { status: 'Status: Downloaded newer image for nginx:alpine' },
  ];
  const steps = messages.map((message) => tracker.add(message));
  assert.deepEqual(steps[2], { layers: 2, finished: 1, fraction: 0 }, 'nothing was downloaded yet');
  assert.deepEqual(steps[4], steps[2], 'the description of the image is not a layer');
  assert.equal(steps[8]!.finished, 1, 'a layer that is still being unpacked is not finished');
  steps.reduce((before, after) => (assert.ok(after.fraction >= before.fraction), after));
  assert.deepEqual(steps.at(-1), { layers: 2, finished: 2, fraction: 1 });
});

suite('the message channel', () => {
  test('output arrives complete, however it is cut into pieces', async () => {
    const frame = (stream: number, text: string) => [stream, 0, 0, 0, 0, 0, 0, encode(text).length, ...encode(text)];
    const bytes = Uint8Array.from([...frame(1, 'first '), ...frame(2, 'oh no'), ...frame(1, ''), ...frame(1, 'second')]);
    for (const size of [1, 3, 8, 11, bytes.length]) {
      const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) => bytes.slice(index * size, (index + 1) * size));
      const { docker } = clientFor(async () => ({ status: 200, headers: { 'content-type': 'application/vnd.docker.multiplexed-stream' }, body: streamOf(...pieces) }));
      const output = { stdout: '', stderr: '' };
      for await (const { stream, data } of await docker.containers.logs('web')) output[stream] += new TextDecoder().decode(data);
      assert.deepEqual(output, { stdout: 'first second', stderr: 'oh no' });
    }
  });

  test('errors have the status and the message from Docker', async () => {
    const { docker } = clientFor(async () => jsonResponse(404, { message: 'No such container: web' }));
    await assert.rejects(docker.containers.start('web'), (error) => error instanceof ApiError && error.status === 404 && error.message === 'No such container: web');
  });

  test('an error in the middle of a pull makes the pull fail', async () => {
    const { docker } = clientFor(async () => ({ status: 200, headers: {}, body: streamOf(encode('{"status":"Pulling"}\n{"error":"no space left"}\n')) }));
    await assert.rejects(async () => {
      for await (const _ of await docker.images.pull('nginx'));
    }, /no space left/);
  });

  test('a fast sender waits for a slow reader', async () => {
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (controller) => (sent++, controller.enqueue(chunk)) });
    const { connection } = clientFor(async () => ({ status: 200, headers: {}, body: endless }));
    const { body } = await connection.request({ method: 'GET', path: '/' });
    const reader = body.getReader();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const before = sent;
    assert.ok(before < 20, `sent ${before} chunks although nobody reads`);
    for (let i = 0; i < 100; i++) await reader.read();
    assert.ok(sent >= 100 && sent < 120, `sent ${sent} chunks for 100 that were read`);
    await reader.cancel();
  });

  test('input can end while output goes on, and also waits for the other side', async () => {
    const received: number[] = [];
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    let finish!: () => void;
    const { connection } = clientFor(async () => ({
      status: 101,
      headers: {},
      body: new ReadableStream({ start: (controller) => void (finish = () => (controller.enqueue(encode(`got ${received.reduce((a, b) => a + b, 0)}`)), controller.close())) }),
      input: new WritableStream({ write: async (data) => (await opened, void received.push(data.byteLength)), close: () => finish() }),
    }));
    const { body, input } = await connection.request({ method: 'POST', path: '/', upgrade: true });
    const writer = input!.getWriter();
    let written = 0;
    const writing = (async () => {
      for (let i = 0; i < 40; i++) await writer.write(new Uint8Array(32 * 1024)).then(() => written++);
      await writer.close();
    })();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(written < 40, 'the input has to wait while the program does not read it');
    open();
    await writing;
    assert.equal(await new Response(body as BodyInit).text(), `got ${40 * 32 * 1024}`);
  });

  test('cancelling reaches the other side, before and after the answer', async () => {
    const stopped: string[] = [];
    const { connection } = clientFor(async ({ path, signal }) => {
      signal!.addEventListener('abort', () => stopped.push(path));
      if (path === '/never') return new Promise(() => {});
      return { status: 200, headers: {}, body: new ReadableStream() };
    });
    const abort = new AbortController();
    const never = connection.request({ method: 'GET', path: '/never', signal: abort.signal });
    const { body } = await connection.request({ method: 'GET', path: '/streaming', signal: abort.signal });
    abort.abort();
    await assert.rejects(never, { name: 'AbortError' });
    await assert.rejects(new Response(body as BodyInit).text(), { name: 'AbortError' });
    const { body: unread } = await connection.request({ method: 'GET', path: '/unread' });
    await unread.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(stopped.sort(), ['/never', '/streaming', '/unread']);
  });

  test('when the other side disappears, everything that is open fails', async () => {
    const { connection, breakConnection } = clientFor(async ({ path }) => (path === '/never' ? new Promise(() => {}) : { status: 200, headers: {}, body: new ReadableStream() }));
    const never = connection.request({ method: 'GET', path: '/never' });
    const { body } = await connection.request({ method: 'GET', path: '/streaming' });
    breakConnection();
    await assert.rejects(never, ConnectionError);
    await assert.rejects(new Response(body as BodyInit).text(), ConnectionError);
    await assert.rejects(connection.request({ method: 'GET', path: '/later' }), ConnectionError);
  });
});

test('without a proxy, requests fail with a ConnectionError', async () => {
  const docker = new DockerClient(new WebSocketConnection('http://127.0.0.1:9', 'token'));
  await assert.rejects(docker.ping(), (error) => error instanceof ConnectionError && /Cannot connect to http:\/\/127\.0\.0\.1:9/.test(error.message));
});
