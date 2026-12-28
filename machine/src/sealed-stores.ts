// Encrypts the stores of a volume, for Cauldron's own files: `~/.aws` and whatever else belongs to the person. The engine
// has the key, together with the logins. See "What protects them on this PC" in docs/logins.md.
//
// The kernel notices nothing of this. Its page cache has the files as they are, and only what gets to the disk is
// encrypted.
import { nextTurn } from './next-turn.ts';
import { type Access, EACCES, type OpenStore, StoreError, type StoreFolder, type Room } from './stores.ts';
import { BLOCK, Xts } from './xts.ts';

/** Before the name of an encrypted store. */
const SEALED = 'sealed-';
/** Before a name while the store is being written. */
const UNFINISHED = 'unfinished-';
/** Without its index, the data of a volume means nothing. So this comes last, and says that all of it is there. */
const INDEX = '.index';
/** How much to encrypt at once, in bytes. */
const PIECE = 1 << 20;

/** A folder in which volumes can be encrypted. A volume is named by what its stores begin with: `volume-.host`. */
export class SealedStores implements StoreFolder {
  readonly #folder: StoreFolder;
  readonly #sealed = new Set<string>();
  readonly #keys = new Map<string, Uint8Array>();
  readonly #open = new Map<string, Changeable>();

  static async open(folder: StoreFolder): Promise<SealedStores> {
    const stores = new SealedStores(folder);
    await stores.#tidy();
    return stores;
  }

  private constructor(folder: StoreFolder) {
    this.#folder = folder;
  }

  /** The last machine may have stopped in the middle of a change. */
  async #tidy(): Promise<void> {
    const names = new Set(await this.#folder.list());
    for (const name of names) {
      if (name.startsWith(UNFINISHED)) await this.#folder.delete(name);
      if (name.startsWith(SEALED) && name.endsWith(INDEX)) this.#sealed.add(name.slice(SEALED.length, -INDEX.length));
    }
    for (const name of names) {
      const isSealed = name.startsWith(SEALED);
      const isOfSealed = this.#sealed.has(volumeOf(isSealed ? name.slice(SEALED.length) : name));
      if (isSealed !== isOfSealed) await this.#folder.delete(name);
    }
  }

  /**
   * Encrypts a volume with this key, or no longer without one. Nobody else may use the volume until this resolves. If it
   * is encrypted already, this has to be the same key.
   */
  async seal(volume: string, key: Uint8Array | null): Promise<void> {
    if (key) this.#keys.set(volume, key);
    if (this.#sealed.has(volume) === (key !== null)) return;
    await this.#change(volume, key !== null);
    if (key) return;
    this.#keys.delete(volume);
  }

  async #change(volume: string, toSealed: boolean): Promise<void> {
    // The index is the last one.
    const names = (await this.list()).filter((name) => volumeOf(name) === volume).toSorted((a, b) => Number(a.endsWith(INDEX)) - Number(b.endsWith(INDEX)));
    const [before, after] = toSealed ? ['', SEALED] : [SEALED, ''];
    try {
      for (const name of names) await this.#copy(name, before, after);
      for (const name of names) await this.#folder.rename(UNFINISHED + after + name, after + name);
    } catch (error) {
      for (const name of names) {
        for (const made of [UNFINISHED + after + name, after + name]) await Promise.resolve(this.#folder.delete(made)).catch(() => {});
      }
      await this.#openAgain(volume);
      throw error;
    }
    if (toSealed) this.#sealed.add(volume);
    else this.#sealed.delete(volume);
    await this.#openAgain(volume);
    for (const name of names.toReversed()) await this.#folder.delete(before + name);
  }

  async #copy(name: string, before: string, after: string): Promise<void> {
    // A browser does not open a store twice.
    this.#open.get(name)?.store.close();
    const from = await this.#openAs(before + name, 'read');
    try {
      const to = await this.#openAs(UNFINISHED + after + name, 'change');
      try {
        const size = from.size();
        to.resize(0);
        for (let at = 0; at < size; at += PIECE) {
          const piece = new Uint8Array(Math.min(size - at, PIECE));
          from.read(piece, at);
          // Stores grow ahead of time, so there can be a lot of nothing at the end.
          if (piece.some((byte) => byte !== 0)) to.write(piece, at);
          await nextTurn();
        }
        to.resize(size);
        to.flush();
      } finally {
        to.close();
      }
    } finally {
      from.close();
    }
  }

  async #openAgain(volume: string): Promise<void> {
    for (const [name, open] of this.#open) {
      if (volumeOf(name) === volume) open.store = await this.#openAs(this.#nameOf(name), open.access);
    }
  }

  #nameOf(name: string): string {
    return this.#sealed.has(volumeOf(name)) ? SEALED + name : name;
  }

  /** `name` is the one on the disk. */
  #openAs(name: string, access: Access): OpenStore | Promise<OpenStore> {
    const known = name.startsWith(UNFINISHED) ? name.slice(UNFINISHED.length) : name;
    if (!known.startsWith(SEALED)) return this.#folder.open(name, access);
    const own = known.slice(SEALED.length);
    const key = this.#keys.get(volumeOf(own));
    if (!key) throw new StoreError(EACCES, `${own} is locked`);
    const cipher = new Xts(key, Number(own.endsWith(INDEX)));
    const store = this.#folder.open(name, access);
    return store instanceof Promise ? store.then((store) => new SealedStore(store, cipher)) : new SealedStore(store, cipher);
  }

  open(name: string, access: Access): OpenStore | Promise<OpenStore> {
    if (!isOwn(name)) return this.#folder.open(name, access);
    const keep = (store: OpenStore): OpenStore => {
      const open = new Changeable(store, access, () => this.#open.get(name) === open && this.#open.delete(name));
      this.#open.set(name, open);
      return open;
    };
    const store = this.#openAs(this.#nameOf(name), access);
    return store instanceof Promise ? store.then(keep) : keep(store);
  }

  /** Also of a volume whose key is lost. The next one with this name has nothing to do with it. */
  async delete(name: string): Promise<void> {
    if (!isOwn(name)) return this.#folder.delete(name);
    await this.#folder.delete(SEALED + name);
    await this.#folder.delete(name);
    const volume = volumeOf(name);
    if (name.endsWith(INDEX) && !this.#keys.has(volume)) this.#sealed.delete(volume);
  }

  /** An encrypted store counts for its volume, under the name that everybody else knows. */
  async space(): Promise<Room> {
    const room = await this.#folder.space();
    return { ...room, stores: room.stores.map(([name, size]) => [name.startsWith(SEALED) ? name.slice(SEALED.length) : name, size]) };
  }

  async keepReserve(room: number, isDiskFull: boolean): Promise<boolean> {
    return (await this.#folder.keepReserve?.(room, isDiskFull)) ?? true;
  }

  async releaseReserve(): Promise<void> {
    await this.#folder.releaseReserve?.();
  }

  async saveAgain(): Promise<string[]> {
    return (await this.#folder.saveAgain?.()) ?? [];
  }

  rename(from: string, to: string): void | Promise<void> {
    return this.#folder.rename(this.#nameOf(from), this.#nameOf(to));
  }

  async list(): Promise<string[]> {
    const names = await this.#folder.list();
    return names.filter((name) => !name.startsWith(UNFINISHED)).map((name) => (name.startsWith(SEALED) ? name.slice(SEALED.length) : name));
  }
}

/** Only volumes whose names begin with a dot are Cauldron's own. All others have nothing to do with this. */
const isOwn = (name: string): boolean => name.startsWith('volume-.');
const volumeOf = (name: string): string => name.slice(0, name.lastIndexOf('.'));

/** An open store that can become another one, while the kernel only knows its number. */
class Changeable implements OpenStore {
  store: OpenStore;
  readonly access: Access;
  readonly #onClose: () => void;

  constructor(store: OpenStore, access: Access, onClose: () => void) {
    this.store = store;
    this.access = access;
    this.#onClose = onClose;
  }

  size = () => this.store.size();
  read = (to: Uint8Array, at: number) => this.store.read(to, at);
  write = (from: Uint8Array, at: number) => this.store.write(from, at);
  resize = (size: number) => this.store.resize(size);
  flush = () => this.store.flush();
  close = () => {
    this.#onClose();
    this.store.close();
  };
}

/**
 * On the disk, there are only whole blocks. If the last one is not full, as many bytes of zeros follow it as there are in
 * it, so the length says how long the store really is.
 *
 * A store that grows has zeros there. As nothing else is ever encrypted to a whole block of them, such a block stands for
 * zeros, too.
 */
class SealedStore implements OpenStore {
  readonly #store: OpenStore;
  readonly #cipher: Xts;

  constructor(store: OpenStore, cipher: Xts) {
    this.#store = store;
    this.#cipher = cipher;
  }

  size(): number {
    const size = this.#store.size();
    return size % BLOCK === 0 ? size : size - BLOCK;
  }

  read(to: Uint8Array, at: number): number {
    const length = Math.min(to.length, this.size() - at);
    if (length <= 0) return 0;
    const [first, last] = [down(at), up(at + length)];
    to.set(this.#blocks(first, last).subarray(at - first, at - first + length));
    return length;
  }

  #blocks(first: number, last: number): Uint8Array {
    const bytes = new Uint8Array(last - first);
    this.#store.read(bytes, first);
    const blocks = this.#cipher.decrypt(bytes, first);
    for (let at = 0; at < bytes.length; at += BLOCK) {
      if (isNothing(bytes, at)) blocks.fill(0, at, at + BLOCK);
    }
    return blocks;
  }

  write(from: Uint8Array, at: number): void {
    if (from.length === 0) return;
    const size = this.size();
    const end = at + from.length;
    const [first, last] = [down(at), up(end)];
    const blocks = new Uint8Array(last - first);
    // What is beside it in the same blocks stays.
    if (at > first && first < size) blocks.set(this.#blocks(first, first + BLOCK));
    if (end < last && last - BLOCK < size) blocks.set(this.#blocks(last - BLOCK, last), last - BLOCK - first);
    blocks.set(from, at - first);
    this.#store.write(this.#cipher.encrypt(blocks, first), first);
    if (end > size) this.#store.resize(sizeOnDisk(end));
  }

  resize(size: number): void {
    const before = this.size();
    if (size === before) return;
    if (size < before) {
      if (size % BLOCK !== 0) {
        // If it grows again, there must be zeros.
        const last = this.#blocks(down(size), up(size)).fill(0, size % BLOCK);
        this.#store.write(this.#cipher.encrypt(last, down(size)), down(size));
      }
      this.#store.resize(up(size));
    }
    this.#store.resize(sizeOnDisk(size));
  }

  flush = () => this.#store.flush();
  close = () => this.#store.close();
}

const down = (at: number) => at - (at % BLOCK);
const up = (at: number) => down(at + BLOCK - 1);
const sizeOnDisk = (size: number) => (size % BLOCK === 0 ? size : size + BLOCK);

function isNothing(bytes: Uint8Array, at: number): boolean {
  for (let i = at; i < at + BLOCK; i++) if (bytes[i] !== 0) return false;
  return true;
}
