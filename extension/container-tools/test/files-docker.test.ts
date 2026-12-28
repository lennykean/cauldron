// Files of a container in a real Docker, which has no requests for them.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DockerClient, WebSocketConnection } from '@cauldron/api-client';
import { DockerConnection, startProxy } from '@cauldron/dev-proxy';
import { cleanUp, prefix, pullTestImage, TEST_IMAGE } from '@cauldron/test-support';
import { copyFiles, filesThrough } from '../src/files.ts';
import { testFiles } from './files-cases.ts';

testFiles(async () => {
  await pullTestImage();
  const proxy = await startProxy({ docker: new DockerConnection() });
  const connection = new WebSocketConnection(proxy.address, proxy.token);
  const docker = new DockerClient(connection);
  const { Id } = await docker.containers.create({ name: `${prefix}files`, Image: TEST_IMAGE, Cmd: ['sleep', '600'] });
  await docker.containers.start(Id);
  return {
    connection,
    place: { container: Id },
    async close() {
      await docker.containers.remove(Id, { force: true, volumes: true }).catch(() => {});
      await proxy.close();
      await cleanUp();
    },
  };
});

test('copying a folder across two containers sharing one volume does not recurse', async () => {
  await pullTestImage();
  const proxy = await startProxy({ docker: new DockerConnection() });
  const connection = new WebSocketConnection(proxy.address, proxy.token);
  const docker = new DockerClient(connection);
  const volume = `${prefix}shared`;
  const ids: string[] = [];
  try {
    await docker.volumes.create({ Name: volume });
    for (const [suffix, mount] of [['first', '/work'], ['second', '/same']] as const) {
      const { Id } = await docker.containers.create({
        name: `${prefix}${suffix}`,
        Image: TEST_IMAGE,
        Cmd: ['sleep', '600'],
        HostConfig: { Binds: [`${volume}:${mount}`] },
      });
      ids.push(Id);
      await docker.containers.start(Id);
    }
    const filesOf = filesThrough(connection);
    const first = { container: ids[0]! };
    const second = { container: ids[1]! };
    const files = await filesOf(first);
    const encode = (text: string) => new TextEncoder().encode(text);
    const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    await files.writeFile(first, '/work/note.txt', encode('hello'), { create: true, overwrite: true });
    await files.createDirectory(first, '/work/sub');
    await files.writeFile(first, '/work/sub/a.txt', encode('one'), { create: true, overwrite: true });

    await copyFiles(filesOf, first, '/work', second, '/same/next', { overwrite: false, move: false });
    assert.equal(decode(await files.readFile(second, '/same/next/note.txt')), 'hello');
    assert.equal(decode(await files.readFile(second, '/same/next/sub/a.txt')), 'one');
    assert.deepEqual((await files.readDirectory(second, '/same/next')).map((e) => e.name).sort(), ['note.txt', 'sub']);

    await copyFiles(filesOf, first, '/work', second, '/same/sub/nested', { overwrite: false, move: false });
    assert.equal(decode(await files.readFile(second, '/same/sub/nested/sub/a.txt')), 'one');
    assert.deepEqual((await files.readDirectory(second, '/same/sub/nested/sub')).map((e) => e.name), ['a.txt']);
  } finally {
    for (const id of ids) await docker.containers.remove(id, { force: true, volumes: true }).catch(() => {});
    await docker.volumes.remove(volume, { force: true }).catch(() => {});
    await proxy.close();
    await cleanUp();
  }
});
