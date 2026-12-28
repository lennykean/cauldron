// The size of Cauldron's disk: node --test test/disk-size.test.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FilesInUse, readSize } from '../src/disk-size.ts';
import { Machine } from '../src/machine.ts';
import { createRoom, isLeft, setLeft } from '../src/shared-room.ts';
import { archive, prepare } from './storage/containers.ts';

const MB = 1e6;

test('a disk follows the host unless a size was chosen', () => {
  assert.equal(readSize('{"size":60000000000,"raisedFrom":null}'), null);
  assert.equal(readSize('{"size":90000000000,"raisedFrom":60000000000}'), null);
  assert.equal(readSize('{"size":60000000000,"configured":true}'), 60e9);
  assert.equal(readSize('{"size":5}'), 5);
  for (const text of [null, '', '{', 'null', '{"size":0}', '7', '{"size":"12"}']) assert.equal(readSize(text), null);
});

test('a machine without a limit follows storage and remembers an explicit 60 GB across restarts', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-disk-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const start = () => Machine.start({ storage: { folder } });
  const path = join(folder, 'disk.json');
  const hostSize = async (machine: Machine) => {
    const space = await machine.setDiskSize(1);
    assert.equal(space.configured, false);
    assert.ok(space.free > 0);
    assert.equal(space.size, space.used + space.free);
    assert.equal(space.size, space.most);
    assert.equal(space.raisedFrom, null);
  };
  let machine = await start();
  try {
    await hostSize(machine);
    assert.equal((await machine.setDiskSize(60e9)).configured, true);
    await machine.stop();
    machine = await start();
    const before = await machine.setDiskSize(1);
    assert.equal(before.size, 60e9);
    assert.equal(before.configured, true);
    assert.equal((await machine.setDiskSize(null)).configured, false);
    assert.equal((await machine.live()).space?.configured, false);
    await machine.stop();
    machine = await start();
    await hostSize(machine);
    await machine.stop();
    writeFileSync(path, JSON.stringify({ size: 3e9, raisedFrom: null }));
    machine = await start();
    assert.equal((await machine.setDiskSize(1)).size, 3e9);
    assert.equal((await machine.setDiskSize(1)).configured, true);
  } finally {
    await machine.stop();
  }
});

test('clearing a full disk limit preserves the volume and permits writes again', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-reset-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const machine = await Machine.start({ storage: { folder } });
  t.after(() => machine.stop());
  const place = { volume: 'example' };
  const write = (path: string, content: Uint8Array) =>
    machine.writeFiles(place, '/', archive([{ path, content }]), { keepKind: false });
  await write('keep', new TextEncoder().encode('before reset'));
  const { used } = await machine.setDiskSize(1);
  await machine.setDiskSize(used + MB);
  const large = new Uint8Array(4 * MB).fill(10);
  await assert.rejects(write('large', large), /[Nn]o space left/);
  const after = await machine.setDiskSize(null);
  assert.equal(after.configured, false);
  assert.ok(after.free >= large.length);
  await write('large', large);
  const contents = await new Response(await machine.readFiles(place, '/keep', 'keep') as BodyInit).text();
  assert.ok(contents.includes('before reset'));
});

test('cold resume restores the host budget before guest workers can run', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-resume-disk-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const before = await Machine.start({ storage: { folder } });
  try {
    await before.setDiskSize(1e9);
    assert.ok(await before.saveCheckpoint({ freeze: true }));
  } finally {
    await before.stop();
  }

  const room = createRoom();
  const after = await Machine.start({ storage: { folder, room } });
  t.after(() => after.stop());
  const host = await after.setDiskSize(null);
  assert.ok(host.free > MB);
  // The shared count is republished by the disk worker once it updates the restored kernel.
  setLeft(room, 0);
  await after.restoreCheckpoint({ keepFrozen: true });
  assert.ok(isLeft(room, MB));
  await after.finishRestore();
  assert.equal((await after.setDiskSize(1)).configured, false);
});

test('it remembers what is in use in files that nobody has open', () => {
  const files = new FilesInUse(null);
  assert.equal(files.note('a', 100 * MB, 30 * MB), true);
  assert.equal(files.note('a', 100 * MB, 31 * MB), false);
  assert.equal(files.note('b', 10 * MB, 20 * MB), true);
  const later = new FilesInUse(`${files}`);
  assert.equal(later.freeIn('a', 100 * MB), 69 * MB);
  assert.equal(later.freeIn('b', 10 * MB), 0);
  assert.equal(later.freeIn('a', 101 * MB), 0, 'somebody has written since then');
  later.keepOnly(new Set(['b']));
  assert.equal(later.freeIn('a', 100 * MB), 0);
  for (const text of ['', '{', '7', '{}']) assert.equal(new FilesInUse(text).freeIn('a', 1), 0);
});

test('a failed resize leaves the active disk limit unchanged', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-resize-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const machine = await Machine.start({ storage: { folder } });
  try {
    const previous = await machine.setDiskSize(2e9);
    assert.equal(previous.size, 2e9);
    // Make just the settings file unwritable, even when the test runs as root.
    const path = join(folder, 'disk.json');
    renameSync(path, join(folder, 'previous'));
    mkdirSync(path);
    await assert.rejects(machine.setDiskSize(1e9), /disk\.json/);
    await assert.rejects(machine.setDiskSize(null), /disk\.json/);
    rmdirSync(path);
    renameSync(join(folder, 'previous'), path);
    assert.equal((await machine.setDiskSize(1)).size, previous.size);
    assert.equal((await machine.setDiskSize(1e9)).size, 1e9);
  } finally {
    await machine.stop();
  }
});

test('nobody gets more than the disk has, and what is deleted makes room at once', { timeout: 120_000 }, async (t) => {
  const { machine } = await prepare(t);
  const sizeNow = async () => (await machine.setDiskSize(1)); // Too small, so this only tells.
  const content = (size: number) => new Uint8Array(size).fill(7);
  const write = (volume: string, name: string, size: number) =>
    machine.writeFiles({ volume }, '/', archive([{ path: name, content: content(size) }]), { keepKind: false });

  const first = await sizeNow();
  assert.equal(first.configured, false);
  assert.equal(first.size, first.most);
  assert.equal(first.raisedFrom, null);
  assert.ok(first.used > 0 && first.used < first.onDisk + MB, `${first.used} of ${first.onDisk}`);

  const size = first.used + 50 * MB;
  await machine.live();
  assert.equal((await machine.setDiskSize(size)).size, size);
  // Whoever has changed it wants to see that at once, and not with the next measurement.
  assert.equal((await machine.live()).space?.size, size);
  await write('one', 'large', 30 * MB);
  const second = await sizeNow();
  // Each volume also has an index with a journal, of 4 to 8 MB.
  const grown = second.used - first.used;
  assert.ok(grown > 30 * MB && grown < 40 * MB, `${second.used} after ${first.used}`);
  assert.equal(second.free, size - second.used);
  // It counts for all volumes together.
  await assert.rejects(write('two', 'large', 30 * MB), /[Nn]o space left/);

  // Smaller than what is in use is refused, and nothing changes.
  assert.equal((await machine.setDiskSize(20 * MB)).size, size);

  await machine.writeFiles({ volume: 'one' }, '/', archive([{ path: 'large', content: content(0) }]), { keepKind: false });
  await write('two', 'large', 30 * MB);
  assert.equal((await machine.setDiskSize(size + 100 * MB)).size, size + 100 * MB);
  await write('one', 'large', 90 * MB);

  // The numbers of all things fit to the sum.
  const stored = (await machine.stored())!;
  const sizeOf = (kind: string) => stored.filter((thing) => thing.kind === kind).reduce((sum, thing) => sum + thing.size, 0);
  const things = stored.filter(({ kind }) => !['all', 'used', 'programs'].includes(kind)).reduce((sum, thing) => sum + thing.size, 0);
  assert.ok(Math.abs(things - sizeOf('used')) < MB, `${things} and ${sizeOf('used')}`);
});

test('after going back, the size is still the one of now, and counts what is there then', { timeout: 120_000 }, async (t) => {
  const { machine } = await prepare(t);
  const write = (name: string, size: number) =>
    machine.writeFiles({ volume: 'data' }, '/', archive([{ path: name, content: new Uint8Array(size).fill(7) }]), { keepKind: false });
  await write('first', 10 * MB);
  const before = await machine.setDiskSize(1);
  const { id } = await machine.save();
  await write('second', 60 * MB);
  assert.equal((await machine.setDiskSize(2e9)).size, 2e9);

  await machine.restore(id);
  const after = await machine.setDiskSize(1);
  assert.equal(after.size, 2e9);
  // What was different is kept until the moment is forgotten.
  await machine.forget(id);
  const later = await machine.setDiskSize(1);
  t.diagnostic(`${before.used} before, ${after.used} after going back, ${later.used} without the moment`);
  assert.ok(Math.abs(later.used - before.used) < 10 * MB, `${later.used} and ${before.used}`);

  await machine.setDiskSize(later.used + 100 * MB);
  await write('third', 60 * MB);
  await assert.rejects(write('fourth', 60 * MB), /[Nn]o space left/);
});

test('the past does not take the room that programs need', { timeout: 120_000 }, async (t) => {
  const { machine } = await prepare(t);
  const write = (byte: number) =>
    machine.writeFiles({ volume: 'data' }, '/', archive([{ path: 'large', content: new Uint8Array(100 * MB).fill(byte) }]), { keepKind: false });
  await write(1);
  const { used } = await machine.setDiskSize(1);
  await machine.setDiskSize(used + 150 * MB);
  const { id } = await machine.save();
  // Without the moment, each one replaces the one before.
  for (const byte of [2, 3, 4]) await write(byte);
  const kept = (await machine.stored())!.find(({ kind }) => kind === 'moments');
  assert.ok((kept?.size ?? 0) < MB, `${kept?.size} for the past`);
  await assert.rejects(machine.restore(id));
  assert.ok((await machine.setDiskSize(1)).used < used + 50 * MB);
});

test('live space reflects a newly written volume after stored() and gives it back promptly on removeVolume', { timeout: 60_000 }, async (t) => {
  const { machine } = await prepare(t);
  const untilSpace = async (what: string, check: (space: NonNullable<Awaited<ReturnType<typeof machine.live>>['space']>) => boolean) => {
    const end = performance.now() + 5000;
    for (;;) {
      const space = (await machine.live()).space;
      if (space && check(space)) return space;
      if (performance.now() > end) throw new Error(`Timed out waiting for ${what}: last=${JSON.stringify(space)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  // Isolate this volume's free-space change from unrelated writes on the host.
  assert.equal((await machine.setDiskSize(2e9)).size, 2e9);
  // Prime live().space right before writing a large volume (same sequence as keepPackage -> write -> kept -> machine).
  const initial = await untilSpace('initial space', () => true);
  await machine.writeFiles({ volume: 'downloads' }, '/', archive([{ path: 'agent.tgz', content: new Uint8Array(12 * MB).fill(3) }]), { keepKind: false });
  const stored = (await machine.stored())!;
  const volBytes = stored.find((one) => one.kind === 'volume' && one.id === 'downloads')?.size ?? 0;
  assert.ok(volBytes >= 12 * MB, `expected downloads volume >= 12 MB, got ${volBytes}`);
  const before = (await machine.live()).space!;
  assert.ok(before.used - initial.used >= 12 * MB, `expected live().space.used to include new volume: before=${before.used} initial=${initial.used}`);

  // Removing the volume updates live().space promptly without waiting 10s (even without calling stored() first).
  await machine.removeVolume('downloads');
  const after = await untilSpace('freed space after removeVolume', (space) => Math.abs(before.used - space.used - volBytes) < 2 * MB && Math.abs(space.free - before.free - volBytes) < 2 * MB);
  assert.ok(before.used - after.used >= 12 * MB, `expected used to drop by ~${volBytes}: before=${before.used} after=${after.used}`);
});
