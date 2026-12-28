// What is flushed must be there under its name after a power cut, whenever that comes. The browser here has its names in a
// database that gets to the disk late, but in order, as Chrome's does. `npm run test:chromium` cannot cut the power, but
// tests/losses can, with `--power`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SafeNames } from '../src/safe-names.ts';

class Contents {
  bytes = new Uint8Array();
  safe = new Uint8Array();
  isOpen = false;
}

type Names = Map<string, Contents | Names>;

const problem = (name: string) => new DOMException(name, name);

/** The names now, and those that a power cut can leave: one of the states since the last time that the browser wrote them. */
class Disk {
  names: Names = new Map();
  states: Names[] = [new Map()];
  #changed = 0;
  /** It ends everything after so many changes. */
  left = Infinity;
  /** `writeNames` does nothing here, as if a new version of the browser keeps its names in another way. */
  isLazy = false;

  change(cost = 0) {
    if (this.left-- <= 0) throw new Error('The power is gone');
    this.states.push(new Map(this.names));
    this.#changed += cost;
    // The table with everything from before is safe when the next one begins.
    if (this.#changed > 8_000_000 && !this.isLazy) {
      this.states = [new Map(this.names)];
      this.#changed = 0;
    }
  }

  /** What the next start finds. Whatever still goes on with the old one changes nothing there. */
  cut(random: () => number): Disk {
    const next = new Disk();
    next.isLazy = this.isLazy;
    for (const [name, contents] of this.states[Math.floor(random() * this.states.length)]) {
      if (contents instanceof Map) next.names.set(name, new Map());
      else {
        const copy = new Contents();
        copy.bytes = contents.safe.slice();
        copy.safe = contents.safe.slice();
        next.names.set(name, copy);
      }
    }
    next.states = [new Map(next.names)];
    return next;
  }

  folder(names = this.names): FileSystemDirectoryHandle {
    const disk = this;
    return {
      async getFileHandle(name: string, { create = false } = {}) {
        if (!names.has(name)) {
          if (!create) throw problem('NotFoundError');
          names.set(name, new Contents());
          disk.change();
        }
        return disk.#file(names, name, names.get(name) as Contents);
      },
      async getDirectoryHandle(name: string) {
        const inner: Names = new Map();
        names.set(name, inner);
        disk.change(3 * name.length);
        return disk.folder(inner);
      },
      async removeEntry(name: string) {
        if (!names.has(name)) throw problem('NotFoundError');
        names.delete(name);
        disk.change();
      },
      keys: async function* () {
        yield* [...names.keys()];
      },
    } as unknown as FileSystemDirectoryHandle;
  }

  #file(names: Names, name: string, contents: Contents) {
    const disk = this;
    return {
      getFile: async () => ({ lastModified: Date.now() }),
      async move(to: string) {
        if (names.get(name) !== contents) throw problem('NotFoundError');
        assert.ok(!names.has(to), `${to} is there already`);
        names.delete(name);
        names.set(to, contents);
        name = to;
        disk.change();
      },
      async createSyncAccessHandle() {
        if (contents.isOpen) throw problem('NoModificationAllowedError');
        contents.isOpen = true;
        return {
          getSize: () => contents.bytes.length,
          read(to: Uint8Array) {
            to.set(contents.bytes.subarray(0, to.length));
            return to.length;
          },
          write(from: Uint8Array, { at }: { at: number }) {
            if (disk.left <= 0) throw new Error('The power is gone');
            const bytes = new Uint8Array(Math.max(contents.bytes.length, at + from.length));
            bytes.set(contents.bytes);
            bytes.set(from, at);
            contents.bytes = bytes;
            return from.length;
          },
          truncate: (size: number) => (contents.bytes = contents.bytes.slice(0, size)),
          flush: () => {
            if (disk.left <= 0) throw new Error('The power is gone');
            contents.safe = contents.bytes.slice();
          },
          close: () => (contents.isOpen = false),
        };
      },
    };
  }

  text(name: string): string | undefined {
    const contents = this.names.get(name) as Contents | undefined;
    return contents && new TextDecoder().decode(contents.bytes);
  }
}

/** As stores-browser.ts uses it. */
async function write(disk: Disk, names: SafeNames, name: string, text: string): Promise<void> {
  if (!disk.names.has(name)) await names.create(name);
  const file = (await disk.folder().getFileHandle(name)) as any;
  const handle = await file.createSyncAccessHandle();
  handle.truncate(0);
  handle.write(new TextEncoder().encode(text), { at: 0 });
  handle.flush();
  handle.close();
}

const remove = (disk: Disk, names: SafeNames, name: string) => names.delete(name, () => disk.folder().removeEntry(name));

/** Always the same numbers for a seed. */
function randomFrom(seed: number): () => number {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

for (const isLazy of [false, true]) {
  test(`what was flushed is there after power cuts${isLazy ? ', also if the browser cannot be made to write its names' : ''}`, async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      let [checked, cuts] = [0, 0];
      for (let seed = 1; seed <= 300; seed++) {
        const random = randomFrom(seed);
        let disk = new Disk();
        const expected = new Map<string, string>();
        let names = (await SafeNames.open(disk.folder()))!;
        
        await write(disk, names, 'volume-first', 'first');
        expected.set('volume-first', 'first');
        // A stock that has been there for long.
        disk.isLazy = isLazy;
        disk.states = [new Map(disk.names)];
        for (let session = 0; session < 3; session++) {
          disk.left = 5 + Math.floor(random() * 60);
          let doing = '';
          try {
            for (let step = 0; ; step++) {
              const name = `volume-${Math.floor(random() * 6)}`;
              doing = name;
              if (expected.has(name) && random() < 0.4) {
                await remove(disk, names, name);
                expected.delete(name);
              } else {
                const text = `${session} ${step}`;
                await write(disk, names, name, text);
                expected.set(name, text);
              }
            }
          } catch (error) {
            assert.match((error as Error).message, /power is gone/);
          }
          disk = disk.cut(random);
          cuts++;
          names = (await SafeNames.open(disk.folder()))!;
          for (const [name, text] of expected) {
            // What was going on at the cut may have happened or not.
            if (name === doing) continue;
            assert.equal(disk.text(name), text, `seed ${seed}, session ${session}: ${name}`);
            checked++;
          }
          // Go on with what is there.
          expected.clear();
          for (const name of disk.names.keys()) if (name.startsWith('volume-')) expected.set(name, disk.text(name)!);
        }
      }
      assert.ok(cuts === 900 && checked > 900, `${checked} stores after ${cuts} cuts`);
    } finally {
      console.warn = warn;
    }
  });
}

test('a rename that fails does not come again at the next start', async () => {
  let disk = new Disk();
  const names = (await SafeNames.open(disk.folder()))!;
  await write(disk, names, 'volume-a', 'a');
  const change = disk.change;
  disk.change = () => {
    disk.change = change;
    throw problem('UnknownError');
  };
  await assert.rejects(names.create('volume-b'));
  await write(disk, names, 'volume-c', 'c');
  disk = disk.cut(() => 0.999);
  await SafeNames.open(disk.folder());
  assert.equal(disk.text('volume-a'), 'a');
  assert.equal(disk.text('volume-c'), 'c');
});
