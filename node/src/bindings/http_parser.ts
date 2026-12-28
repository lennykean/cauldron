// `internalBinding('http_parser')`: node_http_parser.cc. The parser itself is llhttp, see native/llhttp.c.

import parserCode from '../../dist/native/llhttp.wasm';
import { AsyncWrap, keepContext } from '../async.ts';
import { Library } from '../c-library.ts';
import { description, environment } from '../environment.ts';
import { continueNext, doSoon } from '../loop.ts';
import { now } from '../natives.ts';
import { divert, type StreamBase } from '../stream-base.ts';
import { bytesOf, decodeLatin1 } from '../text.ts';
import { asBuffer } from './buffer.ts';

/** What llhttp tells, see native/llhttp.c. */
const Event = { Begin: 0, HeadersComplete: 1, Complete: 2, Chunk: 3 } as const;
const Piece = { Url: 0, Status: 1, Field: 2, Value: 3, Extension: 4, Body: 5 } as const;
/** `enum llhttp_errno` */
const Errno = { Ok: 0, Paused: 21, PausedForUpgrade: 22, User: 24 } as const;

const REQUEST = 1;
const RESPONSE = 2;

/** Under these numbers, `lib/` keeps its functions in the parser. */
const Callback = { kOnMessageBegin: 0, kOnHeaders: 1, kOnHeadersComplete: 2, kOnBody: 3, kOnMessageComplete: 4, kOnExecute: 5, kOnTimeout: 6 } as const;
const Lenient = {
  kLenientNone: 0, kLenientHeaders: 1, kLenientChunkedLength: 2, kLenientKeepAlive: 4, kLenientTransferEncoding: 8,
  kLenientVersion: 16, kLenientDataAfterClose: 32, kLenientOptionalLFAfterCR: 64, kLenientOptionalCRLFAfterChunk: 128,
  kLenientOptionalCRBeforeLF: 256, kLenientSpacesAfterChunkSize: 512, kLenientHeaderValueRelaxed: 1024, kLenientAll: 1023,
} as const;

const MOST_CHUNK_EXTENSIONS = 16_384;

type Name = 'parser_new' | 'parser_init' | 'llhttp_execute' | 'llhttp_finish' | 'llhttp_pause' | 'llhttp_resume'
  | 'llhttp_resume_after_upgrade' | 'llhttp_should_keep_alive' | 'llhttp_get_method' | 'llhttp_get_status_code'
  | 'llhttp_get_http_major' | 'llhttp_get_http_minor' | 'llhttp_get_upgrade' | 'llhttp_get_error_pos'
  | 'llhttp_get_error_reason' | 'llhttp_errno_name';

/** The parser that is reading at the moment. Only during this time, llhttp calls. */
let running: HTTPParser | undefined;
let onEvent: (parser: HTTPParser, kind: number) => number;
let onPiece: (parser: HTTPParser, kind: number, at: number, size: number) => number;

let loaded: Library<Name> | undefined;
const load = (): Library<Name> => (loaded ??= new Library<Name>(parserCode, {
  parser: {
    event: (_state: number, kind: number) => onEvent(running!, kind),
    piece: (_state: number, kind: number, at: number, size: number) => onPiece(running!, kind, at, size),
  },
}));

/** Frees what belongs to parsers that nobody has closed. */
const forgotten = new FinalizationRegistry<number>((state) => load().run.free(state));

/** Bytes that a parser reads, in the memory of the library. */
interface Input {
  /** 0 as soon as the memory is free again. */
  at: number;
  readonly size: number;
  /** How many of them it has read. */
  done: number;
  /** Whether to stop after each part of a body, so that the program can go on in between. */
  readonly stopsAfterBody: boolean;
  hasStopped: boolean;
}

// What the lists of connections and the parsers want from each other, and nobody else has to see.
let startOf: (parser: HTTPParser) => number;
let hasHeaders: (parser: HTTPParser) => boolean;
let add: (list: ConnectionsList, parser: HTTPParser, isActive: boolean) => void;
let remove: (list: ConnectionsList, parser: HTTPParser) => void;

class HTTPParser extends AsyncWrap {
  static readonly REQUEST = REQUEST;
  static readonly RESPONSE = RESPONSE;

  static {
    startOf = (parser) => parser.#started;
    hasHeaders = (parser) => parser.#hasHeaders;
    onEvent = (parser, kind) => parser.#attempt(() => parser.#onEvent(kind));
    onPiece = (parser, kind, at, size) => parser.#attempt(() => parser.#onPiece(kind, at, size));
  }

  readonly #library = load();
  #state = this.#library.run.parser_new();
  #type = REQUEST;
  #fields: string[] = [];
  #url = '';
  #status = '';
  /** Is the last text in `fields` a value? */
  #hasValue = false;
  #headerSize = 0;
  #mostHeaderSize = 0;
  #pairs = 0;
  #mostPairs = -1;
  #extensionSize = 0;
  #hasHeaders = false;
  /** When the current message has begun, or 0. */
  #started = 0;
  #connections: ConnectionsList | undefined;
  #isRemoved = false;
  #isPaused = false;
  #input: Input | undefined;
  /** Why we have stopped llhttp. */
  #reason: [code: string, text: string] | undefined;
  #thrown: { error: unknown } | undefined;
  #stream: StreamBase | undefined;
  /** How often it is reading at the moment: a callback may make it begin again. */
  #runs = 0;

  constructor() {
    super('HTTPINCOMINGMESSAGE');
    forgotten.register(this, this.#state, this);
  }

  initialize(type: number, resource: object, mostHeaderSize = 0, lenient = 0, connections?: ConnectionsList | null): void {
    AsyncWrap.become(this, type === REQUEST ? 'HTTPINCOMINGMESSAGE' : 'HTTPCLIENTREQUEST', resource);
    this.#library.run.parser_init(this.#state, type, lenient);
    this.#type = type;
    this.#fields = [];
    this.#url = this.#status = '';
    this.#headerSize = this.#pairs = this.#extensionSize = 0;
    this.#mostPairs = -1;
    this.#mostHeaderSize = mostHeaderSize || environment.options['--max-http-header-size'];
    this.#hasHeaders = this.#isRemoved = this.#isPaused = false;
    this.#thrown = this.#reason = undefined;
    this.#drop();
    this.#connections = connections ?? undefined;
    // So that connections which never send anything also end some time.
    this.#started = connections ? now() : 0;
    if (connections) add(connections, this, true);
  }

  close(): void {
    if (!this.#state) return;
    this.#drop();
    forgotten.unregister(this);
    this.#library.run.free(this.#state);
    this.#state = 0;
    AsyncWrap.end(this, doSoon);
  }

  /** The program keeps the parser for another connection. */
  free(): void {
    AsyncWrap.end(this, doSoon);
  }

  /** From now on, it tells nothing any more. */
  remove(): void {
    this.#isRemoved = true;
    if (this.#connections) remove(this.#connections, this);
    this.#drop();
  }

  pause(): void {
    this.#isPaused = true;
    this.#library.run.llhttp_pause(this.#state);
  }

  resume(): void {
    this.#isPaused = false;
    this.#library.run.llhttp_resume(this.#state);
  }

  execute(data: ArrayBufferView): unknown {
    const input = this.#take(bytesOf(data), false);
    try {
      return this.#outcome(this.#run(input), input);
    } finally {
      this.#free(input);
    }
  }

  finish(): unknown {
    const input = { at: 0, size: 0, done: 0, stopsAfterBody: false, hasStopped: false };
    const outcome = this.#outcome(this.#run(input, true), input);
    return typeof outcome === 'number' ? undefined : outcome;
  }

  /** The bytes that are being read, for `lib/` to look at. */
  getCurrentBuffer(): Uint8Array {
    const { at, size } = this.#input ?? { at: 0, size: 0 };
    return asBuffer(this.#library.bytes.slice(at, at + size));
  }

  // --- Directly from a connection ---------------------------------------------------------------------------------------

  /** What a stream reads goes to the parser, without a detour through `lib/`. */
  consume(stream: StreamBase): void {
    this.#stream = stream;
    divert(stream, {
      onRead: (data) => {
        this.#drop();
        this.#input = this.#take(data, true);
        this.#continue(this.#input);
      },
    });
  }

  unconsume(): void {
    if (this.#stream) divert(this.#stream, undefined);
    this.#stream = undefined;
  }

  /**
   * Reads on in what has come from the connection. With Node, everything that the program has to do between two parts
   * of a body happens right then. Here, it has to return to the browser for that.
   */
  #continue(input: Input): void {
    input.hasStopped = false;
    const error = this.#run(input);
    if (input.hasStopped && !this.#thrown && this.#input === input) {
      this.#library.run.llhttp_resume(this.#state);
      return continueNext(() => {
        if (this.#input === input) this.#continue(input);
      });
    }
    if (this.#isPaused) this.#library.run.llhttp_pause(this.#state);
    try {
      const outcome = this.#outcome(error, input);
      const callback = (this as any)[Callback.kOnExecute];
      if (typeof callback === 'function') AsyncWrap.enter(this, () => callback.call(this, outcome));
    } finally {
      if (this.#input === input) this.#input = undefined;
      this.#free(input);
    }
  }

  /** Forgets what is left of the input. */
  #drop(): void {
    const input = this.#input;
    this.#input = undefined;
    // While llhttp reads in it, the memory has to stay. Whoever has called llhttp frees it then.
    if (input && !this.#runs) this.#free(input);
  }

  // --- Reading --------------------------------------------------------------------------------------------------------------

  #take(data: Uint8Array, stopsAfterBody: boolean): Input {
    return { at: this.#library.keep(data), size: data.length, done: 0, stopsAfterBody, hasStopped: false };
  }

  #free(input: Input): void {
    if (input.at) this.#library.run.free(input.at);
    input.at = 0;
  }

  /** Lets llhttp read, and returns its error. A callback can make another parser read, or even the same one. */
  #run(input: Input, isEnd = false): number {
    const { run } = this.#library;
    const [outerInput, outerRunning] = [this.#input, running];
    this.#input = input;
    this.#thrown = this.#reason = undefined;
    running = this;
    this.#runs++;
    const error = isEnd ? run.llhttp_finish(this.#state)
      : run.llhttp_execute(this.#state, input.at + input.done, input.size - input.done);
    this.#runs--;
    running = outerRunning;
    // Unless somebody has dropped it.
    if (this.#input === input) this.#input = outerInput;
    if (!isEnd) input.done = error === Errno.Ok ? input.size : run.llhttp_get_error_pos(this.#state) - input.at;
    if (error !== Errno.PausedForUpgrade) return error;
    run.llhttp_resume_after_upgrade(this.#state);
    return Errno.Ok;
  }

  /** What `execute` returns: a number of bytes, or an error. */
  #outcome(error: number, { done }: Input): unknown {
    const { run } = this.#library;
    if (this.#thrown) throw this.#thrown.error;
    if (error === Errno.Ok || run.llhttp_get_upgrade(this.#state)) return done;
    const [code, reason] = this.#reason
      ?? [this.#library.textAt(run.llhttp_errno_name(error)), this.#library.textAt(run.llhttp_get_error_reason(this.#state))];
    return Object.assign(new Error('Parse Error'), { bytesParsed: done, code, reason });
  }

  /** Nothing that is thrown may go through the frames of WebAssembly, because they would not notice. */
  #attempt(act: () => number): number {
    if (this.#isRemoved) return 0;
    try {
      return act();
    } catch (error) {
      this.#thrown = { error };
      return -1;
    }
  }

  #stop(code: string, text: string): number {
    this.#reason = [code, text];
    return Errno.User;
  }

  #call(name: number, ...args: unknown[]): unknown {
    const callback = (this as any)[name];
    if (typeof callback !== 'function') return undefined;
    return keepContext(() => AsyncWrap.enter(this, () => callback.apply(this, args)));
  }

  #onEvent(kind: number): number {
    switch (kind) {
      case Event.Begin:
        this.#fields = [];
        this.#url = this.#status = '';
        this.#hasHeaders = this.#hasValue = false;
        this.#extensionSize = 0;
        this.#mostPairs = -1;
        this.#started = now();
        if (this.#connections) add(this.#connections, this, true);
        this.#call(Callback.kOnMessageBegin);
        return 0;
      case Event.HeadersComplete: return this.#onHeaders();
      case Event.Complete:
        this.#started = 0;
        if (this.#connections) add(this.#connections, this, false);
        // Headers can also come after the body.
        if (this.#fields.length) this.#call(Callback.kOnHeaders, this.#takeHeaders(), this.#url);
        this.#url = '';
        this.#pairs = 0;
        this.#call(Callback.kOnMessageComplete);
        return 0;
      default:
        this.#headerSize = 0;
        this.#extensionSize = 0;
        return 0;
    }
  }

  #onPiece(kind: number, at: number, size: number): number {
    const { at: begin, size: whole } = this.#input!;
    if (at < begin || at + size > begin + whole) {
      return this.#stop('HPE_REENTRANT_EXECUTE', 'Parser re-entered in the middle of data');
    }
    if (kind === Piece.Body) return this.#onBody(at, size);
    if (kind === Piece.Extension) {
      this.#extensionSize += size;
      return this.#extensionSize > MOST_CHUNK_EXTENSIONS
        ? this.#stop('HPE_CHUNK_EXTENSIONS_OVERFLOW', 'Chunk extensions overflow') : 0;
    }
    this.#headerSize += size;
    if (this.#headerSize >= this.#mostHeaderSize) return this.#stop('HPE_HEADER_OVERFLOW', 'Header overflow');
    const text = decodeLatin1(this.#library.bytes, at, at + size);
    if (kind === Piece.Url) this.#url += text;
    else if (kind === Piece.Status) this.#status += text;
    else return this.#onHeader(kind === Piece.Value, text);
    return 0;
  }

  /** Names and values take turns. Each can come in several parts. */
  #onHeader(isValue: boolean, text: string): number {
    const fields = this.#fields;
    if (isValue === this.#hasValue && fields.length) {
      fields[fields.length - 1] += text;
      return 0;
    }
    if (!isValue && this.#hasTooMany()) return this.#stop('HPE_HEADER_OVERFLOW', 'Header overflow');
    // A name without a value, before another name.
    fields.push(text);
    this.#hasValue = isValue;
    return 0;
  }

  #hasTooMany(): boolean {
    if (this.#type !== REQUEST) return false;
    this.#pairs += 2;
    if (this.#mostPairs < 0) {
      const { maxHeaderPairs } = this as any;
      this.#mostPairs = typeof maxHeaderPairs === 'number' && maxHeaderPairs > 0 ? maxHeaderPairs : 0;
    }
    return this.#mostPairs > 0 && this.#pairs > this.#mostPairs;
  }

  #takeHeaders(): string[] {
    const fields = this.#fields;
    this.#fields = [];
    this.#hasValue = false;
    if (fields.length % 2) fields.push('');
    for (let index = 1; index < fields.length; index += 2) {
      const value = fields[index]!;
      let end = value.length;
      while (end && (value[end - 1] === ' ' || value[end - 1] === '\t')) end--;
      if (end < value.length) fields[index] = value.slice(0, end);
    }
    return fields;
  }

  #onHeaders(): number {
    const { run } = this.#library;
    const state = this.#state;
    this.#hasHeaders = true;
    this.#headerSize = this.#pairs = 0;
    this.#mostPairs = -1;
    const isRequest = this.#type === REQUEST;
    const answer = this.#call(Callback.kOnHeadersComplete, run.llhttp_get_http_major(state), run.llhttp_get_http_minor(state),
      this.#takeHeaders(), isRequest ? run.llhttp_get_method(state) : undefined, isRequest ? this.#url : undefined,
      isRequest ? undefined : run.llhttp_get_status_code(state), isRequest ? undefined : this.#status,
      run.llhttp_get_upgrade(state) !== 0, run.llhttp_should_keep_alive(state) !== 0);
    this.#url = '';
    return Number(answer) | 0;
  }

  #onBody(at: number, size: number): number {
    if (!size || typeof (this as any)[Callback.kOnBody] !== 'function') return 0;
    const input = this.#input!;
    this.#call(Callback.kOnBody, asBuffer(this.#library.bytes.slice(at, at + size)));
    input.hasStopped = input.stopsAfterBody;
    return input.hasStopped ? Errno.Paused : 0;
  }
}
Object.assign(HTTPParser, Callback, Lenient, { HPE_PAUSED: Errno.Paused });

/** The connections of a server, so that it can close those that take too long. */
class ConnectionsList {
  readonly #all = new Set<HTTPParser>();
  readonly #active = new Set<HTTPParser>();

  static {
    add = (list, parser, isActive) => {
      list.#all.add(parser);
      if (isActive) list.#active.add(parser);
      else list.#active.delete(parser);
    };
    remove = (list, parser) => {
      list.#all.delete(parser);
      list.#active.delete(parser);
    };
  }

  #sort(parsers: Iterable<HTTPParser>): HTTPParser[] {
    return [...parsers].sort((a, b) => startOf(a) - startOf(b));
  }

  all(): HTTPParser[] {
    return this.#sort(this.#all);
  }

  idle(): HTTPParser[] {
    return [...this.#all].filter((parser) => !startOf(parser));
  }

  active(): HTTPParser[] {
    return this.#sort(this.#active);
  }

  /** The connections that take longer than allowed, in milliseconds. They are not active any more. */
  expired(forHeaders: number, forRequest: number): HTTPParser[] {
    if (forRequest > 0 && forHeaders > forRequest) [forHeaders, forRequest] = [forRequest, forHeaders];
    const time = now();
    const isLate = (parser: HTTPParser, limit: number) => limit > 0 && time - startOf(parser) > limit;
    const late = this.active().filter((parser) => (!hasHeaders(parser) && isLate(parser, forHeaders)) || isLate(parser, forRequest));
    for (const parser of late) this.#active.delete(parser);
    return late;
  }
}
export const makeHttpParser = () => ({ ...description.http, HTTPParser, ConnectionsList });
