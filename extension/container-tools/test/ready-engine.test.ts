// Programs that Cauldron has ready for extensions, in containers of the real engine: node core/scripts/build.ts web

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { CauldronClient, DockerClient, MessageConnection, messagePortChannel } from '@cauldron/api-client';
import { Cauldron } from '../../../core/web/cauldron.ts';
import { enterPlace, findPlace } from '../place.ts';
import { Programs, READY } from '../ready/programs.ts';

let docker: DockerClient;
let cauldron: CauldronClient;
let close: () => Promise<void>;

before(async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'ready-'));
  const engine = await Cauldron.start({ folder });
  const { port, disconnect } = await engine.connect();
  const connection = new MessageConnection(messagePortChannel(port));
  [docker, cauldron] = [new DockerClient(connection), new CauldronClient(connection)];
  close = async () => {
    disconnect();
    engine.stop();
    await rm(folder, { recursive: true, force: true });
  };
  for await (const _ of await docker.images.pull('alpine:3.20.5'));
});
after(() => close?.());

const PATH = `/usr/local/bin:/usr/bin:/bin:/opt/cauldron/bin:${READY}`;

async function create(name: string, programs: string[] = [], Labels: Record<string, string> = {}): Promise<string> {
  const { Id } = await docker.containers.create({ name, Image: 'alpine:3.20.5', Cmd: ['sleep', '1000'], Labels });
  if (programs.length) await cauldron.files.createFolder({ container: Id }, '/usr/bin');
  for (const program of programs) await cauldron.files.write({ container: Id }, program, new TextEncoder().encode('its own'), { mode: 0o755 });
  return Id;
}

/** The files that the page has, and which of them were loaded. */
function pageWith(version: string) {
  const loaded: string[] = [];
  const programs = new Programs(cauldron, async (name) => {
    loaded.push(name);
    return gzipSync(`${name} ${version}`);
  });
  return { programs, loaded };
}

const read = async (container: string, file: string) => new TextDecoder().decode(await cauldron.files.read({ container }, file));

test('a container with a language gets what extensions look for, once', async () => {
  const container = await create('with-go', ['/usr/bin/go']);
  const { programs, loaded } = pageWith('1');
  await programs.prepare(container, PATH);
  assert.deepEqual(loaded.sort(), ['dlv.gz', 'gopls.gz']);
  assert.equal(await read(container, `${READY}/gopls`), 'gopls.gz 1');
  const { mode, modified } = await cauldron.files.stat({ container }, `${READY}/gopls`);
  assert.equal(mode & 0o777, 0o755);
  await programs.prepare(container, PATH);
  assert.equal((await cauldron.files.stat({ container }, `${READY}/gopls`)).modified, modified);
});

test('what the container has itself is not brought', async () => {
  const container = await create('with-both', ['/usr/bin/go', '/usr/bin/gopls']);
  const { programs, loaded } = pageWith('1');
  await programs.prepare(container, PATH);
  assert.deepEqual(loaded, ['dlv.gz']);
});

test('a container without the language gets nothing', async () => {
  const container = await create('without');
  const { programs, loaded } = pageWith('1');
  await programs.prepare(container, PATH);
  assert.deepEqual(loaded, []);
  await assert.rejects(cauldron.files.stat({ container }, READY));
});

test('another version of the page replaces its program', async () => {
  const container = await create('replaced');
  assert.equal(await pageWith('1').programs.in(container, 'gopls'), `${READY}/gopls`);
  await pageWith('2').programs.in(container, 'gopls');
  assert.equal(await read(container, `${READY}/gopls`), 'gopls.gz 2');
});

test('only a dev environment has the folder in its PATH, and as the last one', async () => {
  for (const [name, labels] of [['shop-dev', { 'cauldron.environment': 'shop', 'cauldron.environment.folder': '/srv' }], ['web', {}]] as const) {
    await docker.containers.start(await create(name, [], labels));
    const place = await findPlace({ docker, cauldron }, name === 'web' ? { container: name } : { environment: 'shop' });
    const { env } = await enterPlace({ docker, cauldron }, place);
    assert.equal(env.PATH!.split(':').at(-1), name === 'web' ? '/opt/cauldron/bin' : READY);
  }
});
