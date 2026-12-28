import { type Access, EIO, type OpenStore, StoreError } from './stores.ts';

interface PreparedStore {
  readonly store: OpenStore;
  readonly access: Access;
}

interface BoundStore {
  readonly store: OpenStore;
  readonly name: string;
  readonly sharedLayer: boolean;
}

interface SharedReadStore {
  readonly store: OpenStore;
  refs: number;
  closed: boolean;
}

/** Only content-addressed immutable image layer archives may share a read-only host handle. */
const isImmutableLayer = (name: string): boolean => /^layer-[0-9a-f]+\.tar$/.test(name);

/** Combines an original operation error with a subsequent cleanup error while retaining both causes. */
export function combineStoreErrors(primary: unknown, secondary: unknown): Error {
  const first = primary instanceof Error ? primary.message : String(primary);
  const second = secondary instanceof Error ? secondary.message : String(secondary);
  return new AggregateError([primary, secondary], `${first} (cleanup failed: ${second})`, { cause: primary });
}

/** Closes every store in `stores`, continuing across sibling errors and retaining all causes. */
function closeStores(stores: Iterable<OpenStore>): void {
  let combined: unknown;
  let hasError = false;
  for (const store of stores) {
    try {
      store.close();
    } catch (error) {
      combined = hasError ? combineStoreErrors(combined, error) : error;
      hasError = true;
    }
  }
  if (hasError) throw combined;
}

/**
 * Manages prepared and open host stores for `DiskWorker`.
 *
 * Read-only immutable image layers (`layer-<hex>.tar`) opened under distinct kernel store
 * numbers share one reference-counted host handle and close it at most once when the last
 * store closes. Reopening the exact same immutable layer on an already-bound store number
 * (after a partially completed multi-layer image reopen fails on a later layer) reuses the
 * existing binding without incrementing the reference count. Writable (`change`) stores and
 * non-layer read-only stores remain exclusive to one open and reject duplicate store numbers.
 */
export class DiskStores {
  readonly #stores = new Map<number, BoundStore>();
  readonly #ready = new Map<string, PreparedStore>();
  readonly #readOnly = new Map<string, SharedReadStore>();

  get size(): number {
    return this.#stores.size;
  }

  get(number: number): OpenStore {
    const entry = this.#stores.get(number);
    if (!entry) throw new Error(`Store ${number} is not open`);
    return entry.store;
  }

  *values(): IterableIterator<OpenStore> {
    for (const entry of this.#stores.values()) yield entry.store;
  }

  /** Returns true when `name` is already ready for `access` without starting another host open. */
  isPrepared(name: string, access: Access): boolean {
    if (access === 'read' && isImmutableLayer(name) && this.#readOnly.has(name)) return true;
    const prepared = this.#ready.get(name);
    if (!prepared) return false;
    if (prepared.access !== access) {
      throw new Error(`${name} was prepared for ${prepared.access}, not ${access}`);
    }
    return true;
  }

  /** Records a freshly opened host store as ready for the kernel's next `open`. */
  markPrepared(name: string, access: Access, store: OpenStore): void {
    const existing = this.#ready.get(name);
    if (existing) {
      const mismatch =
        existing.access !== access ? new Error(`${name} was prepared for ${existing.access}, not ${access}`) : null;
      try {
        store.close();
      } catch (cleanupError) {
        throw mismatch ? combineStoreErrors(mismatch, cleanupError) : cleanupError;
      }
      if (mismatch) throw mismatch;
      return;
    }
    this.#ready.set(name, { store, access });
  }

  /** Binds a prepared store to kernel store `number` and returns its byte length. */
  open(number: number, name: string, access: Access): number {
    const existing = this.#stores.get(number);
    if (existing) {
      if (existing.sharedLayer && access === 'read' && existing.name === name) {
        return existing.store.size();
      }
      throw new Error(`Store ${number} is already open`);
    }
    if (access === 'read' && isImmutableLayer(name)) {
      let shared = this.#readOnly.get(name);
      let newlyCreated = false;
      if (shared) {
        shared.refs++;
      } else {
        const prepared = this.#ready.get(name);
        if (!prepared || prepared.access !== 'read') {
          throw new Error(`${name} was not prepared`);
        }
        this.#ready.delete(name);
        shared = { store: prepared.store, refs: 1, closed: false };
        this.#readOnly.set(name, shared);
        newlyCreated = true;
      }
      let size: number;
      try {
        size = shared.store.size();
      } catch (error) {
        shared.refs--;
        if (shared.refs === 0) {
          if (this.#readOnly.get(name) === shared) this.#readOnly.delete(name);
          if (newlyCreated && !shared.closed) {
            shared.closed = true;
            try {
              shared.store.close();
            } catch (cleanupError) {
              throw combineStoreErrors(error, cleanupError);
            }
          }
        }
        throw error;
      }
      const entry = shared;
      let closed = false;
      const view: OpenStore = {
        size: () => entry.store.size(),
        read: (to, at) => entry.store.read(to, at),
        write: () => {
          throw new StoreError(EIO, `${name} is read-only`);
        },
        resize: () => {
          throw new StoreError(EIO, `${name} is read-only`);
        },
        flush: () => {
          throw new StoreError(EIO, `${name} is read-only`);
        },
        close: () => {
          if (closed) return;
          closed = true;
          entry.refs--;
          if (entry.refs === 0) {
            if (this.#readOnly.get(name) === entry) this.#readOnly.delete(name);
            if (!entry.closed) {
              entry.closed = true;
              entry.store.close();
            }
          }
        },
      };
      this.#stores.set(number, { store: view, name, sharedLayer: true });
      return size;
    }

    if (this.#readOnly.has(name)) {
      throw new Error(`${name} is already open read-only`);
    }
    const prepared = this.#ready.get(name);
    if (!prepared || prepared.access !== access) {
      throw new Error(`${name} was not prepared`);
    }
    const size = prepared.store.size();
    this.#ready.delete(name);
    this.#stores.set(number, { store: prepared.store, name, sharedLayer: false });
    return size;
  }

  close(number: number): void {
    const entry = this.#stores.get(number);
    if (!entry) throw new Error(`Store ${number} is not open`);
    this.#stores.delete(number);
    entry.store.close();
  }

  /** Closes all unclaimed prepared stores after an operation finishes or fails. */
  discardPrepared(): void {
    const prepared = [...this.#ready.values()].map(({ store }) => store);
    this.#ready.clear();
    closeStores(prepared);
  }

  /** Closes every open kernel store and underlying shared read-only handle at most once. */
  closeAll(): void {
    const open = [...this.#stores.values()].map(({ store }) => store);
    this.#stores.clear();
    this.#readOnly.clear();
    closeStores(open);
  }
}
