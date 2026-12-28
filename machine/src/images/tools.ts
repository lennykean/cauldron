// The other side of images/crates/web, which unpacks and merges layers. The comment
// at the top of its lib.rs says how the two talk to each other.

import type { Compression } from './catalog.ts';
import type { Hasher } from './host.ts';
import { ImageError } from '../types.ts';

interface Exports {
  memory: WebAssembly.Memory;
  room(size: number): number;
  result(): number;
  result_size(): number;
  hasher_new(): number;
  hasher_add(hasher: number, address: number, size: number): void;
  hasher_finish(hasher: number): number;
  unpacker_new(verify: number): number;
  unpacker_room(unpacker: number, size: number): number;
  unpacker_next(unpacker: number, last: number): number;
  unpacker_piece(unpacker: number): number;
  unpacker_compression(unpacker: number): number;
  unpacker_finish(unpacker: number): number;
  unpacker_drop(unpacker: number): void;
  merger_new(): number;
  merger_add(merger: number): number;
  merger_finish(merger: number): number;
  merger_drop(merger: number): void;
}

export class Tools {
  readonly #wasm: Exports;

  constructor(module: WebAssembly.Module) {
    this.#wasm = new WebAssembly.Instance(module).exports as unknown as Exports;
  }

  hasher(): Hasher {
    const wasm = this.#wasm;
    const hasher = wasm.hasher_new();
    return {
      add: (data) => {
        // A piece from an unpacker is in this memory already.
        const isHere = data.buffer === wasm.memory.buffer;
        wasm.hasher_add(hasher, isHere ? data.byteOffset : this.#give(data), data.length);
      },
      finish: () => this.#take(wasm.hasher_finish(hasher)).toHex(),
    };
  }

  /** `verify` is for layers whose digest nobody knows. It compares the checksums of the compression. */
  unpacker(verify: boolean): Unpacker {
    const wasm = this.#wasm;
    const unpacker = wasm.unpacker_new(Number(verify));
    let isOver = false;
    return {
      add: (data) => this.#bytes(wasm.unpacker_room(unpacker, data.length), data.length).set(data),
      next: (last) => {
        const size = this.#check(wasm.unpacker_next(unpacker, Number(last)));
        return size > 0 ? this.#bytes(wasm.unpacker_piece(unpacker), size) : null;
      },
      compression: () => (['none', 'gzip', 'zstd'] as const)[wasm.unpacker_compression(unpacker)],
      finish: (digest) => {
        this.#give(Uint8Array.fromHex(digest));
        isOver = true;
        return this.#take(wasm.unpacker_finish(unpacker));
      },
      close: () => {
        if (!isOver) wasm.unpacker_drop(unpacker);
        isOver = true;
      },
    };
  }

  /** Combines the indexes of layers. The lowest one comes first. */
  merge(indexes: Uint8Array[]): Uint8Array {
    const wasm = this.#wasm;
    const merger = wasm.merger_new();
    try {
      for (const index of indexes) {
        this.#give(index);
        this.#check(wasm.merger_add(merger));
      }
    } catch (error) {
      wasm.merger_drop(merger);
      throw error;
    }
    return this.#take(wasm.merger_finish(merger));
  }

  /** The memory can grow in every call, and then all views on it become useless. */
  #bytes(address: number, size: number): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.#wasm.memory.buffer as ArrayBuffer, address >>> 0, size);
  }

  /** Copies the data into the memory, and returns its address. */
  #give(data: Uint8Array): number {
    const address = this.#wasm.room(data.length);
    this.#bytes(address, data.length).set(data);
    return address;
  }

  #check(size: number): number {
    if (size >= 0) return size;
    const reason = new TextDecoder().decode(this.#bytes(this.#wasm.result(), this.#wasm.result_size()));
    throw new ImageError('failed', `failed to register layer: ${reason}`);
  }

  #take(size: number): Uint8Array<ArrayBuffer> {
    this.#check(size);
    return this.#bytes(this.#wasm.result(), size).slice();
  }
}

/** Takes a layer apart while it arrives. */
export interface Unpacker {
  /** The next bytes of the layer, as it was downloaded. */
  add(data: Uint8Array): void;
  /**
   * The next piece of the layer's tar archive, or null if it needs more of the layer first. It can
   * only be used until the next call of anything here. `last` means that nothing else will come.
   */
  next(last: boolean): Uint8Array<ArrayBuffer> | null;
  /** Known as soon as there was a piece. */
  compression(): Compression;
  /** Returns the index of the layer's files. `digest` is that of the archive. */
  finish(digest: string): Uint8Array;
  close(): void;
}
