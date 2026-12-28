// One end of a connection whose other end is a program: two streams on top of functions
// of the kernel. KernelGossamer creates them.
//
// Data stays in the kernel until somebody reads it. So a slow reader holds up the
// program, as full buffers do with TCP, and nothing piles up here.

import { formatAddress, parseAddress } from './addresses.ts';
import { type Duplex, type Endpoint, type LocalConnection, NetworkError } from './gossamer.ts';
import type { Kernel } from './kernel.ts';

/** What `gossamer_peek` returns. */
const DATA = 1;
const END = 2;
const BROKEN = 3;

/** The most to copy at once. The program can already read the first part while the next one is copied. */
const MAX_PART = 256 * 1024;

/** An IPv4 address in 16 bytes begins like this. */
const MAPPED = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255];

/** The structure in the kernel's memory that comes with the results of `gossamer_next` and others. */
export class Details {
  readonly #kernel: Kernel;
  readonly #address: number;

  constructor(kernel: Kernel) {
    this.#kernel = kernel;
    this.#address = kernel.host.gossamer_details();
  }

  #word(at: number): number {
    return this.#kernel.view(this.#address + at, 4).getUint32(0, true);
  }

  get number(): number {
    return this.#word(0);
  }

  set number(value: number) {
    this.#kernel.view(this.#address, 4).setUint32(0, value, true);
  }

  get container(): number {
    return this.#word(4);
  }

  get listener(): number {
    return this.#word(8);
  }

  get length(): number {
    return this.#word(16);
  }

  get program(): LocalConnection['program'] {
    return { pid: this.#word(20) | 0, uid: this.#word(24), gid: this.#word(28) };
  }

  get from(): Endpoint {
    return this.#endpoint(32);
  }

  set from(endpoint: Endpoint) {
    this.#setEndpoint(32, endpoint);
  }

  get to(): Endpoint {
    return this.#endpoint(50);
  }

  set to(endpoint: Endpoint) {
    this.#setEndpoint(50, endpoint);
  }

  /** A copy of the data. */
  copyData(): Uint8Array<ArrayBuffer> {
    return this.#kernel.bytes(this.#word(12), this.length).slice() as Uint8Array<ArrayBuffer>;
  }

  #endpoint(at: number): Endpoint {
    return readEndpoint(this.#kernel, this.#address + at);
  }

  #setEndpoint(at: number, { address, port }: Endpoint): void {
    const bytes = parseAddress(address);
    if (!bytes) throw new NetworkError('EINVAL', `${address} is not an address`);
    this.#kernel.bytes(this.#address + at, 16).set(bytes.length === 4 ? [...MAPPED, ...bytes] : bytes);
    this.#kernel.view(this.#address + at + 16, 2).setUint16(0, port, true);
  }
}

/** Reads an address of 16 bytes and the port behind it. */
export function readEndpoint(kernel: Kernel, address: number): Endpoint {
  const bytes = kernel.bytes(address, 16).slice();
  const isV4 = MAPPED.every((byte, index) => bytes[index] === byte);
  return {
    address: formatAddress(isV4 ? bytes.subarray(12) : bytes),
    port: kernel.view(address + 16, 2).getUint16(0, true),
  };
}

export class End implements Duplex {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly closed: Promise<void>;
  readonly #kernel: Kernel;
  readonly #details: Details;
  /** Once this end is closed, the number can belong to another one. */
  readonly #number: number;
  readonly #onClose: () => void;
  readonly #over = Promise.withResolvers<void>();
  #output!: ReadableStreamDefaultController<Uint8Array>;
  #input!: WritableStreamDefaultController;
  #isOpen = true;
  /** Whether the program can still send, and whether this end can. */
  #isReading = true;
  #isWriting = true;
  /** Somebody waits for data. */
  #isWanted = false;
  /** Nobody wants the data any more. */
  #isDiscarding = false;
  /** Set while a writer waits for room. */
  #news: PromiseWithResolvers<void> | null = null;

  constructor(kernel: Kernel, details: Details, number: number, onClose: () => void) {
    this.#kernel = kernel;
    this.#details = details;
    this.#number = number;
    this.#onClose = onClose;
    this.closed = this.#over.promise;
    this.readable = new ReadableStream(
      {
        start: (controller) => void (this.#output = controller),
        pull: () => {
          this.#isWanted = true;
          this.look();
        },
        cancel: () => {
          this.#isDiscarding = true;
          this.look();
        },
      },
      { highWaterMark: 0 },
    );
    this.writable = new WritableStream(
      {
        start: (controller) => void (this.#input = controller),
        write: (chunk) => this.#write(chunk),
        close: () => this.#endWriting(),
        abort: () => this.reset(),
      },
      { highWaterMark: MAX_PART, size: (chunk) => chunk.length },
    );
  }

  /** Finds out what has changed. Called when the kernel says that something did. */
  look(): void {
    this.#news?.resolve();
    this.#news = null;
    while (this.#isOpen && this.#isReading) {
      const found = this.#kernel.host.gossamer_peek(this.#number);
      if (found === DATA) {
        if (!this.#isWanted && !this.#isDiscarding) return;
        this.#take();
      } else if (found === END) {
        this.#isReading = false;
        if (!this.#isDiscarding) this.#output.close();
        this.#closeIfOver();
      } else {
        if (found === BROKEN) this.reset();
        return;
      }
    }
  }

  #take(): void {
    const { length } = this.#details;
    const data = this.#isDiscarding ? null : this.#details.copyData();
    this.#kernel.host.gossamer_take(this.#number, length);
    if (!data) return;
    this.#isWanted = false;
    this.#output.enqueue(data);
  }

  async #write(chunk: Uint8Array): Promise<void> {
    const { host } = this.#kernel;
    for (let at = 0; at < chunk.length; ) {
      const room = this.#isOpen ? host.gossamer_room(this.#number) : -1;
      if (room === 0) {
        this.#news ??= Promise.withResolvers();
        await this.#news.promise;
        continue;
      }
      const part = chunk.subarray(at, at + Math.min(Math.max(room, 0), MAX_PART));
      const address = part.length ? host.gossamer_packet(part.length) : 0;
      if (!address) {
        // The program has closed its end, or the kernel has no memory left.
        this.reset();
        throw new NetworkError('ECONNRESET');
      }
      this.#kernel.bytes(address, part.length).set(part);
      host.gossamer_send(this.#number);
      at += part.length;
    }
  }

  #endWriting(): void {
    if (!this.#isOpen) return;
    this.#isWriting = false;
    this.#kernel.host.gossamer_end(this.#number);
    this.#closeIfOver();
  }

  #closeIfOver(): void {
    if (!this.#isReading && !this.#isWriting) this.#close(false);
  }

  /** An own property, so that a copy of this object has it too. */
  readonly reset = (): void => {
    if (!this.#isOpen) return;
    this.#break();
    this.#close(true);
  };

  /** The machine went back to another moment, and the kernel does not know this end any more. */
  lose(): void {
    if (!this.#isOpen) return;
    this.#break();
    this.#finish();
  }

  #break(): void {
    const error = new NetworkError('ECONNRESET');
    if (this.#isReading && !this.#isDiscarding) this.#output.error(error);
    if (this.#isWriting) this.#input.error(error);
  }

  #close(abort: boolean): void {
    this.#isOpen = false;
    this.#kernel.host.gossamer_close(this.#number, abort ? 1 : 0);
    this.#finish();
  }

  #finish(): void {
    this.#isOpen = false;
    this.#onClose();
    this.#over.resolve();
    this.#news?.resolve();
  }
}
