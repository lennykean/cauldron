// How stores go back to earlier moments: node --test test/store-history.test.ts
// Random steps, compared with full copies. ROUNDS=5000 does more of them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Look, StoreHistory } from '../src/store-history.ts';
import { ENOENT, ENOSPC, type OpenStore, StoreError, type StoreFolder } from '../src/stores.ts';

const ROUNDS = Number(process.env.ROUNDS ?? 150);
const STEPS = 80;

class Killed extends Error {}

/** Stores in memory. */
class Files implements StoreFolder {
  space = () => ({ used: 0, stores: [], reserve: 0, free: Infinity, isKept: true, isDiskFull: false, place: 'disk' as const });
  readonly #files = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly #open = new Set<string>();
  /** It stops after so many changes, like the disk of a machine that is killed. */
  left = Infinity;
  /** There is no more room for this store. */
  full = '';

  #change() {
    if (this.left-- <= 0) throw new Killed();
  }

  /** For the next machine. */
  closeAll() {
    this.#open.clear();
  }

  open(name: string, access: string): OpenStore {
    if (!this.#files.has(name)) {
      if (access === 'read') throw new StoreError(ENOENT, `There is no ${name}`);
      this.#change();
      this.#files.set(name, new Uint8Array());
    }
    assert.ok(!this.#open.has(name), `${name} is open already`);
    this.#open.add(name);
    const contents = () => this.#files.get(name)!;
    const resize = (size: number) => {
      const bytes = new Uint8Array(size);
      bytes.set(contents().subarray(0, size));
      this.#files.set(name, bytes);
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
        if (name === this.full) throw new StoreError(ENOSPC, 'There is no room');
        if (at + from.length > contents().length) resize(at + from.length);
        contents().set(from, at);
      },
      resize: (size) => {
        this.#change();
        resize(size);
      },
      flush: () => {},
      close: () => void this.#open.delete(name),
    };
  }

  delete(name: string) {
    this.#change();
    assert.ok(!this.#open.has(name), `${name} is open`);
    this.#files.delete(name);
  }

  rename(from: string, to: string) {
    this.#change();
    assert.ok(!this.#open.has(from) && !this.#files.has(to), `${from} becomes ${to}`);
    this.#files.set(to, this.#files.get(from)!);
    this.#files.delete(from);
  }

  list() {
    return [...this.#files.keys()];
  }

  /** What is in all stores. One without anything is the same as none. */
  contents(): Contents {
    const all = [...this.#files].filter(([name, { length }]) => length > 0 && !isExtra(name));
    return new Map(all.sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, bytes]) => [name, Buffer.from(bytes)]));
  }
}

type Contents = Map<string, Buffer>;

/** Is it only there for the moments? */
const isExtra = (name: string) => name.startsWith('gone-') || name.startsWith('moments.');

function assertSame(actual: Contents, expected: Contents, when: string) {
  assert.deepEqual([...actual.keys()], [...expected.keys()], when);
  for (const [name, bytes] of expected) {
    const other = actual.get(name)!;
    assert.equal(other.length, bytes.length, `${when}: the size of ${name}`);
    if (other.equals(bytes)) continue;
    const at = bytes.findIndex((byte, index) => other[index] !== byte);
    assert.fail(`${when}: ${name} is different at ${at}, in block ${Math.floor(at / 4096)}`);
  }
}

/** The same numbers for the same seed. */
function newRandom(seed: number): (limit: number) => number {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
}

/** Random steps with four small stores, and moments of them. */
class Game {
  readonly files = new Files();
  history!: StoreHistory;
  readonly moments = new Map<number, Contents>();
  /** Those who read the stores of a moment while everything goes on. */
  readonly readers: { look: Look; number: number; expected: Contents }[] = [];
  readonly log: string[] = [];
  readonly random: (limit: number) => number;
  #mark = 0;

  constructor(seed: number) {
    this.random = newRandom(seed);
  }

  pick<T>(list: Iterable<T>): T | undefined {
    const all = [...list];
    return all[this.random(all.length || 1)];
  }

  /** Sometimes where a block begins. */
  #position(): number {
    return this.random(3) ? this.random(40_000) : this.random(10) * 4096;
  }

  async change(): Promise<void> {
    const name = this.pick(['volume-a.index', 'volume-a.data', 'volume-b.index', 'volume-c.data'])!;
    if (this.random(7) === 0) {
      this.log.push(`delete ${name}`);
      return this.history.delete(name);
    }
    const store = await this.history.open(name, 'change');
    // Sometimes it is only created.
    for (let times = this.random(4); times > 0; times--) {
      if (this.random(5) === 0) {
        const size = this.random(3) ? this.#position() : 0;
        this.log.push(`resize ${name} to ${size}`);
        store.resize(size);
      } else {
        const [at, length] = [this.#position(), 1 + (this.random(3) ? this.random(9000) : 4095)];
        this.log.push(`write ${name}, ${length} bytes at ${at}`);
        store.write(new Uint8Array(length).fill(1 + (this.#mark++ % 255)), at);
      }
    }
    store.close();
  }

  async begin(): Promise<void> {
    const number = await this.history.begin();
    this.log.push(`moment ${number}`);
    this.moments.set(number, this.files.contents());
  }

  async goBack(number: number): Promise<void> {
    this.log.push(`back to ${number}`);
    await this.history.setBack(number);
    assertSame(this.files.contents(), this.moments.get(number)!, `at moment ${number}`);
  }

  async forget(number: number): Promise<void> {
    this.log.push(`forget ${number}`);
    await this.history.forget(number);
    this.moments.delete(number);
  }

  async look(number: number): Promise<void> {
    this.log.push(`look at ${number}`);
    const look = await this.history.look(number);
    this.readers.push({ look, number, expected: this.moments.get(number)! });
  }

  /** Reads a random part of all stores. */
  async read({ look, number, expected }: Game['readers'][number]): Promise<void> {
    this.log.push(`read at ${number}`);
    const sizes = look.stores.map(([name, size]) => `${name} ${size}`).sort();
    assert.deepEqual(sizes, Array.from(expected, ([name, { length }]) => `${name} ${length}`));
    for (const [name, size] of look.stores) {
      const at = this.random(size);
      const to = new Uint8Array(1 + this.random(size - at));
      await look.read(name, to, at);
      const same = expected.get(name)!.subarray(at, at + to.length);
      assert.ok(same.equals(to), `${name} at ${at}, ${to.length} bytes, at moment ${number}`);
    }
  }

  async leave(reader: Game['readers'][number]): Promise<void> {
    this.log.push(`leave ${reader.number}`);
    this.readers.splice(this.readers.indexOf(reader), 1);
    await reader.look.close();
  }
}

/** Plays a game for every seed. Says what has happened if it fails. */
async function playAll(first: number, play: (game: Game) => Promise<void>) {
  for (let seed = first; seed < first + ROUNDS; seed++) {
    const game = new Game(seed);
    try {
      game.history = await StoreHistory.open(game.files);
      await play(game);
    } catch (error) {
      (error as Error).message += `\nThe last steps with seed ${seed}:\n${game.log.slice(-30).join('\n')}`;
      throw error;
    }
  }
}

test('goes back to every moment, and reads them in the meantime', () => playAll(1, async (game) => {
  const { moments, readers, history, random } = game;
  for (let step = 0; step < STEPS; step++) {
    const what = random(20);
    const number = game.pick(moments.keys());
    const reader = game.pick(readers);
    if (what < 9) await game.change();
    else if (what < 12) await game.begin();
    else if (what < 14 && number) await game.goBack(number);
    else if (what < 16 && number) await game.forget(number);
    else if (what < 17 && number) await game.look(number);
    else if (what < 19 && reader) await game.read(reader);
    else if (reader) await game.leave(reader);
    if (moments.size + readers.length === 0) assert.equal(history.size, 0, 'nothing is kept for nobody');
  }
  for (const reader of [...readers]) {
    await game.read(reader);
    await game.leave(reader);
  }
  for (const number of moments.keys()) await game.goBack(number);
  for (const number of moments.keys()) await game.forget(number);
  assert.equal(history.size, 0);
  assert.deepEqual(game.files.list().filter((name) => name.startsWith('gone-')), []);
}));

test('the next machine finishes what a killed one has begun', async () => {
  const ends = { before: 0, during: 0, after: 0 };
  await playAll(1_000_000, async (game) => {
    const { files, moments, random } = game;
    for (let step = 0; step < STEPS; step++) {
      const what = random(20);
      const number = game.pick(moments.keys());
      if (what < 14) await game.change();
      else if (what < 18 || !number) await game.begin();
      else {
        const [present, past] = [files.contents(), moments.get(number)!];
        files.left = random(3) ? random(60) : random(5);
        let isDone = false;
        try {
          await game.goBack(number);
          isDone = true;
        } catch (error) {
          if (!(error instanceof Killed)) throw error;
        }
        game.log.push('killed');
        // The next ones can be killed too.
        for (let round = 0; ; round++) {
          files.closeAll();
          files.left = round < 3 ? random(40) : Infinity;
          try {
            game.history = await StoreHistory.open(files);
            break;
          } catch (error) {
            if (!(error instanceof Killed)) throw error;
          }
        }
        files.left = Infinity;
        moments.clear();
        assert.deepEqual(files.list().filter(isExtra), []);
        // Nothing has happened yet, or else all of it.
        const contents = files.contents();
        const isUnchanged = !isDone && isSame(contents, present);
        if (!isUnchanged) assertSame(contents, past, 'after the restart');
        ends[isDone ? 'after' : isUnchanged ? 'before' : 'during']++;
      }
    }
  });
  assert.ok(Math.min(...Object.values(ends)) > ROUNDS / 2, `Killed at all times: ${JSON.stringify(ends)}`);
});

const isSame = (a: Contents, b: Contents) => a.size === b.size && [...a].every(([name, bytes]) => b.get(name)?.equals(bytes));

test('some stores do not go back', async () => {
  const files = new Files();
  const history = await StoreHistory.open(files);
  const write = async (name: string, byte: number) => {
    const store = await history.open(name, 'change');
    store.write(new Uint8Array(10_000).fill(byte), 0);
    store.close();
  };
  const names = ['volume-a.data', 'volume-.host.data', 'volume-.old.data'];
  for (const name of names) await write(name, 1);
  const number = await history.begin();
  for (const name of [...names, 'volume-.new.data']) await write(name, 2);
  await history.delete('volume-.old.data');
  const look = await history.look(number);
  assert.deepEqual(look.stores, [['volume-a.data', 10_000]]);
  await look.close();
  await history.setBack(number);
  const now = [...files.contents()].filter(([name]) => name !== 'moments.data').map(([name, bytes]) => [name, bytes[0]]);
  assert.deepEqual(now.sort(), [['volume-.host.data', 2], ['volume-.new.data', 2], ['volume-a.data', 1]]);
});

test('gives up the past if there is no room for it', async () => {
  const files = new Files();
  const history = await StoreHistory.open(files);
  const store = await history.open('volume-a.data', 'change');
  store.write(new Uint8Array(10_000).fill(1), 0);
  (await history.open('volume-b.data', 'change')).close();
  await files.open('volume-c.data', 'change').write(new Uint8Array(100), 0);
  files.closeAll();
  const number = await history.begin();
  const look = await history.look(number);
  await history.delete('volume-c.data');
  assert.ok(files.list().some((name) => name.startsWith('gone-')));
  files.full = 'moments.data';
  store.write(new Uint8Array(5000).fill(2), 0);
  assert.deepEqual([...files.contents().get('volume-a.data')!.subarray(4998, 5002)], [2, 2, 1, 1]);
  await assert.rejects(history.setBack(number), /not enough room/);
  await assert.rejects(look.read('volume-a.data', new Uint8Array(10), 0), /not enough room/);
  await look.close();
  assert.equal(history.size, 0);
  assert.deepEqual(files.list(), ['volume-a.data', 'volume-b.data', 'moments.data']);
  // Later there is room again.
  files.full = '';
  const next = await history.begin();
  store.resize(0);
  store.close();
  await history.setBack(next);
  assert.equal(files.contents().get('volume-a.data')!.length, 10_000);
});
