// Where the proxy looks for Docker. Uses a made-up configuration of the docker command.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { dockerHost } from '../src/index.ts';

let folder: string;
const usual = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';

async function addContext(name: string, Host: string): Promise<void> {
  const meta = join(folder, 'contexts/meta', createHash('sha256').update(name).digest('hex'));
  await mkdir(meta, { recursive: true });
  await writeFile(join(meta, 'meta.json'), JSON.stringify({ Name: name, Endpoints: { docker: { Host } } }));
}

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'cauldron-docker-host-'));
  await addContext('first', 'unix:///first.sock');
  await addContext('second', 'unix:///second.sock');
});
after(() => rm(folder, { recursive: true }));

test('Docker is found in the same places and order as by the docker command', async () => {
  const DOCKER_CONFIG = folder;
  assert.equal(dockerHost({ DOCKER_CONFIG }), usual, 'without any configuration');
  assert.equal(dockerHost({ DOCKER_CONFIG, DOCKER_CONTEXT: 'default' }), usual);

  await writeFile(join(folder, 'config.json'), JSON.stringify({ currentContext: 'first' }));
  assert.equal(dockerHost({ DOCKER_CONFIG }), 'unix:///first.sock', 'the context that is in use');
  assert.equal(dockerHost({ DOCKER_CONFIG, DOCKER_CONTEXT: 'second' }), 'unix:///second.sock');
  assert.equal(dockerHost({ DOCKER_CONFIG, DOCKER_CONTEXT: 'second', DOCKER_HOST: 'unix:///host.sock' }), 'unix:///host.sock');
});

test('a context that does not exist is an error, and not the usual Docker', () => {
  assert.throws(() => dockerHost({ DOCKER_CONFIG: folder, DOCKER_CONTEXT: 'third' }), /There is no Docker context with the name third/);
});
