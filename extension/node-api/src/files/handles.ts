// Files that somebody has opened, by their numbers.

import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { systemError } from '../host.ts';
import { decoded, Stats, toBuffer, type Encoding } from './types.ts';

/** Where the data goes when the file is written: one for those who wait, and one for those who do not. */
export interface Target {
  save(data: Buffer): Promise<void>;
  saveSync(data: Buffer): void;
}

/** All of a file is read at once, because the engine cannot give a part of it. */
export class FileHandle extends EventEmitter {
  readonly #file: string;
  readonly fd = nextDescriptor++;
  #data: Buffer;
  #place = 0;
  readonly #isWritable: boolean;
  readonly #target: Target;
  #hasChanged = false;

  constructor(file: string, data: Buffer, isWritable: boolean, target: Target) {
    super();
    this.#file = file;
    this.#data = data;
    this.#isWritable = isWritable;
    this.#target = target;
    handles.set(this.fd, this);
  }

  statSync(): Stats {
    return new Stats({ type: 'file', size: this.#data.length, mode: 0o644, user: 0, group: 0, modified: Date.now() });
  }

  readSync(target: Uint8Array, offset = 0, length = target.byteLength - offset, position?: number | null): number {
    const from = position ?? this.#place;
    const piece = this.#data.subarray(from, from + length);
    target.set(piece, offset);
    if (position === null || position === undefined) this.#place = from + piece.length;
    return piece.length;
  }

  readFileSync(options?: Encoding): Buffer | string {
    return decoded(this.#data, options);
  }

  /** Always at the end. */
  writeSync(data: Uint8Array | string): number {
    if (!this.#isWritable) throw systemError('EBADF', 'write', this.#file);
    const bytes = toBuffer(data);
    this.#data = Buffer.concat([this.#data, bytes]);
    this.#hasChanged = true;
    return bytes.length;
  }

  closeSync(): void {
    handles.delete(this.fd);
    if (this.#hasChanged) this.#target.saveSync(this.#data);
    this.#hasChanged = false;
  }

  async stat(): Promise<Stats> {
    return this.statSync();
  }

  async read(target: Uint8Array | { buffer: Uint8Array; offset?: number; length?: number; position?: number | null }, offset?: number, length?: number, position?: number | null): Promise<{ bytesRead: number; buffer: Uint8Array }> {
    if (!ArrayBuffer.isView(target)) return this.read(target.buffer, target.offset, target.length, target.position);
    return { bytesRead: this.readSync(target, offset, length, position), buffer: target };
  }

  async readFile(options?: Encoding): Promise<Buffer | string> {
    return this.readFileSync(options);
  }

  async write(data: Uint8Array | string): Promise<{ bytesWritten: number; buffer: unknown }> {
    return { bytesWritten: this.writeSync(data), buffer: data };
  }

  async writeFile(data: Uint8Array | string): Promise<void> {
    this.writeSync(data);
  }

  async sync(): Promise<void> {
    if (this.#hasChanged) await this.#target.save(this.#data);
    this.#hasChanged = false;
  }

  async close(): Promise<void> {
    handles.delete(this.fd);
    await this.sync();
    this.emit('close');
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** 0, 1 and 2 are the streams of the process. */
let nextDescriptor = 10;
const handles = new Map<number, FileHandle>();

export function handleOf(descriptor: number, syscall: string): FileHandle {
  const handle = handles.get(descriptor);
  if (!handle) throw systemError('EBADF', syscall);
  return handle;
}
