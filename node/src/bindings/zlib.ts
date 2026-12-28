// `internalBinding('zlib')`: node_zlib.cc. The libraries themselves are WebAssembly.

import brotliCode from '../../dist/native/brotli.wasm';
import zlibCode from '../../dist/native/zlib.wasm';
import { AsyncWrap } from '../async.ts';
import { description } from '../environment.ts';
import { codedError } from '../failures.ts';
import { Library } from '../c-library.ts';
import { whenReady } from '../loop.ts';
import { callBack } from '../requests.ts';
import { bytesOf, encode } from '../text.ts';
import { makeMissing } from './missing.ts';

const { constants: { zlib: constants } } = description;
const {
  Z_OK, Z_STREAM_END, Z_NEED_DICT, Z_ERRNO, Z_STREAM_ERROR, Z_DATA_ERROR, Z_MEM_ERROR, Z_BUF_ERROR, Z_VERSION_ERROR, Z_FINISH,
} = constants;
const errorNames = new Map(Object.entries({
  Z_OK, Z_STREAM_END, Z_NEED_DICT, Z_ERRNO, Z_STREAM_ERROR, Z_DATA_ERROR, Z_MEM_ERROR, Z_BUF_ERROR, Z_VERSION_ERROR,
}).map(([name, value]) => [value, name]));

/** Places in the state of a stream, in words. They are the same for all libraries. */
const At = { NextIn: 0, AvailableIn: 1, NextOut: 3, AvailableOut: 4, Message: 6 } as const;

interface Problem {
  message: string;
  number: number;
  code: string;
}

/** How much of the input and the output a library sees at a time. */
const WINDOW = (1 << 18) - 16;

/** The libraries copy from and to these places, one stream after the other. */
class Codec<Name extends string> extends Library<Name> {
  readonly input = this.allocate(WINDOW);
  readonly output = this.allocate(WINDOW);
  /** Where the last call has stopped. If its stream goes on right there, the rest of the input is already in place. */
  rest: { stream: Stream; buffer: ArrayBufferLike; from: number; size: number; at: number } | undefined;

  /** Puts input into place, and says where it is. */
  place(stream: Stream, data: Uint8Array): number {
    const { rest } = this;
    this.rest = undefined;
    if (rest && data.length && rest.stream === stream && rest.buffer === data.buffer && rest.from === data.byteOffset
      && rest.size === data.length) return rest.at;
    this.bytes.set(data, this.input);
    return this.input;
  }
}

/** Frees what a stream has in the memory of its library, if the program has forgotten to close it. */
const forgotten = new FinalizationRegistry<() => void>((release) => release());
const nothing = new Uint8Array(0);

/** `CompressionStream` */
abstract class Stream extends AsyncWrap {
  protected readonly codec: Codec<string>;
  /** Its state in the memory of the library. */
  protected readonly state: number;
  /** What the last call of the library was told to do at the end of its input. */
  protected flush = 0;
  protected availableIn = 0;
  protected availableOut = 0;
  #result: Uint32Array | undefined;
  #callback: (() => void) | undefined;
  #isWriting = false;
  #closesLater = false;
  #isClosed = false;

  constructor(codec: Codec<string>, size: number) {
    super('ZLIB');
    this.codec = codec;
    this.state = codec.allocate(size);
    codec.bytes.fill(0, this.state, this.state + size);
  }

  /** Lets the library do its work once, with what is in `state`. */
  protected abstract work(flush: number): void;
  /** Is what the last work has said an error? */
  protected abstract problem(): Problem | undefined;
  protected abstract restart(): Problem | undefined;
  protected abstract release(): void;

  protected listen(result: Uint32Array, callback: () => void): void {
    this.#result = result;
    this.#callback = callback;
  }

  protected get(place: number): number {
    return this.codec.words[(this.state >> 2) + place]!;
  }

  #run(flush: number, input: Uint8Array, output: Uint8Array): void {
    const { codec, state } = this;
    let [taken, given] = [0, 0];
    for (;;) {
      const part = input.subarray(taken, taken + WINDOW);
      const isLast = taken + part.length === input.length;
      const room = Math.min(output.length - given, WINDOW);
      const at = codec.place(this, part);
      codec.words.set([at, part.length], (state >> 2) + At.NextIn);
      codec.words.set([codec.output, room], (state >> 2) + At.NextOut);
      // Everything but the last part is like a write in the middle.
      this.flush = isLast ? flush : 0;
      this.work(this.flush);
      const [left, free] = [this.get(At.AvailableIn), this.get(At.AvailableOut)];
      output.set(codec.bytes.subarray(codec.output, codec.output + room - free), given);
      taken += part.length - left;
      given += room - free;
      this.availableIn = input.length - taken;
      this.availableOut = output.length - given;
      const hasMore = (!free && given < output.length) || (!left && !isLast);
      if (!hasMore || this.problem()) {
        if (left) {
          codec.rest = { stream: this, buffer: input.buffer, from: input.byteOffset + taken, size: left, at: at + part.length - left };
          if (!isLast) codec.rest = undefined;
        }
        return;
      }
    }
  }

  #begin(flush: number, input: ArrayBufferView | null, inputAt: number, inputSize: number,
    output: ArrayBufferView, outputAt: number, outputSize: number): void {
    if (input && inputAt + inputSize > input.byteLength) outOfBounds('input');
    if (outputAt + outputSize > output.byteLength) outOfBounds('output');
    this.#isWriting = true;
    this.#run(flush, input ? bytesOf(input).subarray(inputAt, inputAt + inputSize) : nothing,
      bytesOf(output).subarray(outputAt, outputAt + outputSize));
  }

  /** Tells the program about an error. Returns whether there was none. */
  #check(): boolean {
    const problem = this.problem();
    if (problem) this.report(problem);
    else this.#result!.set([this.availableOut, this.availableIn]);
    return !problem;
  }

  protected report({ message, number, code }: Problem): void {
    callBack(this as any, 'onerror', message, number, code);
    this.#end();
  }

  #end(): void {
    this.#isWriting = false;
    if (this.#closesLater) this.close();
  }

  // The program waits for the callback anyway, and nobody else can do the work. So it is done at once.
  write(...args: [number, ArrayBufferView | null, number, number, ArrayBufferView, number, number]): void {
    this.#begin(...args);
    whenReady(() => {
      this.#isWriting = false;
      if (!this.#check()) return;
      AsyncWrap.enter(this, () => this.#callback!.call(this));
      if (this.#closesLater) this.close();
    });
  }

  writeSync(...args: [number, ArrayBufferView | null, number, number, ArrayBufferView, number, number]): void {
    this.#begin(...args);
    if (this.#check()) this.#isWriting = false;
  }

  reset(): void {
    if (this.#isWriting) throw new Error('Cannot reset zlib stream while a write is in progress');
    this.codec.rest = undefined;
    const problem = this.restart();
    if (problem) this.report(problem);
  }

  close(): void {
    if (this.#isWriting) {
      this.#closesLater = true;
      return;
    }
    this.#closesLater = false;
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.release();
    this.codec.run.free!(this.state);
  }
}

function outOfBounds(kind: string): never {
  throw codedError(RangeError, 'ERR_OUT_OF_RANGE', `${kind} buffer is out of bounds`);
}

// --- zlib ---------------------------------------------------------------------------------------------------------------

type ZlibName = 'zlib_new' | 'zlib_deflate_init' | 'zlib_inflate_init' | 'deflate' | 'inflate' | 'deflateEnd' | 'inflateEnd'
  | 'deflateReset' | 'inflateReset' | 'deflateParams' | 'deflateSetDictionary' | 'inflateSetDictionary' | 'crc32';

const Mode = { None: 0, Deflate: 1, Inflate: 2, Gzip: 3, Gunzip: 4, DeflateRaw: 5, InflateRaw: 6, Unzip: 7, BrotliDecode: 8, BrotliEncode: 9 } as const;

let zlib: Codec<ZlibName> | undefined;
const loadZlib = (): Codec<ZlibName> => (zlib ??= new Codec<ZlibName>(zlibCode));

const isDeflating = (mode: number): boolean => mode === Mode.Deflate || mode === Mode.Gzip || mode === Mode.DeflateRaw;

/** `ZlibContext`. The names of its parts are those of the C++. */
class Zlib extends Stream {
  #mode: number;
  readonly #run: Codec<ZlibName>['run'];
  #error: number = Z_OK;
  #level = 0;
  #windowBits = 0;
  #memoryLevel = 0;
  #strategy = 0;
  #rejectsGarbage = false;
  #dictionary = nothing;
  #isReady = false;
  #magicBytesRead = 0;
  /** Is the stream at the end of a member, and has the current one written something? */
  #isComplete = true;
  #hasWritten = false;

  constructor(mode: number) {
    super(loadZlib(), 56);
    this.#mode = mode;
    this.#run = loadZlib().run;
  }

  init(windowBits: number, level: number, memoryLevel: number, strategy: number, result: Uint32Array, callback: () => void,
    dictionary?: ArrayBufferView, rejectsGarbage = false): void {
    this.listen(result, callback);
    this.#level = level;
    this.#memoryLevel = memoryLevel;
    this.#strategy = strategy;
    this.#rejectsGarbage = rejectsGarbage;
    this.#windowBits = windowBits + (this.#mode === Mode.Gzip || this.#mode === Mode.Gunzip ? 16 : this.#mode === Mode.Unzip ? 32 : 0);
    if (this.#mode === Mode.DeflateRaw || this.#mode === Mode.InflateRaw) this.#windowBits *= -1;
    if (dictionary) this.#dictionary = bytesOf(dictionary).slice();
  }

  /** Only the first use makes the state of the library. Returns whether this was the first one. */
  #prepare(): boolean {
    if (this.#isReady) return false;
    this.#error = isDeflating(this.#mode)
      ? this.#run.zlib_deflate_init(this.state, this.#level, this.#windowBits, this.#memoryLevel, this.#strategy)
      : this.#run.zlib_inflate_init(this.state, this.#windowBits);
    if (this.#error !== Z_OK) {
      this.#dictionary = nothing;
      this.#mode = Mode.None;
      return true;
    }
    this.#setDictionary();
    this.#isReady = true;
    const { state } = this;
    const [end, free] = [isDeflating(this.#mode) ? this.#run.deflateEnd : this.#run.inflateEnd, this.#run.free];
    forgotten.register(this, () => { end(state); free(state); }, this);
    return true;
  }

  #useDictionary(set: (state: number, at: number, size: number) => number): number {
    const at = this.codec.keep(this.#dictionary);
    const result = set(this.state, at, this.#dictionary.length);
    this.#run.free(at);
    return result;
  }

  #setDictionary(): Problem | undefined {
    if (!this.#dictionary.length) return undefined;
    this.#error = Z_OK;
    if (this.#mode === Mode.Deflate || this.#mode === Mode.DeflateRaw) this.#error = this.#useDictionary(this.#run.deflateSetDictionary);
    // The other kinds ask for it when they need it.
    else if (this.#mode === Mode.InflateRaw) this.#error = this.#useDictionary(this.#run.inflateSetDictionary);
    return this.#error === Z_OK ? undefined : this.#describe('Failed to set dictionary');
  }

  /** `UNZIP` finds out from the first two bytes what it gets. */
  #findFormat(): void {
    const available = this.get(At.AvailableIn);
    if (!available) return;
    let at = this.get(At.NextIn);
    if (this.#magicBytesRead === 0) {
      if (this.codec.bytes[at] !== 0x1f) {
        this.#mode = Mode.Inflate;
        return;
      }
      this.#magicBytesRead = 1;
      at++;
      if (available === 1) return;
    }
    const isGzip = this.codec.bytes[at] === 0x8b;
    if (isGzip) this.#magicBytesRead = 2;
    this.#mode = isGzip ? Mode.Gunzip : Mode.Inflate;
  }

  protected work(flush: number): void {
    if (this.#prepare() && this.#error !== Z_OK) return;
    if (isDeflating(this.#mode)) {
      const before = this.get(At.AvailableOut);
      this.#error = this.#run.deflate(this.state, flush);
      if (before > this.get(At.AvailableOut)) this.#hasWritten = true;
      if (this.#error === Z_STREAM_END) {
        this.#isComplete = true;
        this.#hasWritten = false;
      } else if (this.#error === Z_OK || this.#error === Z_BUF_ERROR) {
        this.#isComplete = false;
      }
      return;
    }
    if (this.#mode === Mode.Unzip) this.#findFormat();
    this.#error = this.#run.inflate(this.state, flush);
    if (this.#mode !== Mode.InflateRaw && this.#error === Z_NEED_DICT && this.#dictionary.length) {
      this.#error = this.#useDictionary(this.#run.inflateSetDictionary);
      if (this.#error === Z_OK) this.#error = this.#run.inflate(this.state, flush);
      // So that `problem` can tell a wrong dictionary from wrong data.
      else if (this.#error === Z_DATA_ERROR) this.#error = Z_NEED_DICT;
    }
    // More after the end: another member of the archive, or garbage. Zeros are only there to fill up.
    while (this.get(At.AvailableIn) && this.#mode === Mode.Gunzip && this.#error === Z_STREAM_END && !this.#rejectsGarbage
      && this.codec.bytes[this.get(At.NextIn)]) {
      this.restart();
      this.#error = this.#run.inflate(this.state, flush);
    }
  }

  #describe(message: string): Problem {
    const at = this.get(At.Message);
    return { message: at ? this.codec.textAt(at) : message, number: this.#error, code: errorNames.get(this.#error) ?? 'Z_UNKNOWN_ERROR' };
  }

  protected problem(): Problem | undefined {
    switch (this.#error) {
      case Z_OK:
      case Z_BUF_ERROR:
        return this.availableOut && this.flush === Z_FINISH ? this.#describe('unexpected end of file') : undefined;
      case Z_STREAM_END: return undefined;
      case Z_NEED_DICT: return this.#describe(this.#dictionary.length ? 'Bad dictionary' : 'Missing dictionary');
      default: return this.#describe('Zlib error');
    }
  }

  protected restart(): Problem | undefined {
    if (this.#mode === Mode.Gzip && !this.#isComplete && this.#hasWritten) {
      return {
        message: 'Cannot reset a gzip stream with an incomplete member; end the stream or start a new gzip compressor',
        number: Z_STREAM_ERROR, code: 'ERR_ZLIB_INCOMPLETE_FRAME',
      };
    }
    if (this.#prepare() && this.#error !== Z_OK) return this.#describe('Failed to init stream before reset');
    this.#error = isDeflating(this.#mode) ? this.#run.deflateReset(this.state)
      : this.#mode === Mode.Unzip ? Z_OK : this.#run.inflateReset(this.state);
    if (this.#error !== Z_OK) return this.#describe('Failed to reset stream');
    this.#isComplete = true;
    this.#hasWritten = false;
    return this.#setDictionary();
  }

  params(level: number, strategy: number): void {
    if (this.#prepare() && this.#error !== Z_OK) return this.report(this.#describe('Failed to init stream before set parameters'));
    this.#error = this.#mode === Mode.Deflate || this.#mode === Mode.DeflateRaw
      ? this.#run.deflateParams(this.state, level, strategy) : Z_OK;
    if (this.#error !== Z_OK && this.#error !== Z_BUF_ERROR) this.report(this.#describe('Failed to set parameters'));
  }

  protected release(): void {
    forgotten.unregister(this);
    if (!this.#isReady) return;
    if (isDeflating(this.#mode)) this.#run.deflateEnd(this.state);
    else this.#run.inflateEnd(this.state);
  }
}

/** `zlib.crc32` */
function crc32(data: string | ArrayBufferView, value = 0): number {
  const codec = loadZlib();
  const bytes = typeof data === 'string' ? encode(data) : bytesOf(data);
  codec.rest = undefined;
  let sum = value;
  for (let at = 0; at < bytes.length; at += WINDOW) {
    const part = bytes.subarray(at, at + WINDOW);
    codec.bytes.set(part, codec.input);
    sum = codec.run.crc32(sum, codec.input, part.length);
  }
  return sum >>> 0;
}

// --- Brotli -------------------------------------------------------------------------------------------------------------

type BrotliName = 'encoder_new' | 'decoder_new' | 'encoder_run' | 'decoder_run' | 'encoder_dictionary' | 'decoder_dictionary'
  | 'decoder_error' | 'BrotliEncoderSetParameter' | 'BrotliDecoderSetParameter' | 'BrotliEncoderDestroyInstance'
  | 'BrotliDecoderDestroyInstance' | 'BrotliEncoderDestroyPreparedDictionary' | 'BrotliDecoderGetErrorCode';

let brotli: Codec<BrotliName> | undefined;
const loadBrotli = (): Codec<BrotliName> => (brotli ??= new Codec<BrotliName>(brotliCode));

const loadFailed = (what: string): Problem => ({ message: `Failed to ${what} brotli dictionary`, number: -1, code: 'ERR_ZLIB_DICTIONARY_LOAD_FAILED' });

abstract class Brotli extends Stream {
  protected readonly run: Codec<BrotliName>['run'];
  protected instance = 0;
  protected dictionary = nothing;
  protected dictionaryAt = 0;
  #params: [number, number][] = [];

  constructor() {
    super(loadBrotli(), 24);
    this.run = loadBrotli().run;
  }

  protected abstract create(): Problem | undefined;
  protected abstract setParameter(key: number, value: number): number;

  #set(key: number, value: number): Problem | undefined {
    if (!this.setParameter(key, value)) return { message: 'Setting parameter failed', number: -1, code: 'ERR_BROTLI_PARAM_SET_FAILED' };
    this.#params.push([key, value]);
    return undefined;
  }

  init(params: Uint32Array, result: Uint32Array, callback: () => void, dictionary?: ArrayBufferView): void {
    this.listen(result, callback);
    if (dictionary) this.dictionary = bytesOf(dictionary).slice();
    const problem = this.create()
      ?? Array.from(params).reduce<Problem | undefined>((found, value, key) => found ?? (value === 0xffff_ffff ? undefined : this.#set(key, value)), undefined);
    if (!problem) return;
    this.report(problem);
    throw codedError(Error, 'ERR_ZLIB_INITIALIZATION_FAILED', 'Initialization failed');
  }

  protected restart(): Problem | undefined {
    const params = this.#params;
    this.#params = [];
    this.release();
    return this.create() ?? params.reduce<Problem | undefined>((found, [key, value]) => found ?? this.#set(key, value), undefined);
  }

  params(): void {}

  protected release(): void {
    if (this.dictionaryAt) this.run.free(this.dictionaryAt);
    this.dictionaryAt = 0;
    this.instance = 0;
  }
}

class BrotliEncoder extends Brotli {
  #prepared = 0;
  #hasWorked = 1;

  protected create(): Problem | undefined {
    this.instance = this.run.encoder_new();
    if (!this.dictionary.length) return undefined;
    // The library reads it as long as it works with it.
    this.dictionaryAt = this.codec.keep(this.dictionary);
    this.#prepared = this.run.encoder_dictionary(this.instance, this.dictionaryAt, this.dictionary.length);
    return this.#prepared ? undefined : loadFailed('prepare');
  }

  protected setParameter(key: number, value: number): number {
    return this.run.BrotliEncoderSetParameter(this.instance, key, value);
  }

  protected work(flush: number): void {
    this.#hasWorked = this.run.encoder_run(this.instance, this.state, flush);
  }

  protected problem(): Problem | undefined {
    return this.#hasWorked ? undefined : { message: 'Compression failed', number: -1, code: 'ERR_BROTLI_COMPRESSION_FAILED' };
  }

  protected override release(): void {
    if (this.instance) this.run.BrotliEncoderDestroyInstance(this.instance);
    if (this.#prepared) this.run.BrotliEncoderDestroyPreparedDictionary(this.#prepared);
    this.#prepared = 0;
    super.release();
  }
}

const NEEDS_MORE_INPUT = 2;

class BrotliDecoder extends Brotli {
  #outcome = 1;
  #error = 0;
  #errorName = '';

  protected create(): Problem | undefined {
    this.instance = this.run.decoder_new();
    if (!this.dictionary.length) return undefined;
    this.dictionaryAt = this.codec.keep(this.dictionary);
    return this.run.decoder_dictionary(this.instance, this.dictionaryAt, this.dictionary.length) ? undefined : loadFailed('attach');
  }

  protected setParameter(key: number, value: number): number {
    return this.run.BrotliDecoderSetParameter(this.instance, key, value);
  }

  protected work(): void {
    this.#outcome = this.run.decoder_run(this.instance, this.state);
    if (this.#outcome) return;
    this.#error = this.run.BrotliDecoderGetErrorCode(this.instance);
    this.#errorName = `ERR_${this.codec.textAt(this.run.decoder_error(this.instance))}`;
  }

  protected problem(): Problem | undefined {
    if (this.#error) return { message: 'Decompression failed', number: this.#error, code: this.#errorName };
    // As with zlib, because Brotli has no number of its own for this.
    return this.flush === constants.BROTLI_OPERATION_FINISH && this.#outcome === NEEDS_MORE_INPUT
      ? { message: 'unexpected end of file', number: Z_BUF_ERROR, code: 'Z_BUF_ERROR' } : undefined;
  }

  protected override release(): void {
    if (this.instance) this.run.BrotliDecoderDestroyInstance(this.instance);
    super.release();
  }
}

export const makeZlib = () => ({
  ...makeMissing('zlib'),
  Zlib,
  // `lib/` says which one it wants, although the names already do.
  BrotliEncoder: class extends BrotliEncoder {},
  BrotliDecoder: class extends BrotliDecoder {},
  crc32,
});
