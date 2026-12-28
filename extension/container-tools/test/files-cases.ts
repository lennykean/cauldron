// What files have to do, whoever does it.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Connection, FilePlace } from '@cauldron/api-client';
import { ContainerFileError, copyFiles, filesThrough, type FileErrorCode, type PlaceFiles } from '../src/files.ts';

export interface Place {
  connection: Connection;
  /** Is empty, except for `/tmp`. */
  place: FilePlace;
  close(): Promise<void>;
}

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const fails = (action: Promise<unknown>, code: FileErrorCode) => assert.rejects(action, (error) => error instanceof ContainerFileError && error.code === code);

export function testFiles(setUp: () => Promise<Place>): void {
  let place: FilePlace;
  let files: PlaceFiles;
  let close: (() => Promise<void>) | undefined;

  before(async () => {
    const it = await setUp();
    ({ place, close } = it);
    files = await filesThrough(it.connection)(place);
  });
  after(() => close?.());

  const write = (path: string, content: Uint8Array | string, options = { create: true, overwrite: true }) =>
    files.writeFile(place, path, typeof content === 'string' ? encode(content) : content, options);
  const read = async (path: string) => decode(await files.readFile(place, path));

  test('writes and reads text, bytes, empty files and unusual names', async () => {
    await files.createDirectory(place, '/box');
    assert.equal((await files.stat(place, '/box')).kind, 'directory');

    await write('/box/hello world.txt', 'first line\n', { create: true, overwrite: false });
    assert.equal(await read('/box/hello world.txt'), 'first line\n');
    const { kind, size, mtime } = await files.stat(place, '/box/hello world.txt');
    assert.deepEqual([kind, size], ['file', 11]);
    assert.ok(Math.abs(Date.now() - mtime) < 3600_000, `${new Date(mtime)}`);

    await write('/box/hello world.txt', 'updated content');
    assert.equal(await read('/box/hello world.txt'), 'updated content');

    await write('/box/.env', '');
    assert.equal(await read('/box/.env'), '');

    const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255, 0, 42]);
    await write('/box/data.bin', bytes);
    assert.deepEqual(await files.readFile(place, '/box/data.bin'), bytes);

    // The same as a stream, for big files.
    await files.writeStream(place, '/box/data.bin', new Blob([bytes]).stream());
    const stream = (await files.readStream(place, '/box/data.bin')) as ReadableStream<Uint8Array<ArrayBuffer>>;
    assert.deepEqual(new Uint8Array(await new Response(stream).arrayBuffer()), bytes);

    await files.createDirectory(place, '/box/sub');
    const entries = await files.readDirectory(place, '/box');
    const kinds = Object.fromEntries(entries.map(({ name, kind }) => [name, kind]));
    assert.deepEqual(kinds, { 'hello world.txt': 'file', '.env': 'file', 'data.bin': 'file', sub: 'directory' });
  });

  test('copies a folder with everything in it, whoever does it', async () => {
    await files.createDirectory(place, '/from');
    await files.createDirectory(place, '/from/deep');
    await write('/from/deep/a.txt', 'one');
    const byHand = new Proxy(files, { get: (it, name) => (name === 'copy' ? undefined : (it[name as keyof PlaceFiles] as Function | undefined)?.bind(it)) });
    for (const [to, who] of [['/by-hand', byHand], ['/copy', files]] as const) {
      const copyTo = (to: string) => copyFiles(async () => who, place, '/from', place, to);
      await copyTo(to);
      assert.equal(await read(`${to}/deep/a.txt`), 'one');
      await assert.rejects(copyTo('/from/deep/more'), /copied into itself/);
      await fails(copyTo(to), 'FileExists');
    }
    await write('/copy/deep/a.txt', 'keep');
    const other = { container: 'second' };
    for (const move of [true, false]) {
      await fails(copyFiles(async () => byHand, place, '/from', move ? other : place, '/copy', { overwrite: true, move }), 'Unavailable');
      assert.equal(await read('/from/deep/a.txt'), 'one');
      assert.equal(await read('/copy/deep/a.txt'), 'keep');
    }
    if (files.copy) {
      await copyFiles(async () => files, place, '/from', place, '/copy', { overwrite: true, move: false });
      assert.equal(await read('/copy/deep/a.txt'), 'one');
      await fails(copyFiles(async () => files, place, '/from', place, '/from', { overwrite: true, move: true }), 'Unavailable');
      assert.equal(await read('/from/deep/a.txt'), 'one');
    }
    for (const path of ['/from', '/by-hand', '/copy']) await files.delete(place, path, { recursive: true });
  });

  test('moves and removes, and says what is wrong as VS Code expects it', async () => {
    await files.rename(place, '/box/data.bin', '/box/moved.bin', { overwrite: false });
    await fails(files.stat(place, '/box/data.bin'), 'FileNotFound');
    assert.equal((await files.stat(place, '/box/moved.bin')).kind, 'file');

    await fails(write('/box/moved.bin', 'x', { create: true, overwrite: false }), 'FileExists');
    await fails(write('/box/missing.txt', 'x', { create: false, overwrite: true }), 'FileNotFound');
    await fails(write('/nowhere/a.txt', 'x'), 'FileNotFound');
    await fails(files.createDirectory(place, '/box/sub'), 'FileExists');
    await fails(files.rename(place, '/box/moved.bin', '/box/.env', { overwrite: false }), 'FileExists');
    await fails(files.readFile(place, '/box/sub'), 'FileIsADirectory');
    await fails(files.readDirectory(place, '/box/moved.bin'), 'FileNotADirectory');

    if (!files.copy) {
      // Through docker exec, mv would replace this child even though the folder was selected.
      await write('/box/sub/moved.bin', 'unrelated');
      await fails(files.rename(place, '/box/moved.bin', '/box/sub', { overwrite: true }), 'Unavailable');
      assert.equal(await read('/box/sub/moved.bin'), 'unrelated');
      assert.equal((await files.stat(place, '/box/moved.bin')).kind, 'file');
      await fails(files.rename(place, '/box/sub', '/box/sub/child', { overwrite: true }), 'Unavailable');
      await write('/box/before', 'replace');
      await files.rename(place, '/box/before', '/box/sub/moved.bin', { overwrite: true });
      assert.equal(await read('/box/sub/moved.bin'), 'replace');
    }
    await write('/box/sub/nested.txt', 'hi');
    await assert.rejects(files.delete(place, '/box/sub', { recursive: false }));
    await files.delete(place, '/box/sub', { recursive: true });
    await fails(files.stat(place, '/box/sub'), 'FileNotFound');
  });
}
