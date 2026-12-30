// The files of containers and volumes, for `docker cp`, `diff`, `commit` and the editor:
// node --test test/files.test.ts
// No program runs here. What to expect comes from Docker 29, which was asked the same.
import assert from 'node:assert/strict';
import { type TestContext, test } from 'node:test';
import { openImageStore } from '../src/images.ts';
import { Machine } from '../src/machine.ts';
import { Caller } from '../src/rpc.ts';
import { readTar } from '../src/tar.ts';
import type { Bytes, FileChange, FileInfo, Mount, Place } from '../src/types.ts';
import { noise, sha256 } from './images/registry.ts';
import { until } from './sandbox.ts';
import { configOf, LIBRARY, setUp } from './storage/image.ts';
import { spec, volume } from './storage/rig.ts';
import { type Entry, listOf, pack } from './storage/tar.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const MISSING = { container: 'c'.repeat(64) };

const text = (stream: Bytes): Promise<string> => new Response(stream as BodyInit).text();
const bytes = async (stream: Bytes): Promise<Uint8Array> => new Uint8Array(await new Response(stream as BodyInit).arrayBuffer());

/** In pieces that have nothing to do with what is in there. */
function streamOf(content: Uint8Array | string, piece = 1000): Bytes {
  const data = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  let at = 0;
  return new ReadableStream({
    pull(stream) {
      if (at >= data.length) return stream.close();
      stream.enqueue(new Uint8Array(data.subarray(at, (at += piece))));
    },
  });
}

async function startMachine(t: TestContext, folder: string): Promise<Machine> {
  const machine = await Machine.start({ storage: { folder }, onLog: (line) => t.diagnostic(line) });
  t.after(() => machine.stop());
  return machine;
}

/** A machine with one container that never ran. */
async function prepare(t: TestContext, mounts: Mount[] = []) {
  const { folder, image, digests } = await setUp(t);
  const machine = await startMachine(t, folder);
  await machine.create(spec(A, image, mounts));
  const container: Place = { container: A };
  return {
    folder, image, digests, machine, container,
    write: (entries: Entry[], path = '/', keepKind = false) => machine.writeFiles(container, path, streamOf(pack(entries)), { keepKind }),
    list: async (path: string, name: string) => listOf(await bytes(await machine.readFiles(container, path, name))),
    changes: async () => (await machine.changes(A)).map(({ kind, path }: FileChange) => `${kind} ${path}`),
  };
}

/** What one `docker cp` after the other left behind in the real Docker. */
const FIRST: Entry[] = [
  { path: 't', kind: 'directory', mode: 0o1755, owner: [3, 4], modified: 1e9 },
  { path: 't/a', content: 'hello', mode: 0o4755, owner: [1000, 1001], modified: 1e9 + 1 },
  { path: 't/missing/parent/b', content: 'b', mode: 0o600, modified: 1e9 + 2 },
  { path: 't/dir', kind: 'directory', mode: 0o700, owner: [7, 8], modified: 1e9 + 3 },
  { path: 't/dir/c', content: 'c', modified: 1e9 + 4 },
  { path: 't/hard', kind: 'link', target: 't/a', owner: [9, 9], modified: 1e9 + 5 },
  { path: 't/lnk', kind: 'symlink', target: '/nowhere', mode: 0o777, owner: [11, 12], modified: 1e9 + 6 },
  { path: 't/lnkdir', kind: 'symlink', target: 'dir', mode: 0o777, modified: 1e9 + 6 },
  { path: 't/pipe', kind: 'pipe', mode: 0o622, modified: 1e9 + 7 },
  { path: 't/.wh.zzz', modified: 1e9 + 8 },
];

test('unpacks archives like Docker', async (t) => {
  const { write, list, machine, container } = await prepare(t);
  await write(FIRST);
  assert.deepEqual(await list('/t', 't'), [
    't directory 1755 3:4 1000000000',
    // An ordinary file here. Only in the layers of images it has a meaning.
    't/.wh.zzz file 644 0:0 1000000008 ""',
    // It has two names, and the archive said this for the second one.
    't/a file 644 9:9 1000000005 "hello"',
    't/dir directory 700 7:8 1000000003',
    't/dir/c file 644 0:0 1000000004 "c"',
    't/hard link 644 9:9 1000000005 -> t/a',
    't/lnk symlink 777 11:12 1000000006 -> /nowhere',
    't/lnkdir symlink 777 0:0 1000000006 -> dir',
    't/missing directory 755 0:0 now',
    't/missing/parent directory 755 0:0 now',
    't/missing/parent/b file 600 0:0 1000000002 "b"',
    't/pipe pipe 622 0:0 1000000007',
  ]);
  const wrong = (kind: string, message: string) => ({ kind, message });
  const directoryOnFile: Entry[] = [{ path: 't/a', kind: 'directory', mode: 0o755 }, { path: 't/a/x', content: 'x' }];
  const fileOnDirectory: Entry[] = [{ path: 't/dir', content: 'file' }];
  await assert.rejects(write(directoryOnFile, '/', true), wrong('failed', 'cannot overwrite non-directory "/t/a" with directory "/"'));
  await assert.rejects(write(fileOnDirectory, '/', true), wrong('failed', 'cannot overwrite directory "/t/dir" with non-directory "/"'));
  await write(directoryOnFile);
  await write(fileOnDirectory);
  assert.deepEqual((await list('/t', 't')).filter((line) => /^t\/(a|dir|hard)\b/.test(line)), [
    't/a directory 755 0:0 0',
    't/a/x file 644 0:0 0 "x"',
    't/dir file 644 0:0 0 "file"',
    't/hard file 644 9:9 1000000005 "hello"',
  ]);
  await write(FIRST);
  await write(FIRST);
  await write([{ path: 't/a', content: 'other!', mode: 0o640, owner: [1, 2], modified: 5 }]);
  await write([{ path: 't/dir', kind: 'directory', mode: 0o711, owner: [70, 80], modified: 1e9 + 9 }], '/', true);
  await write([{ path: 't/lnkdir/d', content: 'd' }]);
  await write([{ path: '../../evil', content: 'd' }]);
  await write([{ path: 't/uplink', kind: 'symlink', target: '../../../..' }, { path: 't/uplink/x', content: 'x' }]);
  await write([{ path: 't/hardup', kind: 'link', target: '../etc/name' }]);
  await write([{ path: 't/hardabs', kind: 'link', target: '/etc/name' }]);
  await write([{ path: '/t/abs', content: 'abs' }]);
  await write([{ path: 'x', content: 'x' }], '/t/lnkdir/.');
  await write([]);
  assert.deepEqual(await list('/t', 't'), [
    't directory 1755 3:4 now',
    't/.wh.zzz file 644 0:0 1000000008 ""',
    't/a file 640 1:2 5 "other!"',
    't/abs file 644 0:0 0 "abs"',
    't/dir directory 711 70:80 now',
    't/dir/c file 644 0:0 1000000004 "c"',
    't/dir/d file 644 0:0 0 "d"',
    't/dir/x file 644 0:0 0 "x"',
    't/hard file 644 9:9 1000000005 "hello"',
    't/hardabs file 644 0:0 0 "above"',
    't/hardup link 644 0:0 0 -> t/hardabs',
    't/lnk symlink 777 11:12 1000000006 -> /nowhere',
    't/lnkdir symlink 777 0:0 1000000006 -> dir',
    't/missing directory 755 0:0 now',
    't/missing/parent directory 755 0:0 now',
    't/missing/parent/b file 600 0:0 1000000002 "b"',
    't/pipe pipe 622 0:0 1000000007',
    't/uplink symlink 777 0:0 0 -> ../../../..',
  ]);
  assert.deepEqual(await list('/evil', 'evil'), ['evil file 644 0:0 0 "d"']);
  assert.deepEqual(await list('/x', 'x'), ['x file 644 0:0 0 "x"']);
  assert.deepEqual(await list('/t/lnkdir', 'lnkdir'), ['lnkdir symlink 777 0:0 1000000006 -> dir']);
  const below = ['directory 711 70:80 now', 'c file 644 0:0 1000000004 "c"', 'd file 644 0:0 0 "d"', 'x file 644 0:0 0 "x"'];
  for (const path of ['/t/lnkdir/', '/t/lnkdir/.']) {
    assert.deepEqual(await list(path, 'lnkdir'), below.map((line, i) => (i ? 'lnkdir/' : 'lnkdir ') + line));
  }
  await assert.rejects(write([{ path: 't/none', kind: 'link', target: 't/nothing' }]), { kind: 'failed' });
  await assert.rejects(write([], '/nothing'), { kind: 'notFound' });
  await assert.rejects(write([], '/etc/name'), { kind: 'notDirectory' });
  await assert.rejects(machine.writeFiles(container, '/', streamOf(noise(1024)), { keepKind: false }), /archive/i);
  await assert.rejects(machine.writeFiles(container, '/', streamOf(pack(FIRST).subarray(0, 700)), { keepKind: false }), /archive/i);
});

test('describes files', async (t) => {
  const { write, machine, container } = await prepare(t);
  await write(FIRST);
  const stat = (path: string): Promise<FileInfo | null> => machine.stat(container, path);
  const a = await stat('/t/a');
  assert.ok(typeof a?.ino === 'number' && a.ino > 0);
  assert.deepEqual(a, { mode: 0o100644, uid: 9, gid: 9, size: 5, modified: (1e9 + 5) * 1000, ino: a.ino, target: null });
  const lnk = await stat('/t/lnk');
  assert.ok(typeof lnk?.ino === 'number' && lnk.ino > 0 && lnk.ino !== a.ino);
  assert.deepEqual(lnk, { mode: 0o120777, uid: 11, gid: 12, size: 8, modified: (1e9 + 6) * 1000, ino: lnk.ino, target: '/nowhere' });
  assert.equal((await stat('/t/lnkdir/'))?.mode, 0o040700);
  assert.equal((await stat('/t/lnkdir/.'))?.mode, 0o040700);
  assert.equal((await stat('/'))?.mode, 0o040755);
  assert.equal((await stat('/lib/large'))?.size, LIBRARY.length);
  assert.equal(await stat('/nothing/at/all'), null);
  await assert.rejects(stat('/t/a/x'), { kind: 'notDirectory' });
  await assert.rejects(machine.stat(MISSING, '/'), { kind: 'failed', message: `There is no container ${MISSING.container}` });

  const files = await machine.listFiles(container, '/t');
  assert.deepEqual(files.map(({ name, mode, targetMode }) => `${name} ${mode.toString(8)} ${targetMode?.toString(8)}`).sort(), [
    '.wh.zzz 100644 undefined', 'a 100644 undefined', 'dir 40700 undefined', 'hard 100644 undefined',
    'lnk 120777 undefined', 'lnkdir 120777 40700', 'missing 40755 undefined', 'pipe 10622 undefined',
  ]);
  await assert.rejects(machine.listFiles(container, '/nothing'), { kind: 'notFound' });
  await assert.rejects(machine.listFiles(container, '/t/a'), { kind: 'notDirectory' });
});

test('says what a container has changed', async (t) => {
  const { write, changes, machine, container, image } = await prepare(t, [volume('data', '/vol')]);
  assert.deepEqual(await changes(), []);
  assert.equal(await machine.size(A), 0);
  await write([
    { path: 'etc/name', content: 'changed' },
    { path: 'new/deep/file', content: 'new' },
    { path: 'data/deep', content: 'a file now' },
    { path: 'vol/file', content: 'in the volume' },
  ]);
  await machine.removeFiles(container, '/lib');
  assert.deepEqual(await changes(), [
    'changed /data', 'changed /data/deep',
    'changed /etc', 'changed /etc/name',
    'deleted /lib',
    'added /new', 'added /new/deep', 'added /new/deep/file',
    // The place for the volume. In Docker it also exists since the first copy, or the first start.
    'added /vol',
  ]);
  assert.equal(await machine.size(A), 'changed'.length + 'new'.length + 'a file now'.length);
  assert.equal(await machine.volumeSize('data'), 'in the volume'.length);
  assert.deepEqual(listOf(await bytes(await machine.readLayer(A))), [
    'data directory 755 0:0 now',
    'data/deep file 644 0:0 0 "a file now"',
    'etc directory 755 0:0 now',
    'etc/name file 644 0:0 0 "changed"',
    '.wh.lib file 0 0:0 0 ""',
    'new directory 755 0:0 now',
    'new/deep directory 755 0:0 now',
    'new/deep/file file 644 0:0 0 "new"',
    'vol directory 755 0:0 now',
  ]);
  // Another container of the same image has none of this.
  await machine.create(spec(B, image));
  assert.deepEqual(await machine.changes(B), []);
});

/** Everything in a container, without what is only there while it runs. */
const everything = async (machine: Machine, container: string) => listOf(await bytes(await machine.readFiles({ container }, '/', '')));

test('a layer has everything that a container has changed', async (t) => {
  const { folder, digests, machine, write } = await prepare(t);
  // There, a file with such a name stands for one that is gone.
  await write(FIRST.filter(({ path }) => !path.includes('.wh.')));
  await write([
    { path: 'etc/other', kind: 'symlink', target: 'name', mode: 0o777 },
    { path: 'data', content: 'a file in place of a directory' },
    { path: 'dev/thing', kind: 'character', device: [1, 300], mode: 0o666 },
    { path: 'large', content: noise(100_000), owner: [70_000, 80_000] },
    { path: 'other-name', kind: 'link', target: 'etc/name', modified: 0o14500000000 },
  ].map((entry) => ({ modified: 1e9, ...entry }) as Entry));
  await machine.removeFiles({ container: A }, '/lib/large');

  const store = await openImageStore({ folder });
  const layer = await bytes(await machine.readLayer(A));
  // This file has not changed, but only names in the same layer can belong to the same file.
  assert.deepEqual(listOf(layer).filter((line) => /other-name|etc.name/.test(line)), [
    'etc/name file 644 0:0 1694498816 "above"', 'other-name link 644 0:0 1694498816 -> etc/name',
  ]);
  const { digest } = await store.addLayer(streamOf(layer));
  const { id } = await store.addImage(configOf([...digests, digest]));
  store.close();
  await machine.create(spec(B, id));
  const seconds = (lines: string[]) => lines.map((line) => line.replace(/^(\/ directory \S+ \S+) .*/, '$1'));
  assert.deepEqual(seconds(await everything(machine, B)), seconds(await everything(machine, A)));
});

test('an exported container leaves out what is in volumes, and a copy does not', async (t) => {
  const { list, write, machine } = await prepare(t, [volume('data', '/data'), volume('locked', '/locked', { readOnly: true })]);
  await write([{ path: 'data/new', content: 'new' }]);
  assert.deepEqual((await list('/', '')).filter((line) => line.startsWith('data')), [
    'data directory 755 0:0 0', 'data/deep directory 755 0:0 0', 'data/deep/two file 644 0:0 1694498816 "2"', 'data/one file 644 0:0 1694498816 "1"',
  ]);
  assert.deepEqual((await list('/data/new', 'x')), ['x file 644 0:0 0 "new"']);
  const volumePlace: Place = { volume: 'data' };
  assert.equal(await text(await machine.readFiles(volumePlace, '/new', 'new')).then((archive) => archive.includes('new')), true);
  assert.deepEqual((await machine.listFiles(volumePlace, '/')).map(({ name }) => name).sort(), ['deep', 'new', 'one']);
  await assert.rejects(write([{ path: 'x', content: 'x' }], '/locked'), { kind: 'readOnly', message: 'mounted volume is marked read-only' });
  await assert.rejects(write([{ path: 'locked/x', content: 'x' }]), { kind: 'failed', message: 'open /locked/x: read-only file system' });
  // The volume itself is not locked.
  await machine.writeFiles({ volume: 'locked' }, '/', streamOf(pack([{ path: 'x', content: 'x' }])), { keepKind: false });
  assert.deepEqual(await list('/locked/x', 'x'), ['x file 644 0:0 0 "x"']);
});

test('the editor compares files across mounts and swaps whole directories', async (t) => {
  const { container, image, machine, write, list } = await prepare(t, [volume('notes', '/data')]);
  const other = { container: B };
  const notes = { volume: 'notes' };
  await machine.create(spec(B, image, [volume('notes', '/work', { subpath: 'deep', copy: false, readOnly: true })]));
  await write([
    { path: 'data/link', kind: 'symlink', target: 'deep' },
    { path: 'data/second', kind: 'symlink', target: './deep' },
    { path: 'data/broken', kind: 'symlink', target: 'absent' },
    { path: 'data/again', kind: 'link', target: 'data/one' },
    { path: 'data/old/saved', content: 'old' },
  ]);
  assert.equal(await machine.compareFiles(notes, '/one', container, '/data/one'), 'same');
  assert.equal(await machine.compareFiles(container, '/data/deep/two', other, '/work/two'), 'same');
  assert.equal(await machine.compareFiles(notes, '/again', container, '/data/one'), 'same');
  assert.equal(await machine.compareFiles(notes, '/deep', container, '/data/link'), 'same');
  assert.equal(await machine.compareFiles(notes, '/second', container, '/data/link', true), 'same');
  assert.equal(await machine.compareFiles(notes, '/broken', notes, '/other'), 'rename');
  assert.equal(await machine.compareFiles(notes, '/deep', container, '/data/link/child'), 'overlap');
  assert.equal(await machine.compareFiles(notes, '/deep', other, '/work/child'), 'overlap');
  assert.equal(await machine.compareFiles(other, '/work/two', notes, '/deep'), 'overlap');
  await assert.rejects(machine.compareFiles(other, '/work/two', notes, '/one', true), { kind: 'readOnly' });
  assert.equal(await machine.compareFiles(other, '/work/two', notes, '/one'), 'copy');
  await assert.rejects(machine.moveFile(notes, '/one', '/again', 'exchange'));
  assert.equal(await machine.compareFiles(container, '/etc/name', container, '/data/name'), 'copy');
  assert.equal(await machine.compareFiles(notes, '/deep', notes, '/old'), 'rename');
  await assert.rejects(machine.moveFile(notes, '/deep', '/old', 'refuse'), { kind: 'taken' });
  assert.equal((await list('/data/old/saved', 'x'))[0], 'x file 644 0:0 0 "old"');
  await machine.moveFile(notes, '/deep', '/old', 'exchange');
  assert.equal((await list('/data/deep/saved', 'x'))[0], 'x file 644 0:0 0 "old"');
  assert.equal((await list('/data/old/two', 'x'))[0], 'x file 644 0:0 1694498816 "2"');
});

test('changes single files, for the editor', async (t) => {
  const { machine, container, list, write } = await prepare(t);
  const owner = { uid: 5, gid: 6 };
  await write([{ path: 'etc/program', content: 'long before', mode: 0o4755, owner: [1, 2] }, { path: 'etc/link', kind: 'symlink', target: 'program' }]);
  await machine.writeFile(container, '/etc/program', streamOf('short'), owner);
  await machine.writeFile(container, '/etc/link', streamOf('through'), owner);
  await machine.writeFile(container, '/etc/fresh', streamOf(''), owner);
  await machine.writeFile(container, '/etc/large', streamOf(LIBRARY, 70_000), owner);
  assert.deepEqual((await list('/etc', 'etc')).filter((line) => /^etc.(program|link|fresh)/.test(line)), [
    'etc/fresh file 644 5:6 now ""',
    'etc/link symlink 777 0:0 0 -> program',
    'etc/program file 4755 1:2 now "through"',
  ]);
  assert.deepEqual(await list('/etc/large', 'large'), [`large file 644 5:6 now ${LIBRARY.length} ${sha256(LIBRARY).slice(7, 15)}`]);
  await assert.rejects(machine.writeFile(container, '/nothing/file', streamOf('x'), owner), { kind: 'notFound' });
  await assert.rejects(machine.writeFile(container, '/etc', streamOf('x'), owner), /directory/i);

  await machine.moveFile(container, '/etc/fresh', '/data/one');
  assert.equal((await machine.stat(container, '/data/one'))?.uid, 5);
  assert.equal(await machine.stat(container, '/etc/fresh'), null);
  await machine.moveFile(container, '/data', '/etc/data');
  assert.equal((await machine.stat(container, '/etc/data/deep/two'))?.size, 1);
  await assert.rejects(machine.moveFile(container, '/nothing', '/x'), { kind: 'notFound' });

  await machine.removeFiles(container, '/etc/data');
  assert.equal(await machine.stat(container, '/etc/data'), null);
  // The link goes, and what it leads to stays.
  await machine.removeFiles(container, '/etc/link');
  assert.equal((await machine.stat(container, '/etc/program'))?.size, 'through'.length);
  await assert.rejects(machine.removeFiles(container, '/etc/link'), { kind: 'notFound' });
  await assert.rejects(machine.removeFiles(container, '/'));
});

const MiB = 1 << 20;
const writer = { uid: 5, gid: 6 };

async function digest(machine: Machine, place: Place, path: string): Promise<string> {
  const [file] = readTar(await bytes(await machine.readFiles(place, path, 'file')));
  return sha256(file.content);
}

test('a broken large save leaves the previous file on disk', async (t) => {
  const { folder, machine, container } = await prepare(t, [volume('notes', '/work')]);
  const notes = { volume: 'notes' };
  const original = new Uint8Array(12 * MiB).fill(1);
  await machine.writeFile(notes, '/draft', streamOf(original, MiB), writer);
  const before = await machine.stat(notes, '/draft');
  const interrupted = (): Bytes => new ReadableStream({
    start(stream) { stream.enqueue(new Uint8Array(9 * MiB).fill(2)); },
    async pull(stream) {
      await machine.sync();
      stream.error(new Error('broken source'));
    },
  }, { highWaterMark: 0 });
  await assert.rejects(machine.writeFile(container, '/work/draft', interrupted(), writer), /broken source/);
  await assert.rejects(machine.writeFile(notes, '/new', interrupted(), writer), /broken source/);
  await machine.sync();
  await machine.stop();
  const next = await startMachine(t, folder);
  assert.equal(await digest(next, notes, '/draft'), sha256(original));
  assert.deepEqual(await next.stat(notes, '/draft'), before);
  assert.equal(await next.stat(notes, '/new'), null);
});

test('closing a container view aborts a large save to its volume', async (t) => {
  const { folder, machine, container } = await prepare(t, [volume('notes', '/work')]);
  const notes = { volume: 'notes' };
  await machine.writeFile(notes, '/draft', streamOf('previous'), writer);
  const waiting = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const data: Bytes = new ReadableStream({
    start(stream) { stream.enqueue(new Uint8Array(9 * MiB)); },
    pull() { waiting.resolve(); },
    cancel() { cancelled.resolve(); },
  }, { highWaterMark: 0 });
  const failed = assert.rejects(machine.writeFile(container, '/work/draft', data, writer), /gone/);
  await waiting.promise;
  await machine.remove(A);
  await Promise.all([failed, cancelled.promise]);
  await machine.sync();
  await machine.stop();
  const next = await startMachine(t, folder);
  assert.equal(await digest(next, notes, '/draft'), sha256('previous'));
});

function delayed(data: Uint8Array, beforeEnd: () => Promise<void>): Bytes {
  return new ReadableStream({
    start(stream) { stream.enqueue(data); },
    async pull(stream) {
      await beforeEnd();
      stream.close();
    },
  }, { highWaterMark: 0 });
}

test('a save rejects a replaced name behind a mounted alias and preserves the old hard link', async (t) => {
  const { machine, image, write } = await prepare(t, [volume('notes', '/work')]);
  const notes = { volume: 'notes' };
  await write([
    { path: 'work/draft', content: 'previous' },
    { path: 'work/alias', kind: 'link', target: 'work/draft' },
    { path: 'work/other', content: 'other' },
  ]);
  await machine.create(spec(B, image, [volume('notes', '/mounted', { subpath: 'draft', file: true, copy: false })]));
  const data = delayed(new Uint8Array(9 * MiB), () => machine.moveFile(notes, '/other', '/draft'));
  await assert.rejects(machine.writeFile({ container: B }, '/mounted', data, writer), /stale file handle/);
  assert.equal(await digest(machine, notes, '/draft'), sha256('other'));
  assert.equal(await digest(machine, notes, '/alias'), sha256('previous'));
  await machine.writeFile({ container: B }, '/mounted', streamOf('saved'), writer);
  assert.equal(await digest(machine, notes, '/draft'), sha256('saved'));
});

test('a save rejects a moved parent before publishing a new file', async (t) => {
  const { machine, container, write } = await prepare(t);
  await write([{ path: 'folder', kind: 'directory' }, { path: 'other', kind: 'directory' }]);
  const data = delayed(new Uint8Array(9 * MiB), () => machine.moveFile(container, '/folder', '/other', 'exchange'));
  await assert.rejects(machine.writeFile(container, '/folder/new', data, writer), /stale file handle/);
  assert.equal(await machine.stat(container, '/other/new'), null);
  assert.equal(await machine.stat(container, '/folder/new'), null);
});

test('a small save rejects a replaced destination', async (t) => {
  const { machine, container, write } = await prepare(t);
  await write([{ path: 'draft', content: 'previous' }, { path: 'other', content: 'other' }]);
  const data = delayed(new Uint8Array(8), () => machine.moveFile(container, '/other', '/draft'));
  await assert.rejects(machine.writeFile(container, '/draft', data, writer), /stale file handle/);
  assert.equal(await digest(machine, container, '/draft'), sha256('other'));
});

test('a large save keeps hard links and publishes only complete data', async (t) => {
  const { folder, machine, container, write } = await prepare(t);
  await write([
    { path: 'draft', content: 'original' },
    { path: 'alias', kind: 'link', target: 'draft', mode: 0o4755, owner: [1, 2] },
  ]);
  const before = await machine.stat(container, '/draft');
  const first = new Uint8Array(9 * MiB).fill(3);
  const last = new Uint8Array(123).fill(4);
  const data: Bytes = new ReadableStream({
    start(stream) { stream.enqueue(first); },
    async pull(stream) {
      await machine.sync();
      assert.equal(await digest(machine, container, '/alias'), sha256('original'));
      stream.enqueue(last);
      stream.close();
    },
  }, { highWaterMark: 0 });
  await machine.writeFile(container, '/draft', data, writer);
  await machine.stop();
  const next = await startMachine(t, folder);
  const after = await next.stat(container, '/alias');
  assert.deepEqual(after, { ...before, size: first.length + last.length, modified: after?.modified });
  assert.deepEqual(await next.stat(container, '/draft'), after);
  assert.equal(await digest(next, container, '/alias'), sha256(Buffer.concat([first, last])));
});

test('a full disk during a large save leaves the original and returns the space', async (t) => {
  const { machine } = await prepare(t);
  const notes = { volume: 'notes' };
  const original = new Uint8Array(12 * MiB).fill(1);
  await machine.writeFile(notes, '/draft', streamOf(original, MiB), writer);
  const before = await machine.setDiskSize(1);
  assert.equal((await machine.setDiskSize(before.used + 11 * MiB)).size, before.used + 11 * MiB);
  await assert.rejects(machine.writeFile(notes, '/draft', streamOf(new Uint8Array(26 * MiB), MiB), writer), /[Nn]o space left/);
  assert.equal(await digest(machine, notes, '/draft'), sha256(original));
  const shorter = new Uint8Array(9 * MiB + 77).fill(8);
  await machine.writeFile(notes, '/draft', streamOf(shorter, 70001), writer);
  assert.equal(await digest(machine, notes, '/draft'), sha256(shorter));
});

test('finds files of containers that ran before a restart', async (t) => {
  const { folder, machine, write } = await prepare(t, [volume('data', '/data')]);
  await write([{ path: 'etc/name', content: 'changed' }, { path: 'data/one', content: 'in the volume' }]);
  const before = await everything(machine, A);
  await machine.stop();
  const next = await startMachine(t, folder);
  assert.deepEqual(await everything(next, A), before);
  assert.equal((await next.stat({ container: A }, '/data/one'))?.size, 'in the volume'.length);
  await next.remove(A);
  await assert.rejects(next.stat({ container: A }, '/'), /There is no container/);
  await next.removeVolume('data');
});

test('many who ask at once get their own answers', async (t) => {
  const { machine, container, write } = await prepare(t, [volume('data', '/data')]);
  const names = Array.from({ length: 100 }, (_, index) => `file-${index}`);
  await write([{ path: 'both', content: 'x' }, ...names.map((name, index) => ({ path: `data/${name}`, content: 'x'.repeat(index) }))]);
  const inVolume: Place = { volume: 'data' };
  const sizes = names.map((_, index) => index);

  const read = async (name: string) => listOf(await bytes(await machine.readFiles(container, `/data/${name}`, name)));
  const [stats, others, missing, contents, exported, unknown] = await Promise.all([
    Promise.all(names.map((name) => machine.stat(container, `/data/${name}`))),
    Promise.all(names.map((name) => machine.stat(inVolume, `/${name}`))),
    Promise.all(names.map((name) => machine.stat(container, `/lib/${name}`))),
    Promise.all(names.map(read)),
    machine.readFiles(container, '/', '').then(bytes).then(listOf),
    Promise.allSettled(names.map((name) => machine.stat(MISSING, `/${name}`))),
  ]);
  assert.deepEqual(stats.map((info) => info?.size), sizes);
  assert.deepEqual(others.map((info) => info?.size), sizes);
  assert.ok(missing.every((info) => info === null));
  assert.deepEqual(contents.map((list) => list.length), names.map(() => 1));
  assert.ok(!JSON.stringify(exported).includes('file-1'), 'an export has nothing from volumes');
  assert.ok(unknown.every(({ status }) => status === 'rejected'));

  // Whoever asks after an answer sees what has changed since.
  const early = names.map((name) => machine.stat(container, `/data/${name}`));
  await machine.removeFiles(container, '/data/file-7');
  assert.equal(await machine.stat(container, '/data/file-7'), null);
  await Promise.all(early);
  // Those who ask while the container goes get an answer or an error, and none waits for ever.
  const late = [...names.map((name) => machine.stat(container, `/data/${name}`)), machine.remove(A), ...names.map((name) => machine.stat(container, `/data/${name}`))];
  const ends = await Promise.allSettled(late);
  assert.equal(ends[names.length]!.status, 'fulfilled');
  assert.equal(ends.at(-1)!.status, 'rejected');
  await machine.removeVolume('data');
});

test('a container that is removed ends whoever reads its files', async (t) => {
  const { machine, container, image } = await prepare(t);
  const reader = (await machine.readFiles(container, '/', '')).getReader();
  assert.ok((await reader.read()).value!.length > 0);
  const { promise, resolve } = Promise.withResolvers<void>();
  const endless: Bytes = new ReadableStream({
    start: (stream) => stream.enqueue(pack([{ path: 'first' }]).subarray(0, 512)),
    cancel: () => resolve(),
  });
  const failed = assert.rejects(machine.writeFiles(container, '/', endless, { keepKind: false }), /gone/);
  while (!(await machine.stat(container, '/first')));
  // The container is open twice, and both have to end before its files can be deleted.
  await machine.remove(A);
  await assert.rejects((async () => { while (!(await reader.read()).done); })(), /gone/);
  await failed;
  await promise;
  await machine.create(spec(A, image));
  assert.deepEqual(await machine.changes(A), []);
  // Whoever has read enough can stop, and the container can go after that.
  await (await machine.readFiles(container, '/', '')).cancel();
  await machine.remove(A);
});

test('an image without layers is an empty container', async (t) => {
  const { folder } = await setUp(t);
  const store = await openImageStore({ folder });
  const { id } = await store.addImage(configOf([]));
  store.close();
  const machine = await startMachine(t, folder);
  await machine.create(spec(A, id));
  assert.deepEqual(await machine.changes(A), []);
  await machine.writeFiles({ container: A }, '/', streamOf(pack([{ path: 'hello', content: 'hello', mode: 0o755 }])), { keepKind: false });
  assert.deepEqual(listOf(await bytes(await machine.readLayer(A))), ['hello file 755 0:0 0 "hello"']);
});

test('large archives do not fill the memory', { timeout: 120_000 }, async (t) => {
  const { machine, container } = await prepare(t);
  const [piece, count] = [noise(1 << 20), 100];
  const [{ buffer }] = [pack([{ path: 'large', content: new Uint8Array(0) }])];
  const header = Buffer.from(buffer).subarray(0, 512);
  header.write(`${(piece.length * count).toString(8).padStart(11, '0')}\0`, 124);
  header.write('        ', 148);
  header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148);
  let at = -1;
  const archive: Bytes = new ReadableStream({
    pull(stream) {
      if (at === count) return stream.close();
      stream.enqueue(at++ < 0 ? new Uint8Array(header) : new Uint8Array(piece));
    },
  });
  await machine.writeFiles(container, '/', archive, { keepKind: false });
  assert.equal((await machine.stat(container, '/large'))?.size, piece.length * count);
  let size = 0;
  for await (const part of (await machine.readFiles(container, '/large', 'large')) as unknown as AsyncIterable<Uint8Array>) size += part.length;
  assert.equal(size, 512 + piece.length * count + 1024);
});

test('a mount under a folder counts even through another name of the same volume', async (t) => {
  const { container, image, machine, write } = await prepare(t, [volume('notes', '/srv/notes')]);
  const notes = { volume: 'notes' };
  const other = { container: B };
  await write([
    { path: 'srv/plain', content: 'outside' },
    { path: 'srv/notes/today', content: 'inside' },
    { path: 'srv/notes/book/part/chapter/page', content: 'deep' },
  ]);
  await machine.create(spec(B, image, [volume('notes', '/shelf/open', { subpath: 'book/part/chapter', copy: false })]));
  const compare = machine.compareFiles.bind(machine);
  assert.equal(await compare(container, '/srv', container, '/srv/notes/copy'), 'overlap');
  assert.equal(await compare(notes, '/book', other, '/shelf/open/copy'), 'overlap');
  assert.equal(await compare(other, '/shelf/open/page', notes, '/book'), 'overlap');
  // Outside the mount, or in a sibling of the part it shows.
  assert.equal(await compare(container, '/etc', notes, '/copy'), 'copy');
  assert.equal(await compare(other, '/shelf', notes, '/outside'), 'copy');
  assert.equal(await compare(notes, '/today', other, '/shelf'), 'copy');
  assert.deepEqual([
    await compare(container, '/srv', notes, '/copy'),
    await compare(container, '/srv', notes, '/copy', true),
    await compare(notes, '/today', container, '/srv'),
    await compare(other, '/shelf', notes, '/book/part/chapter/copy'),
    await compare(notes, '/book/part/chapter/page', other, '/shelf'),
  ], Array(5).fill('overlap'));
});

test('a folder includes mounts in its view, but a link to it does not', async (t) => {
  const { container, image, machine, write } = await prepare(t, [volume('desk', '/work')]);
  await write([
    { path: 'work/srv/aaa', content: 'before' },
    { path: 'work/srv/notes', kind: 'directory' },
    { path: 'work/srv/zzz', content: 'after' },
    { path: 'work/plain/item', content: 'elsewhere' },
    { path: 'work/reports/notes', kind: 'directory' },
    { path: 'work/redirect', kind: 'symlink', target: 'reports/notes' },
    { path: 'work/alias', kind: 'symlink', target: 'srv' },
  ]);
  const other = { container: B };
  await machine.create(spec(B, image, [volume('desk', '/work'), volume('notes', '/work/srv/notes'), volume('extra', '/work/redirect')]));
  await machine.writeFiles(other, '/', streamOf(pack([{ path: 'through', kind: 'symlink', target: 'work' }])), { keepKind: false });
  const includesMount = async (place: Place, path: string) => await machine.editFiles(place, path, 'check') === path;
  assert.equal(await includesMount(other, '/work/srv'), true);
  assert.equal(await includesMount(other, '/through/srv'), true);
  assert.equal(await includesMount(other, '/work/srv/notes'), true);
  assert.equal(await includesMount(other, '/work/alias'), false);
  assert.equal(await includesMount(other, '/work/plain'), false);
  assert.equal(await includesMount(other, '/work/srv/aaa'), false);
  assert.equal(await includesMount(container, '/work/srv'), false);
  // Only the resolved mount target is inside reports. The final link can still be unlinked.
  assert.equal(await includesMount(other, '/work/reports'), true);
  assert.equal(await includesMount(other, '/work/redirect'), false);
  assert.equal(await includesMount(container, '/work/reports'), false);
  assert.equal(await machine.editFiles(other, '/work/alias', 'remove'), null);
  assert.equal(await machine.stat(other, '/work/alias'), null);
  assert.equal((await machine.stat(other, '/work/srv/aaa'))?.size, 6);
});

test('a follower opened before a mount change cannot start on the old view', async (t) => {
  const { machine, container } = await prepare(t);
  const reader = await machine.readFiles(container, '/lib/large', 'large');
  const active = (await machine.followFiles(container, { files: true })).getReader();
  assert.equal((await active.read()).done, false);
  // Hold the call between opening its view and starting to follow it on the other worker.
  const opened = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const { callAndGive } = Caller.prototype;
  t.mock.method(Caller.prototype, 'callAndGive', async function (this: Caller, ...args: Parameters<Caller['callAndGive']>) {
    if (args[1] === 'followFiles') {
      opened.resolve();
      await resume.promise;
    }
    return callAndGive.apply(this, args);
  });
  const pending = machine.followFiles(container);
  await Promise.race([opened.promise, pending]);
  try {
    await machine.mount(A, volume('notes', '/work'));
  } finally {
    resume.resolve();
  }
  await assert.rejects(pending.then((stream) => stream.cancel()), /Something else is mounted now/);
  await assert.rejects(active.read(), /Something else is mounted now/);
  const archive = await bytes(reader);
  assert.equal(sha256(archive.slice(512, 512 + LIBRARY.length)), sha256(LIBRARY));
  await (await machine.followFiles(container)).cancel();
});

test('a mount added after the first check cannot erase earlier siblings', async (t) => {
  const { container, machine, write } = await prepare(t, [volume('desk', '/work')]);
  await write([
    { path: 'work/draft/item', content: 'new' },
    { path: 'work/srv/aaa', content: 'before' },
    { path: 'work/srv/notes', kind: 'directory' },
    { path: 'work/srv/zzz', content: 'after' },
  ]);
  const path = '/work/srv';
  assert.equal(await machine.editFiles(container, path, 'check'), null);
  await machine.mount(A, volume('notes', '/work/srv/notes'));
  assert.equal(await machine.editFiles(container, path, 'remove'), path);
  assert.equal(await machine.editFiles(container, path, { moveTo: '/work/moved' }), path);
  assert.equal(await machine.editFiles(container, '/work/draft', { exchangeWith: path }), path);
  assert.equal((await machine.stat(container, path + '/aaa'))?.size, 6);
  assert.equal((await machine.stat(container, path + '/zzz'))?.size, 5);
  assert.equal((await machine.stat(container, '/work/draft/item'))?.size, 3);
  assert.equal(await machine.stat(container, '/work/moved'), null);
  await machine.unmount(A, '/work/srv/notes');
  assert.equal(await machine.editFiles(container, '/work/draft', { exchangeWith: path }), null);
  assert.equal((await machine.stat(container, path + '/item'))?.size, 3);
  assert.equal(await machine.editFiles(container, path, { moveTo: '/work/moved' }), null);
  assert.equal(await machine.editFiles(container, '/work/moved', 'remove'), null);
  assert.equal(await machine.stat(container, '/work/moved'), null);
});

test('staged unpack rolls back partial copies on disk full and broken reads while keeping another writer’s files', { timeout: 120_000 }, async (t) => {
  const { machine } = await prepare(t);
  const vol = { volume: 'staging' };
  const MB = 1e6;
  const encode = (value: string) => new TextEncoder().encode(value);
  await machine.writeFiles(vol, '/', streamOf(pack([{ path: 'keep', content: 'keep' }])), { keepKind: false });
  const before = await machine.setDiskSize(1);
  // Exceed Stored's 32 MB unused-tail threshold so rollback also shrinks the backing store on disk.
  const limit = before.used + 45 * MB;
  await machine.setDiskSize(limit);

  // 1. Full disk mid-folder: partial files and staged folder are removed and space returns.
  const fullArchive = pack([
    { path: '.stage-full', kind: 'directory' },
    { path: '.stage-full/first', content: new Uint8Array(20 * MB).fill(1) },
    { path: '.stage-full/second', content: new Uint8Array(30 * MB).fill(2) },
  ]);
  await assert.rejects(
    machine.writeFiles(vol, '/', streamOf(fullArchive, 256 * 1024), { keepKind: true, rollback: true }),
    /[Nn]o space left/,
  );
  assert.equal(await machine.stat(vol, '/.stage-full'), null);
  assert.deepEqual((await machine.listFiles(vol, '/')).map((entry) => entry.name), ['keep']);
  // Each volume keeps up to an 8 MB journal; the 40 MB of rolled-back data must be gone. If a small file is behind that
  // data, one sync moves it down and the next one shortens the store. They are 5 s apart, so 10 s can be too short.
  await until(async () => (await machine.setDiskSize(1)).used - before.used < 12 * MB, 'no space back after disk-full rollback', 30);

  // 2. Broken read mid-folder: partial files and staged folder are removed and space returns.
  const partArchive = pack([
    { path: '.stage-broken', kind: 'directory' },
    { path: '.stage-broken/first', content: new Uint8Array(20 * MB).fill(3) },
    { path: '.stage-broken/second', content: new Uint8Array(20 * MB).fill(4) },
  ]);
  const cut = 36 * MB;
  let offset = 0;
  let sawFirstMidStream = false;
  const broken: Bytes = new ReadableStream({
    async pull(controller) {
      if (offset < cut) {
        const next = Math.min(offset + 256 * 1024, cut);
        controller.enqueue(new Uint8Array(partArchive.subarray(offset, next)));
        offset = next;
        return;
      }
      sawFirstMidStream = (await machine.stat(vol, '/.stage-broken/first'))?.size === 20 * MB;
      controller.error(new Error('stream broke mid-folder'));
    },
  });
  await assert.rejects(
    machine.writeFiles(vol, '/', broken, { keepKind: true, rollback: true }),
    /stream broke mid-folder/,
  );
  assert.equal(sawFirstMidStream, true, 'expected first file to be unpacked before the read broke off');
  assert.equal(await machine.stat(vol, '/.stage-broken'), null);
  assert.deepEqual((await machine.listFiles(vol, '/')).map((entry) => entry.name), ['keep']);
  await until(async () => (await machine.setDiskSize(1)).used - before.used < 12 * MB, 'no space back after broken-read rollback', 30);
  // The reclaimed space is usable immediately under the same disk limit.
  await machine.writeFiles(vol, '/', streamOf(pack([{ path: 'fits', content: new Uint8Array(25 * MB).fill(9) }]), 256 * 1024), { keepKind: true });
  await machine.removeFiles(vol, '/fits');

  // 3. Second writer adds a file AND modifies a file before the read breaks off: both survive, unmodified files go.
  const raceArchive = pack([
    { path: '.stage-race', kind: 'directory' },
    { path: '.stage-race/mine', content: 'mine' },
    { path: '.stage-race/edited', content: 'original' },
    { path: '.stage-race/big', content: new Uint8Array(2 * MB).fill(5) },
  ]);
  let step = 0;
  const raced: Bytes = new ReadableStream({
    async pull(controller) {
      if (step === 0) {
        step = 1;
        controller.enqueue(raceArchive.subarray(0, 4096));
        return;
      }
      // The first part is only read by now. Nothing says when its files are there.
      await until(async () => (await machine.stat(vol, '/.stage-race/edited'))?.size === 'original'.length, 'the first files are not unpacked');
      await machine.writeFile(vol, '/.stage-race/extra', streamOf(encode('guest-only')), { uid: 0, gid: 0 });
      await machine.writeFile(vol, '/.stage-race/edited', streamOf(encode('guest-edit')), { uid: 0, gid: 0 });
      controller.error(new Error('interrupted after guest write'));
    },
  });
  await assert.rejects(
    machine.writeFiles(vol, '/', raced, { keepKind: true, rollback: true }),
    /interrupted after guest write/,
  );
  const remaining = (await machine.listFiles(vol, '/.stage-race')).map((entry) => entry.name).sort();
  assert.deepEqual(remaining, ['edited', 'extra']);

  // 4. Pre-existing entry at staged path: refused with EEXIST, pre-existing entry untouched.
  await machine.writeFile(vol, '/.stage-taken', streamOf(encode('already-here')), { uid: 0, gid: 0 });
  await assert.rejects(
    machine.writeFiles(vol, '/', streamOf(pack([{ path: '.stage-taken', content: 'new' }])), { keepKind: true, rollback: true }),
    { kind: 'taken', message: /exists/i },
  );
  assert.equal((await machine.stat(vol, '/.stage-taken'))?.size, 12);
});
