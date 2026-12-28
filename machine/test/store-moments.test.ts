// The files of containers and volumes go back to earlier moments, together with the memory of the
// kernel: node --test test/store-moments.test.ts
// No program runs here. test/store-history.test.ts has the part that does not need a kernel.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { noise, sha256 } from './images/registry.ts';
import { LIBRARY, setUp, startRig } from './storage/image.ts';
import { type Files, type Moment, type Rig, volume } from './storage/rig.ts';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const MOUNTS = [volume('data', '/data')];

/** Those of containers and volumes. The disk worker opens them on its own time after going back. */
async function ownStores(rig: Rig, folder: string): Promise<string[]> {
  await rig.disk.sync();
  return readdirSync(folder).filter((name) => /^(container|volume)-/.test(name)).sort();
}

const extraFiles = (folder: string) => readdirSync(folder).filter((name) => /^(gone-|moments\.)/.test(name)).sort();

test('files, containers and volumes are as they were', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  const a = await rig.create(A, image, MOUNTS);
  await a.start();
  a.write('/etc/name', 'first');
  a.write('/data/one', 'first');
  const first = await rig.save();

  const large = noise(3_000_000, 5);
  a.write('/etc/name', 'second');
  a.write('/lib/large', large);
  a.write('/data/new', 'second');
  const b = await rig.create(B, image);
  b.write('/only/here', 'b');
  const stores = await ownStores(rig, folder);
  const second = await rig.save();

  a.write('/data/one', 'third');
  await rig.remove(B);
  await rig.disk.sync();

  await rig.goBack(first);
  const again = rig.find(A, image, MOUNTS);
  assert.deepEqual(['/etc/name', '/data/one', '/data/new'].map((path) => again.read(path)), ['first', 'first', null]);
  assert.equal(sha256(again.bytes('/lib/large')!), sha256(LIBRARY));
  assert.deepEqual(await ownStores(rig, folder), stores.filter((name) => !name.includes(B)));

  // The later moment is another branch now.
  again.write('/etc/name', 'another way');
  await rig.goBack(second);
  assert.deepEqual(['/etc/name', '/data/one', '/data/new'].map((path) => a.read(path)), ['second', 'first', 'second']);
  assert.equal(sha256(a.bytes('/lib/large')!), sha256(large));
  assert.equal(b.read('/only/here'), 'b');
  assert.deepEqual(await ownStores(rig, folder), stores);

  await rig.files.forgetMoment(first.number);
  await rig.files.forgetMoment(second.number);
  await rig.disk.sync();
  assert.deepEqual(extraFiles(folder), ['moments.data']);
  await rig.stop();
  const next = await startRig(t, { folder });
  assert.equal((await next.open(A, image, MOUNTS)).read('/etc/name'), 'second');
  assert.deepEqual(extraFiles(folder), []);
});

test('volumes of Cauldron itself stay as they are', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  const inA = [...MOUNTS, volume('.host', '/host')];
  const inB = [volume('.host', '/root/.logins', { subpath: 'logins' })];
  const a = await rig.create(A, image, inA);
  await a.start();
  a.createDirectory('/host/logins');
  a.write('/host/logins/token', 'old');
  a.write('/data/one', 'first');
  const b = await rig.create(B, image, inB);
  await b.start();
  assert.equal(b.read('/root/.logins/token'), 'old');
  await rig.disk.sync();
  // This is only in memory when the moment begins, and it must not get to the disk later.
  a.write('/host/logins/token', 'a bit newer');
  a.write('/host/large', noise(300_000, 1));
  const first = await rig.save();

  const large = noise(500_000, 2);
  b.write('/root/.logins/token', 'new');
  b.write('/root/.logins/added', 'as well');
  a.write('/host/large', large);
  a.write('/data/one', 'second');

  await rig.goBack(first);
  const [oldA, oldB] = [rig.find(A, image, inA), rig.find(B, image, inB)];
  assert.equal(oldA.read('/data/one'), 'first');
  assert.equal(oldA.read('/host/logins/token'), 'new');
  assert.equal(sha256(oldA.bytes('/host/large')!), sha256(large));
  // The directory is still mounted there.
  assert.deepEqual(['token', 'added'].map((name) => oldB.read(`/root/.logins/${name}`)), ['new', 'as well']);
  oldB.write('/root/.logins/token', 'newest');
  assert.equal(oldA.read('/host/logins/token'), 'newest');

  // Nobody gets them who opens the machine somewhere else.
  const elsewhere = await startRig(t, { folder: await emptyCopy(t, folder) });
  await elsewhere.load(first, rig.files.readStores(first.number));
  assert.equal(elsewhere.find(A, image, inA).read('/data/one'), 'first');
  assert.equal(elsewhere.find(A, image, inA).read('/host/logins/token'), null);
  assert.throws(() => elsewhere.find(B, image, inB).read('/root/.logins/token'), /stale file handle/);
  await elsewhere.stop();

  // Somebody deletes the volume, and there is a new one with the same name. Its files are other ones.
  await rig.remove(A);
  await rig.remove(B);
  await rig.files.removeVolume('.host');
  const next = await rig.create(A, image, inA);
  await next.start();
  next.createDirectory('/host/other');
  next.write('/host/other/token', 'of somebody else');
  await rig.goBack(first);
  assert.equal(rig.find(A, image, inA).read('/host/other/token'), 'of somebody else');
  assert.throws(() => rig.find(B, image, inB).read('/root/.logins/token'), /stale file handle/);

  await rig.stop();
  const last = await startRig(t, { folder });
  const files = await last.open(A, image, inA);
  await files.start();
  assert.equal(files.read('/host/other/token'), 'of somebody else');
});

/** What programs do with files, at random, in a container and in a volume. */
class Game {
  readonly rig: Rig;
  readonly random: (limit: number) => number;
  files: Files;
  /** What should be there: the seed of the contents, and how many bytes. */
  contents = new Map<string, { seed: number; size: number }>();
  readonly #mounts = MOUNTS;
  readonly #image: string;
  #seed = 0;

  constructor(rig: Rig, files: Files, image: string, seed: number) {
    this.rig = rig;
    this.files = files;
    this.#image = image;
    let state = seed;
    this.random = (limit) => {
      state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
      return (state >>> 8) % limit;
    };
  }

  change(): void {
    const path = `${this.random(2) ? '/data' : '/etc'}/file${this.random(12)}`;
    const size = this.random(4) ? this.random(5000) : this.random(400_000);
    const content = { seed: ++this.#seed, size };
    this.files.write(path, noise(size, content.seed));
    this.contents.set(path, content);
  }

  check(when: string): void {
    for (const [path, { seed, size }] of this.contents) {
      const bytes = this.files.bytes(path);
      assert.ok(bytes && sha256(bytes) === sha256(noise(size, seed)), `${when}: ${path}, ${size} bytes, has ${bytes?.length}`);
    }
    for (let number = 0; number < 12; number++) {
      for (const path of [`/data/file${number}`, `/etc/file${number}`]) {
        if (!this.contents.has(path)) assert.equal(this.files.bytes(path), null, `${when}: ${path} should not be there`);
      }
    }
  }

  /** The files are there again, and `Files` is only a number. */
  become(contents: Map<string, { seed: number; size: number }>): void {
    this.contents = new Map(contents);
    this.files = this.rig.find(A, this.#image, this.#mounts);
  }
}

test('random files, with a small cache, go back and forth', async (t) => {
  const { folder, image } = await setUp(t);
  // So the disk has to work all the time.
  const rig = await startRig(t, { folder, cacheSize: 4 << 20, unwritten: 1 << 20 });
  const container = await rig.create(A, image, MOUNTS);
  await container.start();
  const game = new Game(rig, container, image, 1);
  const moments: { moment: Moment; contents: Game['contents'] }[] = [];
  for (let step = 0; step < 400; step++) {
    const what = game.random(20);
    const index = game.random(moments.length || 1);
    if (what < 15) game.change();
    else if (what < 17) moments.push({ moment: await rig.save(), contents: new Map(game.contents) });
    else if (what < 18 && moments.length > 3) {
      const [{ moment }] = moments.splice(index, 1);
      await rig.files.forgetMoment(moment.number);
    } else if (what < 19 && moments.length) {
      const { moment, contents } = moments[index];
      await rig.goBack(moment);
      game.become(contents);
      game.check(`step ${step}`);
    } else if (what === 19) await rig.disk.sync();
  }
  game.check('at the end');
  await rig.stop();
  const next = await startRig(t, { folder });
  game.files = await next.open(A, image, MOUNTS);
  await game.files.start();
  game.check('after a restart');
});

test('a machine moves to another folder while it goes on', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  const container = await rig.create(A, image, MOUNTS);
  await container.start();
  const game = new Game(rig, container, image, 2);
  for (let step = 0; step < 60; step++) game.change();
  const moment = await rig.save();
  const contents = new Map(game.contents);
  const stream = rig.files.readStores(moment.number);
  // It is only read while everything changes.
  const pieces: Uint8Array<ArrayBuffer>[] = [];
  for await (const piece of stream) {
    pieces.push(piece);
    game.change();
    await rig.disk.sync();
  }
  await rig.files.forgetMoment(moment.number);

  const other = await emptyCopy(t, folder);
  const second = await startRig(t, { folder: other });
  await second.load(moment, new Blob(pieces).stream());
  const moved = new Game(second, second.find(A, image, MOUNTS), image, 3);
  moved.contents = contents;
  moved.check('in the other folder');
  moved.change();
  moved.check('with one more change');
  await assert.rejects(second.load(moment, new Blob(pieces).stream()), /There are containers or volumes already/);
  moved.check('after that was refused');
  game.check('where it came from');
});

/** A folder with the same image, but without containers. */
async function emptyCopy(t: TestContext, folder: string): Promise<string> {
  const { cpSync } = await import('node:fs');
  const other = mkdtempSync(join(tmpdir(), 'cauldron-storage-'));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  cpSync(folder, other, { recursive: true, filter: (path) => !/\/(container|volume|gone|moments)[-.]/.test(path) });
  return other;
}

test('refuses the files of a machine that somebody made up', async (t) => {
  const { folder, image } = await setUp(t);
  const rig = await startRig(t, { folder });
  await rig.create(A, image).then(() => rig.remove(A));
  const start = (list: unknown) => {
    const text = new TextEncoder().encode(typeof list === 'string' ? list : JSON.stringify(list));
    return new Blob([new Uint32Array([text.length]), text]);
  };
  const cases: [name: string, parts: BlobPart[], message: RegExp][] = [
    ['nothing', [], /not complete/],
    ['no list', [start('hello')], /no saved machine/],
    ['a long list', [new Uint32Array([0xffffffff])], /no saved machine/],
    ['another name', [start([['../../etc/passwd', 1]]), 'x'], /no saved machine/],
    ['the store of an image', [start([[`image-${A}.index`, 1]]), 'x'], /no saved machine/],
    ['a negative size', [start([['volume-x.data', -1]])], /no saved machine/],
    ['a size that is no number', [start([['volume-x.data', '1']]), 'x'], /no saved machine/],
    ['the same store twice', [start([['volume-x.data', 1], ['volume-x.data', 1]]), 'xy'], /no saved machine/],
    ['too little', [start([['volume-x.data', 10]]), 'x'], /not complete/],
    ['too much', [start([['volume-x.data', 1]]), 'xy'], /more in it/],
  ];
  for (const [name, parts, message] of cases) {
    await assert.rejects(rig.files.writeStores(new Blob(parts).stream()), message, name);
    assert.deepEqual(await ownStores(rig, folder), [], name);
  }
  // Nothing stands still after that.
  const container = await rig.create(A, image);
  assert.equal(container.read('/etc/name'), 'above');
});
