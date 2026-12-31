// Programs that extensions run in a container, through the engine. Its containers are stand-ins, so this needs no
// Docker, but the engine: node core/scripts/build.ts web

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { CauldronClient, DockerClient, MessageConnection, messagePortChannel } from '@cauldron/api-client';
import { Cauldron } from '../../../core/web/cauldron.ts';
import type { Program } from '../api.ts';
import { enterPlace, findPlace } from '../place.ts';
import { startProgram } from '../src/programs.ts';

let docker: DockerClient;
let cauldron: CauldronClient;
let container: string;
let close: () => Promise<void>;

before(async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'container-tools-'));
  const engine = await Cauldron.start({ folder });
  const { port, disconnect } = await engine.connect();
  const connection = new MessageConnection(messagePortChannel(port));
  docker = new DockerClient(connection);
  cauldron = new CauldronClient(connection);
  close = async () => {
    disconnect();
    engine.stop();
    await rm(folder, { recursive: true, force: true });
  };
  for await (const _ of await docker.images.pull('alpine:3.20.5'));
  container = await create('shop-dev', { 'cauldron.environment': 'shop', 'cauldron.environment.folder': '/workspaces/shop' });
  await docker.containers.start(container);
});
after(() => close?.());

const create = async (name: string, labels: Record<string, string> = {}) =>
  (await docker.containers.create({ name, Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'], WorkingDir: '/srv', Env: ['COLOR=red'], Labels: labels })).Id;

const run = (command: string[], options: { folder?: string; env?: Record<string, string | undefined> } = {}) => startProgram(docker, cauldron, { container, command, ...options });
const text = (stream: Program['stdout']) => new Response(stream as ReadableStream<Uint8Array<ArrayBuffer>>).text();
const outputs = async ({ stdout, stderr }: Program) => Promise.all([text(stdout), text(stderr)]);

test('input goes in, and both outputs come out', async () => {
  const cat = run(['cat']);
  const input = cat.stdin.getWriter();
  await input.write(new TextEncoder().encode('through the container'));
  await input.close();
  assert.deepEqual(await outputs(cat), ['through the container', '']);
  assert.deepEqual(await cat.ended, { code: 0, signal: null });
  assert.deepEqual(await outputs(run(['sh', '-c', 'echo out; echo problem >&2'])), ['out\n', 'problem\n']);
});

test('a program has its folder, its variables and its exit code', async () => {
  assert.deepEqual(await outputs(run(['pwd'], { folder: '/etc' })), ['/etc\n', '']);
  const [variables] = await outputs(run(['env'], { env: { SIZE: '3', NOTHING: undefined } }));
  assert.match(variables, /^COLOR=red$/m);
  assert.match(variables, /^SIZE=3$/m);
  assert.doesNotMatch(variables, /NOTHING/);
  const failing = run(['false']);
  await outputs(failing);
  assert.deepEqual(await failing.ended, { code: 1, signal: null });
});

test('a program that is not there fails like in Node', async () => {
  const missing = run(['no-such-program']);
  await assert.rejects(missing.ended, { code: 'ENOENT' });
  await assert.rejects(missing.pid, { code: 'ENOENT' });
});

test('a program waits while nobody reads', async () => {
  const yes = run(['yes']);
  assert.ok((await yes.pid) > 0);
  // Without that, everything that it can write in this time would be in the memory of the editor.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const reader = yes.stdout.getReader();
  let size = 0;
  for (const end = Date.now() + 100; Date.now() < end; ) size += (await reader.read()).value!.length;
  assert.ok(size > 0);
});

test('finds a dev environment by its name, and any container', async () => {
  assert.deepEqual(await findPlace({ docker, cauldron }, { environment: 'shop' }), { name: 'shop', isEnvironment: true, folder: '/workspaces/shop', home: '/root', containerName: 'shop-dev', container, volume: undefined, isOff: false });
  const web = await create('web');
  assert.deepEqual(await findPlace({ docker, cauldron }, { container: 'web' }), { name: 'web', isEnvironment: false, folder: '/srv', home: '/root', containerName: 'web', container: web, isOff: true });
  await assert.rejects(findPlace({ docker, cauldron }, { environment: 'nothing' }), /There is no environment with the name nothing/);
});

test('going into a container says what programs have there, and never starts it', async () => {
  const stopped = await create('stopped');
  const place = await findPlace({ docker, cauldron }, { container: 'stopped' });
  await assert.rejects(enterPlace({ docker, cauldron }, place), /stopped does not run\. Start it first\./);
  assert.equal((await docker.containers.inspect(stopped)).State.Running, false);
  await docker.containers.start(stopped);
  const { user, home, env } = await enterPlace({ docker, cauldron }, place);
  assert.deepEqual({ user, home, color: env.COLOR }, { user: 'root', home: '/root', color: 'red' });
  assert.match(env.PATH!, /^\/opt\/cauldron\/starters:\/usr.*:\/opt\/cauldron\/bin$/);
});
