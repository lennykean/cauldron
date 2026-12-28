// Containers from images, and volumes: node --test test/storage.test.ts
// This tests the kernel with a disk, but without programs. See storage/rig.ts.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Disk } from '../src/disk.ts';
import type { Kernel } from '../src/kernel.ts';
import type { Platform } from '../src/platform.ts';
import { noise, sha256 } from './images/registry.ts';
import { LIBRARY, setUp, startRig } from './storage/image.ts';
import { volume } from './storage/rig.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

/** The stores that are not from the image store. */
const ownStores = (folder: string) => readdirSync(folder).filter((name) => /^(container|volume)-/.test(name)).sort();

test('a container sees its image, and only changes its own layer', async (t) => {
  const { folder, image } = await setUp(t);
  const before = new Map(readdirSync(folder).map((name) => [name, sha256(readFileSync(join(folder, name)))]));
  const rig = await startRig(t, { folder });
  const [a, b] = [await rig.create(A, image), await rig.create(B, image)];
  assert.equal(a.read('/etc/name'), 'above');
  assert.equal(sha256(a.bytes('/lib/large')!), sha256(LIBRARY));
  a.write('/etc/name', 'changed');
  a.write('/new/file', 'new');
  assert.deepEqual([a.read('/etc/name'), b.read('/etc/name')], ['changed', 'above']);
  assert.deepEqual([a.read('/new/file'), b.read('/new/file')], ['new', null]);
  await rig.stop();
  for (const [name, digest] of before) assert.equal(sha256(readFileSync(join(folder, name))), digest, name);
});

test('files are still there after a restart', async (t) => {
  const { folder, image } = await setUp(t);
  const content = noise(300_000, 7);
  const first = await startRig(t, { folder });
  const container = await first.create(A, image, [volume('data', '/data')]);
  await container.start();
  container.write('/etc/name', 'changed');
  container.write('/data/large', content);
  await first.stop();

  const second = await startRig(t, { folder });
  const again = await second.open(A, image, [volume('data', '/data')]);
  await again.start();
  assert.equal(again.read('/etc/name'), 'changed');
  assert.equal(again.read('/etc/other'), 'other');
  assert.equal(sha256(again.bytes('/data/large')!), sha256(content));
});

test('two containers share a volume, which starts with what the image has', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  const a = await rig.create(A, image, [volume('Data', '/data')]);
  await a.start();
  a.write('/data/deep/two', 'from a');
  // It is not empty any more, so nothing is copied.
  const b = await rig.create(B, image, [volume('Data', '/somewhere/else'), volume('empty', '/data', { copy: false })]);
  await b.start();
  assert.deepEqual([b.read('/somewhere/else/one'), b.read('/somewhere/else/deep/two')], ['1', 'from a']);
  assert.equal(b.read('/data/one'), null);
  b.write('/somewhere/else/one', 'from b');
  assert.equal(a.read('/data/one'), 'from b');
  // The layer of the container has nothing of this.
  assert.deepEqual(ownStores(folder), [
    ...[A, B].flatMap((id) => ['data', 'index', 'json'].map((what) => `container-${id}.${what}`)),
    // Not every disk distinguishes upper and lower case.
    'volume-+data.data', 'volume-+data.index', 'volume-empty.data', 'volume-empty.index',
  ]);
  await rig.remove(A);
  await assert.rejects(rig.files.removeVolume('Data'), /busy/);
  await rig.remove(B);
  await rig.files.removeVolume('Data');
  await rig.files.removeVolume('empty');
  await rig.files.removeVolume('never there');
  assert.deepEqual(ownStores(folder), []);
});

test('volumes inside of volumes, and parts of them', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  // The order in the list does not matter.
  const container = await rig.create(A, image, [volume('inner', '/data/deep'), volume('outer', '/data')]);
  await container.start();
  assert.equal(container.read('/data/deep/two'), '2');
  container.write('/data/deep/two', 'inner');
  container.write('/data/one', 'outer');

  const part = await rig.create(B, image, [
    volume('outer', '/all'),
    volume('outer', '/part', { subpath: 'deep' }),
    volume('outer', '/etc/name', { subpath: 'one' }),
    volume('outer', '/new/file', { subpath: './one' }),
  ]);
  await part.start();
  assert.deepEqual(['/all/deep/two', '/part/two', '/etc/name', '/new/file'].map((path) => part.read(path)), ['2', '2', 'outer', 'outer']);
  // What the image has is copied to the part, if that is empty.
  container.createDirectory('/data/empty');
  await rig.remove(B);
  const filled = await rig.create(B, image, [volume('outer', '/etc', { subpath: 'empty' })]);
  await filled.start();
  assert.equal(filled.read('/etc/name'), 'above');
  assert.equal(container.read('/data/empty/other'), 'other');
});

test('a part of a volume cannot be anywhere else', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  const container = await rig.create(A, image, [volume('data', '/data')]);
  await container.start();
  container.link('/data/good', 'deep/../deep');
  container.link('/data/up', '../etc');
  container.link('/data/absolute', '/etc');
  const base = '/var/lib/docker/volumes/data/_data';
  for (const copy of [true, false]) {
    const start = async (subpath: string) => {
      const other = await rig.create(B, image, [volume('data', '/etc', { subpath, copy })]);
      await other.start();
      return other;
    };
    assert.equal((await start('good')).read('/etc/two'), '2');
    await rig.remove(B);
    for (const subpath of ['up', 'absolute', '..', 'deep/../../x']) {
      const message = `path concatenation escapes the base directory, base: ${base}, subpath: ${subpath}`;
      await assert.rejects(start(subpath), { message: copy ? `failed to populate volume: ${message}` : message });
      await rig.remove(B);
    }
    await assert.rejects(start('one'), /not a directory/);
    await rig.remove(B);
  }
  // Another container can still create it before this one starts.
  const other = await rig.create(B, image, [volume('data', '/etc', { subpath: 'later' })]);
  const message = `cannot access path ${base}/later: lstat ${base}/later: no such file or directory`;
  await assert.rejects(other.start(), { message });
  container.write('/data/later/file', 'here');
  await other.start();
  assert.equal(other.read('/etc/file'), 'here');
});

test('each start has new mounts', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  const tmpfs = { type: 'tmpfs', target: '/run', readOnly: false, size: null, mode: null, uid: null, gid: null } as const;
  const container = await rig.create(A, image, [volume('data', '/run/data'), tmpfs]);
  container.files.push({ path: '/etc/hosts', text: 'hosts 1' });
  await container.start();
  container.write('/run/file', 'in memory');
  container.write('/run/data/file', 'on the disk');
  container.write('/etc/hosts', 'changed');
  assert.equal(container.read('/etc/hosts'), 'changed');
  container.end();
  assert.deepEqual([container.read('/run/file'), container.read('/run/data/file')], [null, null]);
  // Docker puts these files into the container, and mounts others over them.
  assert.deepEqual([container.read('/etc/hosts'), container.read('/.dockerenv')], ['', '']);
  await container.start();
  assert.deepEqual([container.read('/run/file'), container.read('/run/data/file')], [null, 'on the disk']);
  assert.equal(container.read('/etc/hosts'), 'hosts 1');
});

test('what was read once does not come from the disk again', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  const readAll = async (id: string) => {
    const container = await rig.create(id, image);
    container.read('/etc/name');
    container.bytes('/lib/large');
    await rig.remove(id);
    await rig.disk.sync();
  };
  await readAll(A);
  const { reads } = rig.disk.counts();
  assert.ok(reads > 0);
  // Also for another container, and although nobody had the image open in between.
  await readAll(A);
  await readAll(B);
  assert.equal(rig.disk.counts().reads, reads);
  rig.disk.dropCleanPages();
  assert.equal(rig.disk.counts().inUse, 0);
  await readAll(A);
  assert.ok(rig.disk.counts().reads > reads);
});

test('a small cache is enough', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder, cacheSize: 256 * 1024, unwritten: 64 * 1024 });
  const container = await rig.create(A, image, [volume('data', '/data')]);
  await container.start();
  const contents = Array.from({ length: 20 }, (_, i) => noise(200_000 + i * 1000, i + 1));
  contents.forEach((content, i) => container.write(`/data/${i}`, content));
  contents.forEach((content, i) => assert.equal(sha256(container.bytes(`/data/${i}`)!), sha256(content), `file ${i}`));
  assert.equal(sha256(container.bytes('/lib/large')!), sha256(LIBRARY));
  assert.ok(rig.disk.counts().inUse <= 400 * 1024, `${rig.disk.counts().inUse} bytes in use`);
});

test('one large write does not need as much memory as it has data', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder, cacheSize: 1 << 20, unwritten: 256 << 10 });
  const container = await rig.create(A, image, [volume('data', '/data')]);
  await container.start();
  const content = noise(60 << 20, 5);
  // It takes more than it needs, an eighth of what it has. One time has to be enough.
  const growth = container.writeAtOnce('/data/large', content);
  assert.ok(growth <= 10 << 20, `The kernel's memory has grown by ${growth} bytes`);
  assert.equal(sha256(container.bytes('/data/large')!), sha256(content));
});

test('a container can keep its changes in memory', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder, containersInMemory: true });
  const container = await rig.create(A, image, [volume('data', '/data')]);
  const content = noise(500_000, 3);
  container.write('/etc/name', 'changed');
  container.write('/large', content);
  await rig.disk.sync();
  assert.equal(container.read('/etc/name'), 'changed');
  assert.equal(sha256(container.bytes('/large')!), sha256(content));
  assert.deepEqual(ownStores(folder), ['volume-data.data', 'volume-data.index']);
  const { inUse } = rig.disk.counts();
  await rig.remove(A);
  await rig.disk.sync();
  // The last part of the file is not in a page of its own.
  assert.ok(rig.disk.counts().inUse <= inUse - 499_000);
  assert.equal((await rig.create(A, image)).read('/etc/name'), 'above');
});

test('says what is wrong with a store', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  await assert.rejects(rig.create(A, `sha256:${'0'.repeat(64)}`), /image-0000.*no such file/);
  // Whatever was open before the error is closed, so the next attempt can work.
  const layer = readdirSync(folder).find((name) => name.startsWith('layer-') && name.endsWith('.tar'))!;
  renameSync(join(folder, layer), join(folder, 'copy'));
  await assert.rejects(rig.create(A, image), new RegExp(`${layer}.*no such file`));
  renameSync(join(folder, 'copy'), join(folder, layer));
  (await rig.create(A, image)).write('/etc/name', 'changed');
  rig.close(A);
  await rig.disk.sync();
  writeFileSync(join(folder, `container-${A}.index`), noise(20_000));
  await assert.rejects(rig.create(A, image), new RegExp(`The files of the container ${A} are damaged.*has no header`));
  // An empty index is a new container.
  truncateSync(join(folder, `container-${A}.index`), 0);
  assert.equal((await rig.create(A, image)).read('/etc/name'), 'above');
});

test('looks for a file in a container that has none yet', async (t) => {
  const { folder } = await setUp(t);
  const { kernel } = await startRig(t, { folder });
  const number = kernel.host.create_container();
  // Whoever asks still means the one that had this number before.
  assert.equal(kernel.withBytes('/etc/name', (address, length) => kernel.host.open_file(number, address, length)), -2);
  assert.equal(kernel.host.remove_container(number), 0);
});

test('a message is counted before the disk worker has it', () => {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const [messages, bell] = [16, 32];
  const prepareDisk = (_size: number, _unwritten: number, to: number) => {
    new Uint32Array(memory.buffer, to, 4).set([0, 0, messages, bell]);
    return 0;
  };
  const kernel = { memory, host: { prepare_disk: prepareDisk }, check: () => {}, with: (_size: number, act: (address: number) => unknown) => act(1024) };
  const counted: number[] = [];
  const worker = { post: () => void counted.push(new Int32Array(memory.buffer)[messages / 4]), listen() {}, onError() {}, terminate() {} };
  const disk = new Disk({ startWorker: () => worker } as unknown as Platform, kernel as unknown as Kernel, {
    base: '', module: new WebAssembly.Module(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)), started: 0, onPanic() {}, onLog() {},
  }, { folder: '' });
  for (let call = 0; call < 3; call++) void disk.sync();
  assert.deepEqual(counted, [0, 1, 2, 3]);
});
