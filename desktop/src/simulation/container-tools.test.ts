// The scripts that the editor's container tools run in a container, with the stand-in's shell.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExecContainerFiles } from '../../../extension/container-tools/src/files.ts';
import { startKit } from './test-kit.ts';

for (const image of ['alpine', 'debian:stable-slim']) {
  test(`the editor reads and changes files in ${image}`, async (t) => {
    const { docker } = await startKit(t, { speed: 50, images: [image] });
    const { Id: container } = await docker.containers.create({ Image: image, Cmd: ['sleep', '1000'], Env: [] });
    await docker.containers.start(container);
    const place = { container };
    const files = new ExecContainerFiles(docker);
    const text = async (path: string) => new TextDecoder().decode(await files.readFile(place, path));

    const root = await files.readDirectory(place, '/');
    assert.deepEqual(root.find(({ name }) => name === 'etc'), { name: 'etc', kind: 'directory', symlink: false });
    // In Debian, /bin is a link to a folder.
    assert.deepEqual(root.find(({ name }) => name === 'bin'), { name: 'bin', kind: 'directory', symlink: image !== 'alpine' });

    const options = { create: true, overwrite: true };
    const name = "/tmp/a name with 'quotes', $HOME and *";
    const content = "It's 100% $HOME\n\\n and a last line without an end";
    await files.writeFile(place, name, new TextEncoder().encode(content), options);
    assert.equal(await text(name), content);
    const { kind, size, symlink, mtime } = await files.stat(place, name);
    assert.deepEqual([kind, size, symlink], ['file', content.length, false]);
    assert.ok(Math.abs(mtime - Date.now()) < 60_000);
    await files.writeFile(place, '/tmp/.hidden', new Uint8Array(), options);
    assert.deepEqual((await files.readDirectory(place, '/tmp')).map(({ name }) => name).sort(), ['.hidden', name.slice(5)]);

    // Every byte, in more than one piece.
    const bytes = new Uint8Array(300_000).map((_, i) => (i * 7 + (i >> 8)) % 256);
    await files.writeFile(place, '/tmp/bytes', bytes, options);
    assert.deepEqual(await files.readFile(place, '/tmp/bytes'), bytes);

    await files.createDirectory(place, '/tmp/folder');
    await files.rename(place, '/tmp/bytes', '/tmp/folder/bytes', { overwrite: false });
    const fails = (promise: Promise<unknown>, code: string) => assert.rejects(promise, { name: 'ContainerFileError', code });
    await fails(files.rename(place, name, '/tmp/folder/bytes', { overwrite: false }), 'FileExists');
    await fails(files.delete(place, '/tmp/folder', { recursive: false }), 'Unavailable');
    await files.delete(place, '/tmp/folder', { recursive: true });
    await fails(files.stat(place, '/tmp/folder/bytes'), 'FileNotFound');
    await fails(files.readFile(place, '/etc'), 'FileIsADirectory');
    await fails(files.readDirectory(place, '/etc/passwd'), 'FileNotADirectory');
    await fails(files.writeFile(place, '/nope/x', bytes, options), 'FileNotFound');
    await fails(files.createDirectory(place, '/etc'), 'FileExists');
    await fails(files.writeFile(place, name, bytes, { create: true, overwrite: false }), 'FileExists');
  });
}
