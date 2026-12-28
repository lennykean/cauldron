// Cauldron's own volumes, encrypted: node --test test/sealed-stores.test.ts
// Random steps, compared with a store that is not encrypted. ROUNDS=5000 does more of them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SealedStores } from '../src/sealed-stores.ts';
import { EACCES, ENOENT, type OpenStore, StoreError, type StoreFolder } from '../src/stores.ts';
import { Xts } from '../src/xts.ts';

const ROUNDS = Number(process.env.ROUNDS ?? 150);
const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
const KEY = Uint8Array.from({ length: 64 }, (_, i) => i * 3 + 1);

class Killed extends Error {}

/** Stores in memory. */
class Files implements StoreFolder {
  readonly files = new Map<string, Uint8Array<ArrayBuffer>>();
  /** It stops after so many changes, like the disk of a machine that is killed. */
  left = Infinity;

  #change() {
    if (this.left-- <= 0) throw new Killed();
  }

  open(name: string, access: string): OpenStore {
    if (!this.files.has(name)) {
      if (access === 'read') throw new StoreError(ENOENT, `There is no ${name}`);
      this.#change();
      this.files.set(name, new Uint8Array());
    }
    const contents = () => this.files.get(name)!;
    const resize = (size: number) => {
      const other = new Uint8Array(size);
      other.set(contents().subarray(0, size));
      this.files.set(name, other);
    };
    return {
      size: () => contents().length,
      read: (to, at) => {
        const part = contents().subarray(at, at + to.length);
        to.set(part);
        return part.length;
      },
      write: (from, at) => {
        this.#change();
        if (at + from.length > contents().length) resize(at + from.length);
        contents().set(from, at);
      },
      resize: (size) => (this.#change(), resize(size)),
      flush() {},
      close() {},
    };
  }

  delete(name: string) {
    if (this.files.has(name)) this.#change();
    this.files.delete(name);
  }

  rename(from: string, to: string) {
    this.#change();
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }

  list() {
    return [...this.files.keys()];
  }

  space = () => ({ used: 0, stores: [...this.files].map(([name, bytes]) => [name, bytes.length] as [string, number]), reserve: 0, free: Infinity, isKept: true, isDiskFull: false, place: 'disk' as const });
}

const random = (below: number) => Math.floor(Math.random() * below);
const noise = (length: number) => Uint8Array.from({ length }, () => (random(4) ? random(256) : 0));

function contentsOf(store: OpenStore): Uint8Array {
  const all = new Uint8Array(store.size());
  assert.equal(store.read(all, 0), all.length);
  return all;
}

test('encrypts as the standard says', () => {
  // Vector 10 of IEEE 1619-2007.
  const key = bytes('2718281828459045235360287471352662497757247093699959574966967627' + '3141592653589793238462643383279502884197169399375105820974944592');
  const text = Uint8Array.from({ length: 512 }, (_, i) => i % 256);
  const encrypted = new Xts(key).encrypt(text, 0xff * 4096);
  assert.equal(Buffer.from(encrypted.subarray(0, 32)).toString('hex'), '1c3b3a102f770386e4836c99e370cf9bea00803f5e482357a4ae12d414a3e63b');
  assert.deepEqual(new Xts(key).decrypt(encrypted, 0xff * 4096), text);
});

test('a part is encrypted as in the whole', () => {
  const xts = new Xts(KEY, 1);
  const text = noise(3 * 4096);
  const whole = xts.encrypt(text, 4096);
  assert.deepEqual(xts.encrypt(text.subarray(4000 - (4000 % 16), 8208), 4096 + 4000 - (4000 % 16)), whole.subarray(4000 - (4000 % 16), 8208));
  assert.notDeepEqual(new Xts(KEY, 0).encrypt(text, 4096), whole);
});

test('is like a store that is not encrypted', async () => {
  for (let round = 0; round < ROUNDS; round++) {
    const files = new Files();
    const sealed = await SealedStores.open(files);
    await sealed.seal('volume-.host', KEY);
    const [ours, theirs] = [await sealed.open('volume-.host.data', 'change'), files.open('expected', 'change')];
    for (let step = 0; step < 40; step++) {
      const at = random(3) ? random(200) : random(9000);
      const from = noise(random(3) ? random(60) : random(9000));
      for (const store of [ours, theirs]) {
        if (step % 5 === 4) store.resize(at);
        else if (from.length) store.write(from, at);
      }
      assert.equal(ours.size(), theirs.size());
      const [mine, its] = [new Uint8Array(77), new Uint8Array(77)];
      assert.equal(ours.read(mine, at), theirs.read(its, at));
      assert.deepEqual(mine, its);
      if (step % 10 === 7) await sealed.seal('volume-.host', step % 20 === 7 ? null : KEY);
    }
    assert.deepEqual(contentsOf(ours), contentsOf(theirs));
  }
});

const TEXT = new TextEncoder().encode('aws_secret_access_key = INVENTED'.repeat(4000));

/** A folder with a volume of Cauldron and one of somebody else. */
function twoVolumes(): Files {
  const files = new Files();
  for (const name of ['volume-.host.data', 'volume-.host.index', 'volume-shop.data', 'volume-shop.index']) files.open(name, 'change').write(TEXT, 0);
  return files;
}

const has = (files: Files, text: string) => [...files.files].filter(([, contents]) => Buffer.from(contents).includes(text)).map(([name]) => name);

test('nobody can read it on the disk, or without the key', async () => {
  const files = twoVolumes();
  const sealed = await SealedStores.open(files);
  await sealed.seal('volume-.host', KEY);
  assert.deepEqual(has(files, 'INVENTED'), ['volume-shop.data', 'volume-shop.index']);
  assert.deepEqual((await sealed.list()).sort(), ['volume-.host.data', 'volume-.host.index', 'volume-shop.data', 'volume-shop.index']);
  assert.deepEqual((await sealed.space()).stores.map(([name]) => name).sort(), (await sealed.list()).sort());

  const next = await SealedStores.open(files);
  assert.throws(() => next.open('volume-.host.data', 'read'), { number: EACCES });
  assert.deepEqual(contentsOf(await next.open('volume-shop.data', 'read')), TEXT);
  await next.seal('volume-.host', KEY);
  assert.deepEqual(contentsOf(await next.open('volume-.host.data', 'read')), TEXT);
  await next.seal('volume-.host', null);
  assert.deepEqual(contentsOf(await (await SealedStores.open(files)).open('volume-.host.data', 'read')), TEXT);
});

test('nothing is lost if the machine stops while it encrypts, or while it stops doing so', async () => {
  for (const toSealed of [true, false]) {
    for (let left = 0; ; left++) {
      const files = twoVolumes();
      const first = await SealedStores.open(files);
      if (!toSealed) await first.seal('volume-.host', KEY);
      files.left = left;
      const result = await first.seal('volume-.host', toSealed ? KEY : null).then(() => 'done', (error) => error);
      files.left = Infinity;
      const next = await SealedStores.open(files);
      if (files.files.has('sealed-volume-.host.index')) await next.seal('volume-.host', KEY);
      for (const name of ['volume-.host.data', 'volume-.host.index']) assert.deepEqual(contentsOf(await next.open(name, 'read')), TEXT);
      assert.equal(files.files.size, 4, `after ${left}: ${files.list()}`);
      if (result === 'done') break;
      assert.ok(result instanceof Killed);
    }
  }
});

test('without its key, a volume can only go', async () => {
  const files = twoVolumes();
  await (await SealedStores.open(files)).seal('volume-.host', KEY);
  const next = await SealedStores.open(files);
  for (const name of ['volume-.host.index', 'volume-.host.data']) await next.delete(name);
  assert.deepEqual(files.list(), ['volume-shop.data', 'volume-shop.index']);
  (await next.open('volume-.host.data', 'change')).write(TEXT, 0);
  assert.deepEqual(contentsOf(files.open('volume-.host.data', 'read')), TEXT);
});

test('an error while it encrypts leaves everything as it was', async () => {
  const files = twoVolumes();
  const sealed = await SealedStores.open(files);
  const open = await sealed.open('volume-.host.data', 'change');
  const real = files.rename;
  files.rename = () => { throw new Error('no room'); };
  await assert.rejects(sealed.seal('volume-.host', KEY), /no room/);
  files.rename = real;
  open.write(TEXT, TEXT.length);
  assert.equal(open.size(), 2 * TEXT.length);
  assert.equal(files.files.size, 4);
  await sealed.seal('volume-.host', KEY);
  assert.equal(contentsOf(open).length, 2 * TEXT.length);
});
