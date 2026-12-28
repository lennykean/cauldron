// What all streams of bytes have in common that `lib/` gets from C++: `StreamBase` in Node. Some are on an open file, see
// handles.ts. Others are on top of another stream, see tls_wrap.ts.

import { AsyncWrap } from './async.ts';
import { HandleWrap } from './handle.ts';
import { whenReady } from './loop.ts';
import { callBack } from './requests.ts';
import { bytesOf, encode, Encoding, parseEncoding } from './text.ts';

export const EOF = -4095;

/** What JavaScript finds out about the last call, see src/stream_base.h. */
const State = { ReadOrError: 0, Offset: 1, Written: 2, WasAsync: 3, Error: 4 } as const;
export const streamState = new Int32Array(5);

export class WriteWrap extends AsyncWrap {
  oncomplete: unknown = null;
  callback: unknown = null;
  handle: unknown = null;
  async = false;
  bytes = 0;
  buffer: unknown = null;
  writeStatus: number | null = null;
  declare error?: string;

  constructor() {
    super('WRITEWRAP');
  }
}

export class ShutdownWrap extends AsyncWrap {
  oncomplete: unknown = null;
  callback: unknown = null;
  handle: unknown = null;

  constructor() {
    super('SHUTDOWNWRAP');
  }
}

/** Called once with 0 or minus an error, and maybe with more about it. */
export type Done = (status: number, problem?: string) => void;

/** Who gets what a stream reads instead of JavaScript: the parser for HTTP, or TLS. The bytes are only there during the call. */
export interface Listener {
  onRead(data: Uint8Array): void;
  /** The end, or minus an error. Without this, JavaScript hears about it. */
  onEnd?(status: number): void;
  /** Where a connection to an address leads instead. */
  leadElsewhere?(address: string, port: number): [address: string, port: number];
}

// Streams on top of each other use these. The public object that programs find as `_handle` has no trace of them.
export let divert: (stream: StreamBase, listener: Listener | undefined) => void;
/** Returns minus an error, 0 if all is written, or 1 if `done` tells later. */
export let writeTo: (stream: StreamBase, data: Uint8Array, done: Done) => number;
/** Says that nothing more will be written. Returns minus an error, or 0 if `done` tells later. */
export let shutDown: (stream: StreamBase, done: Done) => number;
export let isClosing: (stream: StreamBase) => boolean;

export abstract class StreamBase extends HandleWrap {
  static {
    divert = (stream, listener) => { stream.#listener = listener; };
    writeTo = (stream, data, done) => stream.accept(data, done);
    shutDown = (stream, done) => stream.finish(done);
    isClosing = (stream) => stream.isEnding;
  }

  #listener: Listener | undefined;
  #bytesRead = 0;
  #bytesWritten = 0;
  #userBuffer: Uint8Array | undefined;
  declare onread: unknown;
  declare reading: boolean;
  isStreamBase = true;

  abstract get fd(): number;
  abstract readStart(): number;
  abstract readStop(): number;
  /** The same as `writeTo` and `shutDown`. */
  protected abstract accept(data: Uint8Array, done: Done): number;
  protected abstract finish(done: Done): number;
  protected get isEnding(): boolean {
    return !this.isOpen;
  }

  get bytesRead(): number {
    return this.#bytesRead;
  }

  get bytesWritten(): number {
    return this.#bytesWritten;
  }

  get _externalStream(): object {
    return this;
  }

  // --- Reading ------------------------------------------------------------------------------------------

  useUserBuffer(buffer: ArrayBufferView): void {
    this.#userBuffer = bytesOf(buffer);
  }

  /** Whether something else than JavaScript listens. */
  protected get isDiverted(): boolean {
    return this.#listener !== undefined;
  }

  protected placeFor(address: string, port: number): [address: string, port: number] {
    return this.#listener?.leadElsewhere?.(address, port) ?? [address, port];
  }

  /** How much JavaScript can take at a time, if it wants everything in a place of its own. */
  protected get mostAtOnce(): number {
    return this.#userBuffer && !this.#listener ? this.#userBuffer.length : Infinity;
  }

  /** Gives away what has been read, not more than `mostAtOnce`. */
  protected deliver(data: Uint8Array): void {
    this.#bytesRead += data.length;
    if (this.#listener) return this.#listener.onRead(data);
    if (!this.#userBuffer) return void this.#tell(data.length, data.slice().buffer as ArrayBuffer);
    this.#userBuffer.set(data);
    const next = this.#tell(data.length);
    if (next instanceof Uint8Array) this.#userBuffer = next;
  }

  protected deliverEnd(status: number): void {
    if (this.#listener?.onEnd) this.#listener.onEnd(status);
    else this.#tell(status);
  }

  #tell(count: number, buffer?: ArrayBuffer): unknown {
    streamState[State.ReadOrError] = count;
    streamState[State.Offset] = 0;
    return callBack(this as any, 'onread', buffer);
  }

  // --- Writing --------------------------------------------------------------------------------------------

  /** Returns 0, minus an error, or the request that will be done later. */
  #write(given: WriteWrap | null, data: Uint8Array): number | WriteWrap {
    let request = given;
    let early: { status: number; problem?: string } | undefined;
    let hasReturned = false;
    const settle = (status: number, problem?: string) => {
      if (problem !== undefined) request!.error = problem;
      callBack(request as any, 'oncomplete', status, this, undefined);
    };
    this.#bytesWritten += data.length;
    const result = this.accept(data, (status, problem) => {
      if (hasReturned) settle(status, problem);
      else early = { status, problem };
    });
    hasReturned = true;
    streamState[State.Written] = data.length;
    streamState[State.WasAsync] = result > 0 ? 1 : 0;
    streamState[State.Error] = Math.min(result, 0);
    if (result <= 0 && !early?.problem) return result;
    request ??= new WriteWrap();
    if (early) {
      const { status, problem } = early;
      if (result > 0 && given) whenReady(() => settle(status, problem));
      else Object.assign(request, { writeStatus: status, error: problem });
    }
    return given ? Math.min(result, 0) : request;
  }

  writeBuffer(request: WriteWrap | null, buffer: ArrayBufferView): number | WriteWrap {
    return this.#write(request, bytesOf(buffer));
  }

  writev(request: WriteWrap | null, chunks: unknown[], areBuffers: boolean): number | WriteWrap {
    const parts: Uint8Array[] = [];
    for (let index = 0; index < chunks.length; index += areBuffers ? 1 : 2) {
      const chunk = chunks[index];
      parts.push(ArrayBuffer.isView(chunk) ? bytesOf(chunk) : encode(String(chunk), parseEncoding(chunks[index + 1])));
    }
    if (parts.length === 1) return this.#write(request, parts[0]!);
    const all = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
    let at = 0;
    for (const part of parts) {
      all.set(part, at);
      at += part.length;
    }
    return this.#write(request, all);
  }

  writeUtf8String(request: WriteWrap | null, text: string, handle?: unknown): number | WriteWrap {
    return handle ? this.sendHandle(request, encode(text), handle) : this.#write(request, encode(text));
  }

  /** Only channels between processes can take open files along. */
  protected sendHandle(_request: WriteWrap | null, _data: Uint8Array, _handle: unknown): number | WriteWrap {
    return -9;
  }

  writeAsciiString(request: WriteWrap | null, text: string): number | WriteWrap {
    return this.#write(request, encode(text, Encoding.Latin1));
  }

  writeLatin1String(request: WriteWrap | null, text: string): number | WriteWrap {
    return this.#write(request, encode(text, Encoding.Latin1));
  }

  writeUcs2String(request: WriteWrap | null, text: string): number | WriteWrap {
    return this.#write(request, encode(text, Encoding.Ucs2));
  }

  shutdown(request: ShutdownWrap): number {
    return this.finish((status) => callBack(request as any, 'oncomplete', status));
  }
}
