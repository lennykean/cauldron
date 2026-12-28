// How the proxy listens, and the most important rules once more against the real Docker.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { after, before, suite, test } from 'node:test';
import { DockerClient, WebSocketConnection, type DockerEvent } from '@cauldron/api-client';
import { cleanUp, docker as direct, eventually, prefix, pullTestImage, TEST_IMAGE } from '@cauldron/test-support';
import WebSocket from 'ws';
import { DockerConnection, routes, startProxy, type Proxy } from '../src/index.ts';
import { FakeDocker } from './fake-docker.ts';

const FOLDER = join(import.meta.dirname, '../../.cache');

suite('the proxy', () => {
  let fake: FakeDocker;
  let proxy: Proxy;
  before(async () => (proxy = await startProxy({ docker: (fake = new FakeDocker()) })));
  after(() => proxy.close());

  test('listens on 127.0.0.1 only', async () => {
    const port = Number(new URL(proxy.address).port);
    const canConnect = (host: string) =>
      new Promise((resolve) => {
        const socket = connect({ host, port, timeout: 1000 });
        const finish = (result: boolean) => (socket.destroy(), resolve(result));
        socket.on('connect', () => finish(true)).on('error', () => finish(false)).on('timeout', () => finish(false));
      });
    assert.equal(await canConnect('127.0.0.1'), true);
    const others = Object.values(networkInterfaces()).flat().map((network) => network!.address).filter((address) => address !== '127.0.0.1');
    assert.ok(others.length > 0);
    assert.deepEqual(await Promise.all(others.map(canConnect)), others.map(() => false));
  });

  test('creates a new token each time it starts', async () => {
    const another = await startProxy({ docker: fake });
    await another.close();
    assert.match(proxy.token, /^[0-9a-f]{64}$/);
    assert.notEqual(another.token, proxy.token);
  });

  test('refuses requests without the token, before it looks at them', async () => {
    fake.requests.length = 0;
    const attempts: Record<string, string>[] = [{}, { authorization: '' }, { authorization: proxy.token }, { authorization: `Bearer ${'0'.repeat(64)}` }, { authorization: `Basic ${proxy.token}` }, { 'x-token': proxy.token }];
    for (const { method, path } of [...routes, { method: 'GET', path: '/nothing' }]) {
      for (const headers of attempts) assert.equal((await fetch(proxy.address + path.replace(/:\w+/, FakeDocker.ours.container), { method, headers })).status, 401);
      assert.equal((await fetch(`${proxy.address}${path}?token=${proxy.token}`, { method })).status, 401);
    }
    const upgrade = (path: string, headers: Record<string, string>) =>
      new Promise((resolve, reject) => {
        const request = http.request(proxy.address + path, { method: 'POST', headers: { connection: 'Upgrade', upgrade: 'tcp', ...headers } });
        request.on('response', (response) => resolve(response.resume().statusCode)).on('upgrade', (_, socket) => (socket.destroy(), resolve(101))).on('error', reject).end();
      });
    assert.equal(await upgrade('/containers/our-container/attach', {}), 401);
    const socket = (path: string, protocols: string[]) =>
      new Promise((resolve) => {
        const socket = new WebSocket(proxy.address.replace('http', 'ws') + path, protocols);
        socket.on('open', () => (socket.close(), resolve('open'))).on('unexpected-response', (_, response) => resolve(response.statusCode)).on('error', () => {});
      });
    const channel = '/cauldron/v1/channel';
    for (const protocols of [[], ['cauldron.v1'], ['cauldron.v1', 'token.'], ['cauldron.v1', `token.${'0'.repeat(64)}`]]) assert.equal(await socket(channel, protocols), 401);
    assert.deepEqual(fake.requests, [], 'nothing reached Docker');

    assert.equal(await socket(channel, ['cauldron.v1', `token.${proxy.token}`]), 'open');
    assert.equal(await socket('/containers/json', ['cauldron.v1', `token.${proxy.token}`]), 404);
    assert.equal(await upgrade('/containers/our-container/attach', { authorization: `Bearer ${proxy.token}` }), 101);
    assert.equal(await upgrade('/containers/other-container/attach', { authorization: `Bearer ${proxy.token}` }), 404);
  });

  test('is not impressed by messages that make no sense', async () => {
    for (const message of ['null', '[]', '{}', '{"type":"request"}', 'x', Buffer.alloc(0), Buffer.alloc(3)]) {
      const socket = new WebSocket(`${proxy.address.replace('http', 'ws')}/cauldron/v1/channel`, ['cauldron.v1', `token.${proxy.token}`]);
      const closed = new Promise((resolve) => socket.on('close', resolve));
      socket.on('open', () => socket.send(message));
      await closed;
    }
    const docker = new DockerClient(new WebSocketConnection(proxy.address, proxy.token));
    await assert.rejects(docker.containers.create({ Image: 5 as never }), { status: 400 });
    await docker.ping();
  });

  test('answers with an error when Docker is not running', async () => {
    const lonely = await startProxy({ docker: new DockerConnection(`npipe:////./pipe/${prefix}nothing`) });
    const response = await fetch(`${lonely.address}/containers/json`, { headers: { authorization: `Bearer ${lonely.token}` } });
    assert.equal(response.status, 502);
    assert.match((await response.json()).message, /^Cannot connect to the Docker daemon at npipe:.*Is the docker daemon running\?$/);
    await lonely.close();
  });

  test('refuses requests that are too large', async () => {
    const response = await fetch(`${proxy.address}/containers/create`, { method: 'POST', headers: { authorization: `Bearer ${proxy.token}` }, body: JSON.stringify({ Image: 'app:1', Env: ['x'.repeat(2_000_000)] }) });
    assert.equal(response.status, 413);
  });
});

suite('with the real Docker', { concurrency: true }, () => {
  let proxy: Proxy;
  let docker: DockerClient;
  before(async () => {
    await pullTestImage();
    proxy = await startProxy({ docker: new DockerConnection() });
    docker = new DockerClient(new WebSocketConnection(proxy.address, proxy.token));
  });
  after(async () => {
    await proxy.close();
    await cleanUp();
  });

  test('a container without the label is neither visible nor changeable', async () => {
    const events: DockerEvent[] = [];
    const watching = docker.events().then(async (stream) => {
      for await (const event of stream) events.push(event);
    }).catch(() => {});

    // This test never removes a container without the label. It ends and removes itself.
    const name = `${prefix}no-label`;
    const { Id } = await direct.containers.create({ name, Image: TEST_IMAGE, Cmd: ['sleep', '12'], Volumes: { '/data': {} }, HostConfig: { AutoRemove: true } });
    await direct.containers.start(Id);
    const { State, Mounts } = await direct.containers.inspect(Id);
    const volume = Mounts[0]!.Name!;

    assert.ok(!(await docker.containers.list({ all: true })).some((container) => container.Id === Id));
    assert.ok(!(await docker.volumes.list()).some(({ Name }) => Name === volume));
    const { containers, volumes, exec } = docker;
    for (const id of [Id, name, Id.slice(0, 12)]) {
      const attempts = {
        inspect: () => containers.inspect(id), logs: () => containers.logs(id), attach: () => containers.attach(id), wait: () => containers.wait(id), resize: () => containers.resize(id, { width: 80, height: 24 }),
        start: () => containers.start(id), stop: () => containers.stop(id, { timeout: 0 }), restart: () => containers.restart(id, { timeout: 0 }), kill: () => containers.kill(id), remove: () => containers.remove(id, { force: true, volumes: true }),
        exec: () => exec.create(id, { Cmd: ['true'] }),
      };
      for (const [what, attempt] of Object.entries(attempts)) await assert.rejects(attempt, { status: 404, message: `No such container: ${id}` }, what);
    }
    await assert.rejects(volumes.inspect(volume), { status: 404 });
    await assert.rejects(volumes.remove(volume, { force: true }), { status: 404 });
    await assert.rejects(containers.create({ name, Image: TEST_IMAGE }), (error: Error) => /already in use by a container without the label/.test(error.message) && !error.message.includes(Id));
    await assert.rejects(containers.create({ Image: TEST_IMAGE, HostConfig: { Binds: [`${volume}:/data`] } }), /already exists, but without the label/);

    const now = await direct.containers.inspect(Id);
    assert.deepEqual([now.State.Running, now.State.StartedAt, now.State.Pid], [true, State.StartedAt, State.Pid], 'it still runs as if nothing had happened');
    await direct.volumes.inspect(volume);

    // Its end is not visible either, but the events of a container with the label are.
    await eventually('the container without the label to remove itself', async () => !(await direct.containers.inspect(Id).catch(() => undefined)), 20_000);
    const marker = await docker.containers.create({ name: `${prefix}marker`, Image: TEST_IMAGE });
    await eventually('the event of the other container', () => events.some(({ Actor }) => Actor.ID === marker.Id));
    assert.ok(!events.some((event) => JSON.stringify(event).includes(Id) || JSON.stringify(event).includes(volume)));
    void watching;
  });

  test('nothing on this PC that has no label is visible', async () => {
    // These may be someone's own containers, so this only ever reads.
    const others = (await direct.containers.list({ all: true })).filter(({ Labels }) => Labels['cauldron.dev'] !== 'true');
    for (const { Id } of others) await assert.rejects(docker.containers.inspect(Id), { status: 404 });
    const networks = (await direct.networks.list()).filter(({ Labels }) => Labels['cauldron.dev'] !== 'true');
    assert.ok(networks.some(({ Name }) => Name === 'bridge'));
    for (const { Id, Name } of networks) for (const id of [Id, Name]) await assert.rejects(docker.networks.inspect(id), { status: 404 });
    // Docker itself would refuse to remove this one, so the attempt is safe.
    await assert.rejects(docker.networks.remove('bridge'), { status: 404, message: 'network bridge not found' });
  });

  test('everything it creates has the label', async () => {
    const network = await docker.networks.create({ Name: `${prefix}net` });
    const { Id } = await docker.containers.create({
      name: `${prefix}labels`, Image: TEST_IMAGE, Cmd: ['sleep', '60'], Volumes: { '/anonymous': {} },
      HostConfig: { NetworkMode: `${prefix}net`, Binds: [`${prefix}bind:/bind`], Mounts: [{ Type: 'volume', Source: `${prefix}mount`, Target: '/mount' }, { Type: 'volume', Target: '/unnamed' }], PortBindings: { '80/tcp': [{}] } },
    });
    await docker.containers.start(Id);
    const { Config, Mounts, NetworkSettings } = await direct.containers.inspect(Id);
    assert.equal(Config.Labels!['cauldron.dev'], 'true');
    assert.equal((await direct.networks.inspect(network.Id)).Labels['cauldron.dev'], 'true');
    assert.deepEqual(Mounts.map(({ Destination }) => Destination).sort(), ['/anonymous', '/bind', '/mount', '/unnamed']);
    for (const { Name } of Mounts) assert.equal((await direct.volumes.inspect(Name!)).Labels!['cauldron.dev'], 'true', Name);
    assert.deepEqual(NetworkSettings.Ports['80/tcp']!.map(({ HostIp }) => HostIp), ['127.0.0.1'], 'the port is not open to the network');

    await docker.containers.remove(Id, { force: true, volumes: true });
    for (const { Name, Destination } of Mounts) if (Destination === '/anonymous') await assert.rejects(direct.volumes.inspect(Name!), { status: 404 }, 'anonymous volumes go with the container');
  });

  test('the docker command works through it, in both directions', async () => {
    await mkdir(FOLDER, { recursive: true });
    const config = await mkdtemp(join(FOLDER, 'docker-config-'));
    await writeFile(join(config, 'config.json'), JSON.stringify({ HttpHeaders: { Authorization: `Bearer ${proxy.token}` } }));
    const command = (args: string[], input = '') =>
      new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        const env = { ...process.env, DOCKER_CONFIG: config, DOCKER_HOST: proxy.address.replace('http', 'tcp') };
        const child = execFile('docker', args, { env, timeout: 30_000 }, (error, stdout, stderr) => resolve({ code: Number(error?.code ?? 0), stdout, stderr }));
        child.stdin!.end(input);
      });
    try {
      const run = ['run', '--rm', '-i', '--name', `${prefix}command`, TEST_IMAGE];
      assert.deepEqual(await command([...run, 'sh', '-c', 'cat; echo end >&2; exit 7'], 'hello\n'), { code: 7, stdout: 'hello\n', stderr: 'end\n' });
      const { code, stderr } = await command(['run', '--rm', '--privileged', TEST_IMAGE, 'true']);
      assert.equal(code, 125);
      assert.match(stderr, /HostConfig\.Privileged is not supported/);
    } finally {
      await rm(config, { recursive: true });
    }
  });
});
