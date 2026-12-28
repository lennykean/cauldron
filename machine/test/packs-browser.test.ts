// The browser's store of packs, with a stand-in for Cache Storage. The one on the disk is in packs.test.ts.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { translatedModule } from './modules.ts';

interface Kept { bytes: ArrayBuffer; headers: [string, string][]; status: number }
class FakeCache {
  readonly entries = new Map<string, Kept>();
  async put(address: string, answer: Response) {
    const bytes = await answer.arrayBuffer();
    this.entries.set(address, { bytes, headers: [...answer.headers], status: answer.status });
  }
  async match(address: string) {
    const kept = this.entries.get(address);
    return kept && new Response(kept.bytes, { headers: kept.headers, status: kept.status });
  }
  async matchAll() { return [...this.entries.values()].map((kept) => new Response(kept.bytes, { headers: kept.headers })); }
  async delete(address: string) { return this.entries.delete(address); }
}
const all = new Map<string, FakeCache>();
Object.assign(globalThis, {
  location: { href: 'http://localhost/packs-worker.js', protocol: 'http:' },
  fetch: async () => { throw new Error('no service'); },
  caches: {
    keys: async () => [...all.keys()],
    open: async (name: string) => all.get(name) ?? all.set(name, new FakeCache()).get(name)!,
    delete: async (name: string) => all.delete(name),
  },
});
registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === '#packs' ? new URL('../src/packs-browser.ts', import.meta.url).href : specifier, context);
  },
});
const { Packs } = await import('../src/packs.ts');

type Store = Awaited<ReturnType<typeof Packs.open>>;

const KB = 1024;
const START = 0x40_0000;
const MARK = 1n << 63n;
const layerOf = (digit: string) => digit.repeat(64);
const identityOf = (layer: string) => {
  const [a, b, c] = new BigUint64Array(new Uint8Array(Buffer.from(layer, 'hex')).buffer);
  return [a! | MARK, b, c, 512].join();
};
const code = (digit: string) => ({ machine: 183, identity: identityOf(layerOf(digit)), path: '/x', start: START, length: 65_536, offset: 4096, memoryMode: 0 });
/** So that no two packs have the same time. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 15));
const limits = { image: 48 * KB, disk: 256 * KB };
const build = new Uint8Array(1000).fill(1);
const visit = () => Packs.open(build, undefined, undefined, limits);
const keep = async (packs: Store, digit: string) => {
  await packs.keep(code(digit), translatedModule([[START, 7]]), new Uint32Array(45 * KB / 4));
  await pause();
};
const load = async (packs: Store, digit: string) => {
  let count = 0;
  await packs.load([layerOf(digit)], new Set(), () => count++);
  await pause();
  return count;
};
/** Which packs a later visit still finds. */
const left = async (digits: string) => {
  const last = await visit();
  return Object.fromEntries(await Promise.all([...digits].map(async (digit) => [digit, await load(last, digit)])));
};
const fresh = () => all.clear();
const entries = () => [...all.values()][0]!.entries;
const times = () => {
  const [, entry] = [...entries()].find(([address]) => address.endsWith('/used')) ?? [];
  return entry ? JSON.parse(Buffer.from(entry.bytes).toString()) : {};
};

test('by last use works in the browser store', async () => {
  fresh();
  const packs = await visit();
  for (const digit of '01234') await keep(packs, digit);
  assert.equal(await load(await visit(), '0'), 1);
  await keep(await visit(), '5');
  assert.deepEqual(await left('012345'), { 0: 1, 1: 0, 2: 1, 3: 1, 4: 1, 5: 1 });
});

test('a pack that is made again after it went counts as new', async () => {
  fresh();
  const packs = await visit();
  await keep(packs, '0');
  await load(packs, '0'); // its time is in the entry now
  for (const digit of '12345') await keep(packs, digit); // 0 goes
  assert.equal([...entries().keys()].filter((address) => address.includes('/0000')).length, 0, '0 is still there');
  await keep(packs, '0'); // the newest one, so 1 has gone
  await keep(await visit(), '6'); // the next visit needs room for one: 2 should go
  assert.deepEqual(await left('0123456'), { 0: 1, 1: 0, 2: 0, 3: 1, 4: 1, 5: 1, 6: 1 });
});

test('the entry with the times does not grow with packs that have gone', async () => {
  fresh();
  for (let round = 0; round < 12; round++) {
    const digit = round.toString(16);
    // As in a real visit: first the image's packs come, then programs make new ones, and old ones go.
    const packs = await visit();
    await load(packs, (round - 1 & 15).toString(16));
    await keep(packs, digit);
  }
  await load(await visit(), 'b');
  assert.ok(Object.keys(times()).length <= entries().size, `${Object.keys(times()).length} times for ${entries().size - 1} packs`);
});

test('two pages: one that has been open for long does not take back the times of the other', async () => {
  fresh();
  const first = await visit();
  for (const digit of '01234') await keep(first, digit);
  const long = await visit();
  await load(await visit(), '0'); // another page uses 0
  await load(long, '4');
  await keep(await visit(), '5'); // room for one: 1 should go, nobody has used it
  assert.deepEqual(await left('012345'), { 0: 1, 1: 0, 2: 1, 3: 1, 4: 1, 5: 1 });
});

test('the entry with the times has a name, so a page of an older version does not stumble over it', async () => {
  fresh();
  const packs = await visit();
  await keep(packs, '0');
  await load(packs, '0');
  const names = [...entries().values()].map(({ headers }) => new Headers(headers).get('x-name'));
  assert.ok(names.includes('used') && !names.includes(null), `names: ${names}`);
  assert.equal(await load(await visit(), '0'), 1);
});

test('an entry that cannot be read does not close the store', async () => {
  fresh();
  const packs = await visit();
  await keep(packs, '0');
  await load(packs, '0');
  const address = [...entries().keys()].find((address) => address.endsWith('/used'))!;
  await [...all.values()][0]!.put(address, new Response('{"a":'));
  assert.equal(await load(await visit(), '0'), 1);
});
