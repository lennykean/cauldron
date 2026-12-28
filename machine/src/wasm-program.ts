// Programs that are wasm themselves: the test programs and BusyBox for wosix. They
// run without the emulator, and call the kernel through `wosix_1`.

import { PAGE, type Kernel, MAX_PROCESS_PAGES } from './kernel.ts';

/** A compiled program, and how much memory it wants at first. */
export interface WasmProgram {
  module: WebAssembly.Module;
  pages: number;
}

/** How much to read from the kernel at once. */
const BUFFER_SIZE = 65_536;

/** A file can have holes and be much larger than the disk, but nobody can compile such a program. */
const MAX_PROGRAM_SIZE = 512 << 20;

/** Reads the whole program file. */
export function readProgram(kernel: Kernel, file: number): Uint8Array<ArrayBuffer> {
  return kernel.with(BUFFER_SIZE, (buffer) => {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const count = kernel.check(kernel.host.read_file(file, size, buffer, BUFFER_SIZE), 'The program file');
      if (!count) break;
      parts.push(kernel.bytes(buffer, count).slice());
      size += count;
      if (size > MAX_PROGRAM_SIZE) throw new Error('its file is too large');
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length;
    }
    return bytes;
  });
}

/** Reads numbers and names from a file that a stranger may have made. */
class Reader {
  readonly bytes: Uint8Array;
  at = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get isAtEnd(): boolean {
    return this.at >= this.bytes.length;
  }

  byte(): number {
    // Without this, a number that begins at the end would never end.
    if (this.isAtEnd) throw new Error('it ends in the middle of something');
    return this.bytes[this.at++];
  }

  number(): number {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = this.byte();
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
  }

  take(length: number): Uint8Array {
    if (length > this.bytes.length - this.at) throw new Error('it ends in the middle of something');
    return this.bytes.subarray(this.at, (this.at += length));
  }

  skipLimits(): void {
    const flags = this.byte();
    this.number();
    if (flags & 1) this.number();
  }
}

const IMPORTS = 2;
const EXPORTS = 7;
const START = 8;

/** Under this name, a program exports its start function, if it has one. */
export const START_FUNCTION = 'cauldron.start';

/**
 * Compiles a program. This changes two things, and the code stays the same:
 *
 * - All memories of processes are shared, with the same maximum. Most programs ask for one that is not.
 * - A start function would run while the instance is created, and the kernel cannot stop a program that
 *   has not begun yet. So it becomes a function that the program exports.
 */
export function compileProgram(bytes: Uint8Array<ArrayBuffer>): WasmProgram {
  const file = new Reader(bytes);
  const header = file.take(8);
  const sections: { id: number; content: ArrayLike<number> }[] = [];
  let pages: number | undefined;
  let start: number | undefined;
  while (!file.isAtEnd) {
    const id = file.byte();
    const content = file.take(file.number());
    if (id === START) {
      start = new Reader(content).number();
    } else if (id === IMPORTS && pages === undefined) {
      const imports = shareMemory(content);
      pages = imports.pages;
      sections.push({ id, content: imports.content });
    } else {
      sections.push({ id, content });
    }
  }
  if (pages === undefined) throw new Error('it does not import its memory (env.memory)');
  if (start !== undefined) {
    const exports = sections.find(({ id }) => id === EXPORTS);
    if (!exports) throw new Error('it exports nothing');
    exports.content = addExport(exports.content as Uint8Array, START_FUNCTION, start);
  }
  const parts = sections.flatMap(({ id, content }) => [[id, ...leb(content.length)], content]);
  return { module: new WebAssembly.Module(join(header, ...parts)), pages };
}

/** Changes the type of the memory among the imports. Returns how many pages it wants at first. */
function shareMemory(content: Uint8Array): { content: ArrayLike<number>; pages: number | undefined } {
  const reader = new Reader(content);
  for (let left = reader.number(); left > 0; left--) {
    reader.take(reader.number());
    reader.take(reader.number());
    const kind = reader.byte();
    if (kind === 0) {
      reader.number();
    } else if (kind === 1) {
      reader.byte();
      reader.skipLimits();
    } else if (kind === 2) {
      const limits = reader.at;
      reader.byte();
      const pages = reader.number();
      reader.at = limits;
      reader.skipLimits();
      const type = [3, ...leb(pages), ...leb(MAX_PROCESS_PAGES)];
      return { content: join(content.subarray(0, limits), type, content.subarray(reader.at)), pages };
    } else if (kind === 3) {
      reader.take(2);
    } else {
      throw new Error('it imports something unknown');
    }
  }
  return { content, pages: undefined };
}

function addExport(content: Uint8Array, name: string, index: number): Uint8Array {
  const reader = new Reader(content);
  const count = reader.number();
  return join(leb(count + 1), content.subarray(reader.at), leb(name.length), new TextEncoder().encode(name), [0], leb(index));
}

function leb(value: number): number[] {
  const bytes: number[] = [];
  for (; value > 0x7f; value >>>= 7) bytes.push((value & 0x7f) | 0x80);
  bytes.push(value);
  return bytes;
}

function join(...parts: ArrayLike<number>[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

/** How large the memory has to be when the program starts, in bytes. */
export const initialSize = ({ pages }: WasmProgram): number => pages * PAGE;
