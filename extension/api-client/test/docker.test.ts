// The whole client against a real Docker, once for each way to connect.

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, suite, test } from 'node:test';
import { DockerConnection, startProxy, type Proxy } from '@cauldron/dev-proxy';
import { cleanUp, collect, eventually, prefix, preparePull, pullTestImage, TEST_IMAGE, text } from '@cauldron/test-support';
import { ApiError, DockerClient, MessageConnection, messagePortChannel, PullTracker, serveMessages, WebSocketConnection, type Connection, type DockerEvent } from '../src/index.ts';

/** Small enough to pull it in every test run. Nothing else should use it. */
const PULL_IMAGE = 'busybox:1.36.1-musl';

const labels = { Labels: { 'cauldron.dev': 'true' } };
const encode = (text: string) => new TextEncoder().encode(text);

before(pullTestImage);
after(cleanUp);

let proxy: Proxy;
before(async () => (proxy = await startProxy({ docker: new DockerConnection() })));
after(() => proxy.close());

const ports: MessagePort[] = [];
after(() => ports.forEach((port) => port.close()));

/** How the panel connects today. */
const throughProxy = () => new WebSocketConnection(proxy.address, proxy.token);

/** How it will connect to wci, with the real Docker standing in for wci. */
const throughMessagePort = () => {
  const { port1, port2 } = new MessageChannel();
  ports.push(port1);
  serveMessages(messagePortChannel(port1), new DockerConnection());
  return new MessageConnection(messagePortChannel(port2));
};

for (const [name, connect] of Object.entries({ 'through the proxy': throughProxy, 'through a MessagePort': throughMessagePort })) {
  suite(name, { concurrency: true }, () => contract(name.split(' ').at(-1)!.toLowerCase(), connect));
}

function contract(id: string, connect: () => Connection) {
  let docker: DockerClient;
  before(() => (docker = new DockerClient(connect())));

  const create = (name: string, script: string, options = {}) => docker.containers.create({ name: `${prefix}${id}-${name}`, Image: TEST_IMAGE, Cmd: ['sh', '-c', script], ...labels, ...options });

  test('system', async () => {
    await docker.ping();
    assert.match((await docker.version()).Version, /^\d+\./);
    assert.equal((await docker.info()).OSType, 'linux');
  });

  test('the life of a container', async () => {
    // Without the handler, a shell that is process 1 ignores SIGTERM.
    const { Id, Warnings } = await create('life', 'trap "exit 5" TERM; while true; do sleep 0.1; done', { Env: ['COLOR=red'], HostConfig: { Memory: 64 * 1024 * 1024 } });
    assert.deepEqual(Warnings ?? [], []);
    const inspect = async () => (await docker.containers.inspect(Id)).State;
    assert.equal((await inspect()).Status, 'created');

    await docker.containers.start(Id);
    await docker.containers.start(Id); // Docker answers "nothing to do".
    const [listed] = await docker.containers.list({ filters: { name: [`${prefix}${id}-life`] } });
    assert.equal(listed!.Id, Id);
    assert.equal(listed!.State, 'running');
    const details = await docker.containers.inspect(`${prefix}${id}-life`);
    assert.ok(details.Config.Env!.includes('COLOR=red'));
    assert.equal(details.HostConfig.Memory, 64 * 1024 * 1024);

    const waiting = docker.containers.wait(Id);
    await docker.containers.stop(Id, { timeout: 5 });
    assert.equal((await waiting).StatusCode, 5);
    assert.equal((await inspect()).ExitCode, 5);

    await docker.containers.restart(Id, { timeout: 1 });
    assert.equal((await inspect()).Running, true);
    await docker.containers.kill(Id);
    await docker.containers.wait(Id);
    assert.equal((await inspect()).ExitCode, 137);

    await docker.containers.remove(Id);
    await assert.rejects(docker.containers.inspect(Id), (error) => error instanceof ApiError && error.status === 404 && /No such container/.test(error.message));
  });

  test('logs arrive while the program runs', async () => {
    const { Id } = await create('logs', 'echo one; echo two >&2; cat', { OpenStdin: true, StdinOnce: true, AttachStdin: true });
    await docker.containers.start(Id);
    const seen: string[] = [];
    for await (const { stream, data } of await docker.containers.logs(Id, { follow: true })) {
      seen.push(`${stream}: ${Buffer.from(data)}`);
      if (seen.length !== 2) continue;
      // The program waits for this, so the lines before have arrived while it ran.
      const writer = (await docker.containers.attach(Id)).input.getWriter();
      await writer.write(encode('three\n'));
      await writer.close();
    }
    assert.deepEqual([...seen].sort(), ['stderr: two\n', 'stdout: one\n', 'stdout: three\n']);
    assert.equal(seen[2], 'stdout: three\n');
    assert.equal(text(await collect(await docker.containers.logs(Id, { tail: 1 }))), 'three\n');
  });

  test('attach goes both ways', async () => {
    const { Id } = await create('attach', 'cat; echo "input ended"; sleep 0.5; echo bye', { OpenStdin: true, StdinOnce: true, AttachStdin: true, AttachStdout: true, AttachStderr: true });
    const { output, input } = await docker.containers.attach(Id);
    await docker.containers.start(Id);
    const reader = output.getReader();
    const read = async () => Buffer.from((await reader.read()).value!.data).toString();
    const writer = input.getWriter();
    await writer.write(encode('hello\n'));
    assert.equal(await read(), 'hello\n', 'the answer comes before the input ends');
    await writer.close();
    assert.equal(await read(), 'input ended\n');
    assert.equal(await read(), 'bye\n', 'output still arrives after the input ended');
    assert.equal((await reader.read()).done, true);
  });

  test('attach to a terminal, and change its size', async () => {
    const { Id } = await docker.containers.create({ name: `${prefix}${id}-terminal`, Image: TEST_IMAGE, Cmd: ['sh'], Tty: true, OpenStdin: true, ...labels });
    const { output, input } = await docker.containers.attach(Id);
    await docker.containers.start(Id);
    let screen = '';
    const reading = (async () => {
      for await (const { stream, data } of output) screen += `${stream === 'stdout' ? '' : stream}${Buffer.from(data)}`;
    })();
    await docker.containers.resize(Id, { width: 90, height: 25 });
    const writer = input.getWriter();
    await writer.write(encode('stty size\n'));
    await eventually('the new size of the terminal', () => screen.includes('25 90\r\n'));
    await writer.write(encode('exit 6\n'));
    await reading;
    assert.equal((await docker.containers.wait(Id)).StatusCode, 6);
  });

  test('exec, with and without a terminal', async () => {
    const { Id } = await create('exec', 'sleep 60');
    await docker.containers.start(Id);

    const plain = await docker.exec.create(Id, { Cmd: ['sh', '-c', 'echo out; echo err >&2; exit 4'], AttachStdout: true, AttachStderr: true });
    const chunks = await collect((await docker.exec.start(plain.Id)).output);
    assert.equal(text(chunks.filter(({ stream }) => stream === 'stdout')), 'out\n');
    assert.equal(text(chunks.filter(({ stream }) => stream === 'stderr')), 'err\n');
    assert.equal((await docker.exec.inspect(plain.Id)).ExitCode, 4);

    const shell = await docker.exec.create(Id, { Cmd: ['sh'], Tty: true, AttachStdin: true, AttachStdout: true, AttachStderr: true });
    const { output, input } = await docker.exec.start(shell.Id, { tty: true });
    let screen = '';
    const reading = (async () => {
      for await (const { data } of output) screen += Buffer.from(data).toString();
    })();
    await docker.exec.resize(shell.Id, { width: 100, height: 30 });
    const writer = input.getWriter();
    await writer.write(encode('stty size\n'));
    await eventually('the new size of the terminal', () => screen.includes('30 100'));
    await writer.write(encode('exit 3\n'));
    await reading;
    assert.equal((await docker.exec.inspect(shell.Id)).ExitCode, 3);

    // More than fits into one message, or into what may be on its way at once.
    const big = await docker.exec.create(Id, { Cmd: ['md5sum'], AttachStdin: true, AttachStdout: true, AttachStderr: true });
    const data = randomBytes(5_000_000);
    const session = await docker.exec.start(big.Id);
    const writing = session.input.getWriter();
    await writing.write(data);
    await writing.close();
    assert.equal(text(await collect(session.output)), `${createHash('md5').update(data).digest('hex')}  -\n`);

    const detached = await docker.exec.create(Id, { Cmd: ['touch', '/done'] });
    await docker.exec.startDetached(detached.Id);
    await eventually('the detached command', async () => (await docker.exec.inspect(detached.Id)).ExitCode === 0);
  });

  test('networks and volumes', async () => {
    const network = await docker.networks.create({ Name: `${prefix}${id}-net`, ...labels });
    assert.ok((await docker.networks.list()).some(({ Id }) => Id === network.Id));
    assert.equal((await docker.networks.inspect(network.Id)).Driver, 'bridge');
    const volume = await docker.volumes.create({ Name: `${prefix}${id}-vol`, Labels: { ...labels.Labels, color: 'red' } });
    assert.equal(volume.Labels!.color, 'red');
    assert.ok((await docker.volumes.list()).some(({ Name }) => Name === volume.Name));
    assert.equal((await docker.volumes.inspect(volume.Name)).Name, volume.Name);

    const { Id } = await create('uses-both', 'true', { HostConfig: { NetworkMode: `${prefix}${id}-net`, Binds: [`${volume.Name}:/data`] } });
    await docker.containers.start(Id);
    await docker.containers.wait(Id);
    assert.deepEqual(Object.keys((await docker.containers.inspect(Id)).NetworkSettings.Networks), [`${prefix}${id}-net`]);
    await docker.containers.remove(Id);
    await docker.networks.remove(network.Id);
    await docker.volumes.remove(volume.Name);
    await assert.rejects(docker.networks.inspect(network.Id), { status: 404 });
    await assert.rejects(docker.volumes.inspect(volume.Name), { status: 404 });
  });

  test('events, from the moment that the request was accepted', async () => {
    const abort = new AbortController();
    const events = await docker.events({ filters: { type: ['container'] }, signal: abort.signal });
    const { Id } = await create('events', 'exit 3');
    await docker.containers.start(Id);
    await docker.containers.wait(Id);
    await docker.containers.remove(Id);
    const seen: DockerEvent[] = [];
    for await (const event of events) {
      if (event.Actor.ID === Id) seen.push(event);
      if (seen.at(-1)?.Action === 'destroy') break;
    }
    assert.deepEqual(seen.map(({ Action }) => Action).filter((action) => ['create', 'start', 'die', 'destroy'].includes(action)), ['create', 'start', 'die', 'destroy']);
    assert.equal(seen.find(({ Action }) => Action === 'die')!.Actor.Attributes.exitCode, '3');
  });

  test('a stream can be stopped', async () => {
    const { Id } = await create('long', `yes ${'x'.repeat(500)} | head -c 5000000; sleep 60`);
    await docker.containers.start(Id);
    const abort = new AbortController();
    const logs = await docker.containers.logs(Id, { follow: true, signal: abort.signal });
    let received = 0;
    await assert.rejects(async () => {
      for await (const { data } of logs) if ((received += data.byteLength) > 1_000_000) abort.abort();
    }, { name: 'AbortError' });
    // The connection still works for everything else.
    await docker.containers.remove(Id, { force: true });
  });
}

test('images: pull, list, inspect and remove', async () => {
  const { finished } = await preparePull(PULL_IMAGE);
  const docker = new DockerClient(throughProxy());
  const tracker = new PullTracker();
  let progress = { layers: 0, finished: 0, fraction: 0 };
  for await (const message of await docker.images.pull(PULL_IMAGE)) progress = tracker.add(message);
  assert.ok(progress.layers > 0);
  assert.equal(progress.finished, progress.layers);

  const { Id, Os } = await docker.images.inspect(PULL_IMAGE);
  assert.equal(Os, 'linux');
  assert.ok((await docker.images.list()).some((image) => image.Id === Id));
  assert.ok((await docker.images.remove(PULL_IMAGE)).length > 0);
  await assert.rejects(docker.images.inspect(PULL_IMAGE), { status: 404 });
  await finished();
  await assert.rejects(docker.images.pull('cauldron-ext-test.invalid/nothing:here'), ApiError);
});

test('a connection to the proxy recovers when the proxy comes back', async () => {
  const first = await startProxy({ docker: new DockerConnection() });
  const docker = new DockerClient(new WebSocketConnection(first.address, first.token));
  await docker.ping();
  const events = await docker.events();
  await first.close();
  await assert.rejects(collect(events), { name: 'ConnectionError' });
  await assert.rejects(docker.ping(), { name: 'ConnectionError' });

  const second = await startProxy({ docker: new DockerConnection(), port: Number(new URL(first.address).port) });
  await assert.rejects(docker.ping(), (error) => error instanceof ApiError && error.status === 401 && /access token/.test(error.message));
  await new DockerClient(new WebSocketConnection(second.address, second.token)).ping();
  await second.close();
});
