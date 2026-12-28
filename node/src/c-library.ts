// A C library that was compiled to WebAssembly, see native/build.sh. It has a memory of its own, and imports at most
// functions of ours. So all that it can do is to compute.

import { Instance, Module } from './natives.ts';
import { encode, Encoding } from './text.ts';

type Run = (...numbers: number[]) => number;

export class Library<Name extends string> {
  readonly run: Record<Name | 'malloc' | 'free', Run>;
  readonly #memory: WebAssembly.Memory;
  #bytes: Uint8Array;
  #words: Uint32Array;

  /** `code` is the module as base64. Only a program that needs it pays for it. */
  constructor(code: string, imports?: WebAssembly.Imports) {
    const { exports } = new Instance(new Module(encode(code, Encoding.Base64)), imports);
    this.run = exports as typeof this.run;
    this.#memory = exports.memory as WebAssembly.Memory;
    this.#bytes = new Uint8Array(this.#memory.buffer);
    this.#words = new Uint32Array(this.#memory.buffer);
  }

  /** Its memory. It is another one after it has grown, so nobody may keep this. */
  get bytes(): Uint8Array {
    if (!this.#bytes.length) this.#bytes = new Uint8Array(this.#memory.buffer);
    return this.#bytes;
  }

  get words(): Uint32Array {
    if (!this.#words.length) this.#words = new Uint32Array(this.#memory.buffer);
    return this.#words;
  }

  allocate(size: number): number {
    const address = this.run.malloc(size) >>> 0;
    if (!address) throw new RangeError('Array buffer allocation failed');
    return address;
  }

  /** Copies bytes into a block of their own, which has to be freed. */
  keep(data: Uint8Array): number {
    const address = this.allocate(data.length);
    this.bytes.set(data, address);
    return address;
  }

  /** A text that ends with a zero. */
  textAt(address: number): string {
    const { bytes } = this;
    let text = '';
    for (let at = address; bytes[at]; at++) text += String.fromCharCode(bytes[at]!);
    return text;
  }
}
