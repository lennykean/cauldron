// Copies of volumes and of the files of containers, while programs go on changing them:
//   node --test test/copies.test.ts
// packages.test.ts does it with a program that installs packages.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { noise, sha256 } from './images/registry.ts';
import type { Place } from '../src/types.ts';
import { encode, sleep, until } from './sandbox.ts';
import { outputOf, prepare as prepareContainers } from './storage/containers.ts';
import { setUp, startRig } from './storage/image.ts';
import { type Files, type Rig, volume } from './storage/rig.ts';
import { describe, ID, isPossible, look, step } from './storage/steps.ts';

const OTHER = 'b'.repeat(64);
const DATA = [volume('data', '/data')];
/** So much that a copy needs some time. */
const LARGE = noise(40_000_000, 3);

/** A container with a volume. The cache is small, so that much of it is only on the disk. */
async function prepare(t: TestContext): Promise<{ folder: string; image: string; rig: Rig; container: Files }> {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder, cacheSize: 8 << 20, unwritten: 2 << 20 });
  const container = await rig.create(ID, image, DATA);
  await container.start();
  container.write('/data/large', LARGE);
  return { folder, image, rig, container };
}

/** The stores of a copy, and what is only there until it is complete. */
const storesOf = (folder: string, name: string) => readdirSync(folder).filter((store) => store.includes(name)).sort();

test('a copy is as its original was at one moment, while programs go on', async (t) => {
  const { image, rig, container } = await prepare(t);
  const seed = 1;
  let number = 0;
  const next = () => {
    const { path, content } = step(seed, ++number);
    container.write(path, content);
  };
  for (const round of [1, 2, 3, 4]) {
    for (let i = 0; i < 40; i++) next();
    const begun = number;
    // The files of the container are another file system than its volume, so they have a moment of their own.
    const id = `${round}`.repeat(64);
    const copying = Promise.all([
      rig.files.copyFiles({ volume: 'data' }, { volume: `copy${round}` }, false),
      rig.files.copyFiles({ container: ID }, { container: id }, false),
    ]);
    let isOver = false;
    copying.finally(() => (isOver = true)).catch(() => {});
    for (; !isOver; await sleep(1)) next();
    await copying;

    const copy = await rig.create(id, image, [volume(`copy${round}`, '/data')]);
    await copy.start();
    const files = look(copy);
    for (const isVolume of [true, false]) {
      const part = new Map([...files].filter(([path]) => path.startsWith('/data/') === isVolume));
      const moments = Array.from({ length: number - begun + 1 }, (_, index) => begun + index);
      const found = moments.find((moment) => isPossible(seed, moment, part));
      const what = `${isVolume ? 'The volume' : 'The container'} after steps ${begun} to ${number}`;
      assert.ok(found !== undefined, `${what}: it was never like this\n${describe(part)}`);
      t.diagnostic(`${what} is as at ${found}`);
    }
    assert.equal(sha256(copy.bytes('/data/large')!), sha256(LARGE));
    // From now on, they have nothing to do with each other.
    copy.write('/data/large', 'other');
    assert.equal(container.bytes('/data/large')!.length, LARGE.length);
    await rig.remove(id);
  }
});

test('a container begins with the files of another one', async (t) => {
  const { machine, containerOf } = await prepareContainers(t);
  // It waits for input all the time.
  const first = containerOf(1, ['/programs/cat'], true);
  await machine.create(first);
  const running = await machine.start(first);
  await machine.addFiles(first.id, [['/etc/changed', { content: encode('by the first') }]]);

  const show = ['/programs/launch', '-c', '/programs/cat < /etc/changed'];
  const [second, third] = [containerOf(2, show), containerOf(3, show)];
  await machine.create(second);
  await machine.copyFiles({ container: first.id }, { container: second.id });
  await machine.copyFiles({ container: first.id }, { container: third.id });
  await machine.create(third);
  await machine.addFiles(first.id, [['/etc/changed', { content: encode('later') }]]);
  for (const container of [second, third]) assert.equal(await outputOf(await machine.start(container)), 'by the first');

  await assert.rejects(machine.copyFiles({ container: second.id }, { container: first.id }), /Something runs in the container/);
  await running.endInput();
  assert.equal(await outputOf(running), '');
});

test('copies belong to moments like everything else', async (t) => {
  const { folder, image, rig, container } = await prepare(t);
  container.write('/data/name', 'first');
  const before = await rig.save();
  await rig.files.copyFiles({ volume: 'data' }, { volume: 'Copy' }, false);
  assert.deepEqual(storesOf(folder, '+copy'), ['volume-+copy.data', 'volume-+copy.index']);
  const after = await rig.save();
  container.write('/data/name', 'second');

  await rig.goBack(before);
  assert.deepEqual(storesOf(folder, 'copy'), []);
  await rig.goBack(after);
  const copy = await rig.create(OTHER, image, [volume('Copy', '/data')]);
  await copy.start();
  assert.equal(copy.read('/data/name'), 'first');
  assert.equal(sha256(copy.bytes('/data/large')!), sha256(LARGE));

  // In the middle of a copy.
  const copying = rig.files.copyFiles({ volume: 'data' }, { volume: 'later' }, false);
  const rejected = assert.rejects(copying, /went back/);
  await until(() => existsSync(join(folder, 'volume-later.data')), 'Nobody begins to copy');
  await rig.goBack(before);
  await rejected;
  assert.deepEqual([...storesOf(folder, 'later'), ...storesOf(folder, 'copy')], []);
  await rig.files.copyFiles({ volume: 'data' }, { volume: 'later' }, false);
  assert.deepEqual(storesOf(folder, 'later'), ['volume-later.data', 'volume-later.index']);
});

test('nothing is left when a machine stops in the middle', async (t) => {
  const { folder, image, rig } = await prepare(t);
  await rig.disk.sync();
  rig.files.copyFiles({ volume: 'data' }, { volume: 'copy' }, false).catch(() => {});
  await until(() => existsSync(join(folder, 'volume-copy.data')), 'Nobody begins to copy');
  rig.kill();
  // Whoever deletes something can stop in the middle as well.
  for (const name of ['volume-gone.data', `container-${OTHER}.data`, `container-${OTHER}.json`, 'copy-volume-x.index']) {
    writeFileSync(join(folder, name), 'something');
  }

  const next = await startRig(t, { folder });
  assert.deepEqual(['copy', 'gone', OTHER].flatMap((name) => storesOf(folder, name)), []);
  const container = await next.create(OTHER, image, [volume('copy', '/data'), volume('gone', '/gone')]);
  await container.start();
  assert.equal(container.read('/data/one'), '1');
  assert.equal(sha256((await next.open(ID, image, DATA)).bytes('/data/large') ?? new Uint8Array()), sha256(new Uint8Array()));
});

test('says what cannot be copied', async (t) => {
  const { rig } = await prepare(t);
  const copy = (from: Place, to: Place) => rig.files.copyFiles(from, to, false);
  await copy({ volume: 'data' }, { volume: 'copy' });
  await assert.rejects(copy({ volume: 'data' }, { volume: 'copy' }), /There is a volume-copy already/);
  await assert.rejects(copy({ container: OTHER }, { container: 'c'.repeat(64) }), /There is no container b/);
  await assert.rejects(copy({ container: ID }, { volume: 'new' }), /A container is not a volume/);
  await assert.rejects(copy({ volume: '.host' }, { volume: 'new' }), /cannot be copied/);
  // Nobody has used it yet, so there is nothing.
  await copy({ volume: 'unknown' }, { volume: 'empty' });
});
