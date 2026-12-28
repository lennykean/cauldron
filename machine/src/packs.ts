// Packs: translated code on disk, so that the next visit begins with what this one has translated.
//
// A pack is a module from the translator, as a file. Its name says which code it is for, as `nameOf` in
// translations.ts does, and begins with the layer that the code comes from. So all packs for the files of
// an image are easy to find, before a container starts. The code of a file can have several packs, because
// programs reach new parts of it later.
//
// A module is only right for the build of the translator that has made it: it knows where the emulator
// keeps the registers, for example. So each build has a folder of its own.
//
// Only this code may write packs. One from anywhere else could do to every container what a program can
// only do to its own.

import { openPackFolder } from '#packs';
import { isLeft, type SharedRoom } from './shared-room.ts';
import type { FileCode, Translation } from './translations.ts';

/** A pack in a folder. */
export interface PackFile {
  name: string;
  bytes: number;
  /** When it was made or brought for an image the last time, in milliseconds since 1970. */
  used: number;
}

/** The packs for one build of the translator. */
export interface PackFolder {
  list(): Promise<PackFile[]>;
  /** Compiles a pack. */
  load(name: string): Promise<WebAssembly.Module>;
  /** Returns false if another machine has written one with this name before. That one stays. */
  save(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean>;
  /** For the next `list`: these are in use now. */
  markUsed(names: string[]): Promise<void>;
  /** It is no error if there is none. */
  delete(name: string): Promise<void>;
}

/** Opens the folder for a build. `place` says where, if not where all machines have it. The folders of old builds go. */
export type OpenPackFolder = (build: string, place?: string) => Promise<PackFolder>;

/** What was in a pack. */
export interface Pack {
  file: Omit<FileCode, 'path'>;
  translation: Omit<Translation, 'name'>;
  /** All addresses that programs had reached when it was made. */
  seen: Uint32Array<ArrayBuffer>;
}

/** Changes when packs get another form. */
const VERSION = 1;

/** In bytes. */
const LIMITS = {
  /** How much to bring for an image. That is a third of what the translations of a machine may need. */
  image: 48 << 20,
  /** How much to keep on disk. */
  disk: 256 << 20,
};

/** If less is left, everything else needs it more: nothing is kept then, and the kernel's thread has all packs deleted. */
export const ROOM_FOR_PACKS = 1e9;

const SEEN = 'seen';

export class Packs {
  readonly #folder: PackFolder;
  readonly #files: Map<string, PackFile>;
  readonly #room: SharedRoom | undefined;
  readonly #limits: typeof LIMITS;

  private constructor(folder: PackFolder, files: PackFile[], room: SharedRoom | undefined, limits: typeof LIMITS) {
    this.#room = room;
    this.#limits = limits;
    this.#folder = folder;
    this.#files = new Map(files.map((file) => [file.name, file]));
  }

  /** `translator` is the wasm file. A pack can be used if the same one would make it now. */
  static async open(translator: Uint8Array<ArrayBuffer>, place?: string, room?: SharedRoom, limits = LIMITS): Promise<Packs> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', translator));
    const folder = await openPackFolder(`${VERSION}-${toHex(digest.subarray(0, 8))}`, place);
    return new Packs(folder, await folder.list(), room, limits);
  }

  /** How many bytes all of them have. */
  get size(): number {
    return this.#files.values().reduce((sum, { bytes }) => sum + bytes, 0);
  }

  /** Brings the packs for the files of some layers, those first that were used last, but not those in `known`. */
  async load(layers: string[], known: ReadonlySet<string>, onPack: (pack: Pack) => void): Promise<void> {
    const parts = new Set(layers.map(partOfLayer));
    let room = this.#limits.image;
    const files = [...this.#files.values()]
      .filter(({ name }) => parts.has(name.split('-', 1)[0]))
      .sort((a, b) => b.used - a.used)
      .filter(({ bytes }) => {
        if (bytes > room) return false;
        room -= bytes;
        return true;
      });
    const now = Date.now();
    for (const file of files) file.used = now;
    // Without this, they only go earlier than they should.
    if (files.length) void this.#folder.markUsed(files.map(({ name }) => name)).catch(() => {});
    await Promise.all(files.filter(({ name }) => !known.has(name)).map(async (file) => {
      try {
        onPack(await this.#read(file));
      } catch {
        // It is broken, or gone. The next translation takes its place.
        await this.#delete(file);
      }
    }));
  }

  /**
   * Keeps a module for the next visit, and compiles it. Programs should use this one: what the browser makes of
   * a pack while they run stays with the pack.
   */
  async keep(code: FileCode, bytes: Uint8Array<ArrayBuffer>, seen: Uint32Array): Promise<{ module: WebAssembly.Module; pack: string }> {
    const start = nameOfPack(code);
    let number = 0;
    while (this.#files.has(`${start}-${number}`)) number++;
    const pack = `${start}-${number}`;
    if (this.#room && !isLeft(this.#room, ROOM_FOR_PACKS)) return { module: new WebAssembly.Module(bytes), pack };
    const contents = withSection(bytes, SEEN, seen);
    this.#files.set(pack, { name: pack, bytes: contents.length, used: Date.now() });
    try {
      const isKept = await this.#folder.save(pack, contents);
      void this.#makeRoom().catch(() => {});
      if (isKept) return { module: await this.#folder.load(pack), pack };
    } catch {
      // There is no room on the disk. The next visit begins without it.
    }
    return { module: new WebAssembly.Module(bytes), pack };
  }

  /** Deletes all of them. Programs go on with what they have, and new translations are kept again. */
  async clear(): Promise<void> {
    await Promise.all([...this.#files.values()].map((file) => this.#delete(file)));
  }

  async #read({ name, bytes }: PackFile): Promise<Pack> {
    const module = await this.#folder.load(name);
    const [regions, seen] = ['regions', SEEN].map((section) => new Uint32Array(WebAssembly.Module.customSections(module, section)[0]));
    return { file: readName(name), translation: { module, regions, bytes, pack: name }, seen };
  }

  /** What nobody has used for the longest time goes first. */
  async #makeRoom(): Promise<void> {
    const files = [...this.#files.values()].sort((a, b) => a.used - b.used);
    let used = files.reduce((sum, { bytes }) => sum + bytes, 0);
    for (const file of files) {
      if (used <= this.#limits.disk) break;
      used -= file.bytes;
      await this.#delete(file);
    }
  }

  async #delete({ name }: PackFile): Promise<void> {
    this.#files.delete(name);
    await this.#folder.delete(name);
  }
}

// --- Names -------------------------------------------------------------------------------

const toHex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * The part of a layer's digest that is in the identity of its files: the first 24 bytes. The highest bit
 * of the first number is always set there, and numbers begin with their lowest byte.
 */
function partOfLayer(digest: string): string {
  const [MARKED, LENGTH] = [14, 48];
  const marked = (parseInt(digest[MARKED], 16) | 8).toString(16);
  return digest.slice(0, MARKED) + marked + digest.slice(MARKED + 1, LENGTH);
}

/** The layer and everything else that the code depends on, without the number of the pack. */
function nameOfPack({ machine, identity, start, length, offset, memoryMode }: FileCode): string {
  const numbers = identity.split(',').map(BigInt);
  const layer = toHex(new Uint8Array(BigUint64Array.from(numbers.slice(0, 3)).buffer));
  return [layer, ...[numbers[3], machine, start, length, offset, memoryMode].map((value) => value.toString(16))].join('-');
}

function readName(name: string): Pack['file'] {
  const [layer, position, ...rest] = name.split('-');
  const bytes = Uint8Array.from({ length: 24 }, (_, index) => parseInt(layer.slice(2 * index, 2 * index + 2), 16));
  const [machine, start, length, offset, memoryMode] = rest.map((value) => parseInt(value, 16));
  const identity = [...new BigUint64Array(bytes.buffer), BigInt(`0x${position}`)].join();
  return { machine, identity, start, length, offset, memoryMode };
}

// --- Modules -----------------------------------------------------------------------------

/** Adds a custom section to the end of a module, where the browser ignores it. */
function withSection(module: Uint8Array, name: string, content: Uint32Array): Uint8Array<ArrayBuffer> {
  const label = new TextEncoder().encode(name);
  const start = [...leb(label.length), ...label];
  const header = [0, ...leb(start.length + content.byteLength), ...start];
  const bytes = new Uint8Array(module.length + header.length + content.byteLength);
  bytes.set(module);
  bytes.set(header, module.length);
  bytes.set(new Uint8Array(content.buffer, content.byteOffset, content.byteLength), module.length + header.length);
  return bytes;
}

/** A number as wasm has it. */
function leb(value: number): number[] {
  const bytes: number[] = [];
  for (; value > 0x7f; value >>>= 7) bytes.push((value & 0x7f) | 0x80);
  return [...bytes, value];
}
