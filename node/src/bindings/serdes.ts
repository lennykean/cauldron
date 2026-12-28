// `internalBinding('serdes')`: what `v8.serialize` writes and `v8.deserialize` reads. The bytes are those of V8's
// ValueSerializer, version 15, so other programs can read them. node_serdes.cc and value-serializer.cc.

import { codedError } from '../failures.ts';
import { decodeUtf8 } from '../text.ts';
import { asBuffer } from './buffer.ts';
import { types } from './types.ts';

const VERSION = 15;
/** One letter says what comes next. */
const Tag = {
  Version: 0xff, Padding: 0, Undefined: 0x5f, Null: 0x30, True: 0x54, False: 0x46, Int32: 0x49, Uint32: 0x55, Double: 0x4e, BigInt: 0x5a,
  Utf8: 0x53, OneByte: 0x22, TwoByte: 0x63, Reference: 0x5e, Hole: 0x2d, Object: 0x6f, EndObject: 0x7b, Sparse: 0x61, EndSparse: 0x40, Dense: 0x41,
  EndDense: 0x24, Date: 0x44, TrueObject: 0x79, FalseObject: 0x78, NumberObject: 0x6e, BigIntObject: 0x7a, StringObject: 0x73,
  RegExp: 0x52, Map: 0x3b, EndMap: 0x3a, Set: 0x27, EndSet: 0x2c, Buffer: 0x42, ResizableBuffer: 0x7e, TransferredBuffer: 0x74, SharedBuffer: 0x75,
  View: 0x56, Host: 0x5c, Error: 0x72,
} as const;

const letter = (text: string): number => text.charCodeAt(0);
const VIEWS: Record<string, string> = {
  Int8Array: 'b', Uint8Array: 'B', Uint8ClampedArray: 'C', Int16Array: 'w', Uint16Array: 'W', Int32Array: 'd', Uint32Array: 'D',
  Float16Array: 'h', Float32Array: 'f', Float64Array: 'F', BigInt64Array: 'q', BigUint64Array: 'Q', DataView: '?',
};
const ERRORS: Record<string, string> = { EvalError: 'E', RangeError: 'R', ReferenceError: 'F', SyntaxError: 'S', TypeError: 'T', URIError: 'U' };
const FLAGS: [string, number][] = [['g', 1], ['i', 2], ['m', 4], ['y', 8], ['u', 16], ['s', 32], ['d', 128], ['v', 256]];

const readTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag)!.get as (this: ArrayBufferView) => string;
const { forEach: mapEach } = Map.prototype;
const { forEach: setEach } = Set.prototype;
const isIndex = (key: string): boolean => String(Number(key) >>> 0) === key && key !== '4294967295';

/** A method that says what `_writeHostObject` has to write. Only for our own messages, see messages.ts. */
export const IS_HOST = Symbol('isHost');

export class Serializer {
  declare [IS_HOST]?: (object: object) => boolean;
  declare _writeHostObject?: (object: object) => void;
  declare _getSharedArrayBufferId?: (buffer: SharedArrayBuffer) => number;
  declare _getDataCloneError: new (message: string) => Error;
  #bytes = new Uint8Array(256);
  #length = 0;
  #ids = new Map<object, number>();
  #transferred = new Map<ArrayBuffer, number>();
  #viewsAreForeign = false;

  #reserve(size: number): number {
    const at = this.#length;
    if (at + size > this.#bytes.length) {
      const larger = new Uint8Array(2 * (at + size));
      larger.set(this.#bytes);
      this.#bytes = larger;
    }
    this.#length += size;
    return at;
  }

  #byte(value: number): void {
    // First the room: that may replace the memory.
    const at = this.#reserve(1);
    this.#bytes[at] = value;
  }

  #number(value: number): void {
    let rest = value;
    while (rest >= 0x80) {
      this.#byte((rest % 0x80) | 0x80);
      rest = Math.floor(rest / 0x80);
    }
    this.#byte(rest);
  }

  #double(value: number): void {
    const at = this.#reserve(8);
    new DataView(this.#bytes.buffer).setFloat64(at, value, true);
  }

  #raw(data: Uint8Array): void {
    const at = this.#reserve(data.length);
    this.#bytes.set(data, at);
  }

  #bigint(value: bigint): void {
    let size = value < 0n ? -value : value;
    const digits: number[] = [];
    for (; size; size >>= 8n) digits.push(Number(size & 0xffn));
    while (digits.length % 8) digits.push(0);
    this.#number(digits.length * 2 + (value < 0n ? 1 : 0));
    this.#raw(Uint8Array.from(digits));
  }

  #text(text: string): void {
    let isOneByte = true;
    for (let index = 0; index < text.length && isOneByte; index++) isOneByte = text.charCodeAt(index) < 0x100;
    if (isOneByte) {
      this.#byte(Tag.OneByte);
      this.#number(text.length);
      const at = this.#reserve(text.length);
      for (let index = 0; index < text.length; index++) this.#bytes[at + index] = text.charCodeAt(index);
      return;
    }
    const size = 2 * text.length;
    // The letters begin at an even place.
    let digits = 1;
    for (let rest = size; rest >= 0x80; rest = Math.floor(rest / 0x80)) digits++;
    if ((this.#length + 1 + digits) & 1) this.#byte(Tag.Padding);
    this.#byte(Tag.TwoByte);
    this.#number(size);
    const at = this.#reserve(size);
    const view = new DataView(this.#bytes.buffer);
    for (let index = 0; index < text.length; index++) view.setUint16(at + 2 * index, text.charCodeAt(index), true);
  }

  #refuse(value: unknown): never {
    const name = typeof value === 'function' || typeof value === 'symbol' ? String(value) : `#<${(value as object).constructor?.name || 'Object'}>`;
    throw new this._getDataCloneError(`${name} could not be cloned.`);
  }

  #value(value: unknown): void {
    switch (typeof value) {
      case 'undefined': return this.#byte(Tag.Undefined);
      case 'boolean': return this.#byte(value ? Tag.True : Tag.False);
      case 'number':
        if ((value | 0) === value && !Object.is(value, -0)) {
          this.#byte(Tag.Int32);
          return this.#number(((value << 1) ^ (value >> 31)) >>> 0);
        }
        this.#byte(Tag.Double);
        return this.#double(value);
      case 'bigint':
        this.#byte(Tag.BigInt);
        return this.#bigint(value);
      case 'string': return this.#text(value);
      case 'object': return value === null ? this.#byte(Tag.Null) : this.#object(value);
      default: return this.#refuse(value);
    }
  }

  #object(value: any): void {
    // The memory of a view comes in front of it.
    if (ArrayBuffer.isView(value) && !this.#ids.has(value) && !this.#viewsAreForeign) this.#value(value.buffer);
    const known = this.#ids.get(value);
    if (known !== undefined) {
      this.#byte(Tag.Reference);
      return this.#number(known);
    }
    this.#ids.set(value, this.#ids.size);
    if (this[IS_HOST]?.(value)) {
      this.#byte(Tag.Host);
      return this._writeHostObject!(value);
    }
    if (Array.isArray(value)) return this.#array(value);
    if (ArrayBuffer.isView(value)) return this.#view(value);
    switch (Object.prototype.toString.call(value)) {
      case '[object Date]': if (value instanceof Date) return this.#byte(Tag.Date), this.#double(value.getTime()); break;
      case '[object Boolean]': if (value instanceof Boolean) return this.#byte(value.valueOf() ? Tag.TrueObject : Tag.FalseObject); break;
      case '[object Number]': if (value instanceof Number) return this.#byte(Tag.NumberObject), this.#double(value.valueOf()); break;
      case '[object BigInt]': return this.#byte(Tag.BigIntObject), this.#bigint(value.valueOf());
      case '[object String]': if (value instanceof String) return this.#byte(Tag.StringObject), this.#text(value.valueOf()); break;
      case '[object Symbol]': return this.#refuse(value);
    }
    if (types.isRegExp(value)) {
      this.#byte(Tag.RegExp);
      this.#text(value.source);
      return this.#number(FLAGS.reduce((sum, [flag, bit]) => sum + (value.flags.includes(flag) ? bit : 0), 0));
    }
    // `lib/` gives its own maps another prototype.
    if (types.isMap(value)) {
      const entries: unknown[] = [];
      mapEach.call(value, (entry, key) => entries.push(key, entry));
      this.#byte(Tag.Map);
      entries.forEach((entry) => this.#value(entry));
      this.#byte(Tag.EndMap);
      return this.#number(entries.length);
    }
    if (types.isSet(value)) {
      const entries: unknown[] = [];
      setEach.call(value, (entry) => entries.push(entry));
      this.#byte(Tag.Set);
      entries.forEach((entry) => this.#value(entry));
      this.#byte(Tag.EndSet);
      return this.#number(entries.length);
    }
    if (types.isArrayBuffer(value)) return this.#memory(value);
    if (types.isSharedArrayBuffer(value)) {
      if (!this._getSharedArrayBufferId) this.#refuse(value);
      this.#byte(Tag.SharedBuffer);
      return this.#number(Number(this._getSharedArrayBufferId(value)) >>> 0);
    }
    if (Object.prototype.toString.call(value) === '[object Error]' || value instanceof Error) return this.#error(value);
    if (value instanceof WeakMap || value instanceof WeakSet || value instanceof WeakRef || value instanceof Promise) this.#refuse(value);
    this.#byte(Tag.Object);
    const count = this.#properties(value, Object.keys(value));
    this.#byte(Tag.EndObject);
    this.#number(count);
  }

  #properties(object: any, keys: string[]): number {
    let count = 0;
    for (const key of keys) {
      // A getter may have taken it away.
      if (!Object.hasOwn(object, key)) continue;
      const value = object[key];
      this.#value(isIndex(key) ? Number(key) : key);
      this.#value(value);
      count++;
    }
    return count;
  }

  #array(value: unknown[]): void {
    const { length } = value;
    const keys = Object.keys(value);
    let isDense = keys.length >= length;
    for (let index = 0; index < length && isDense; index++) isDense = Object.hasOwn(value, index);
    this.#byte(isDense ? Tag.Dense : Tag.Sparse);
    this.#number(length);
    if (isDense) for (let index = 0; index < length; index++) index in value ? this.#value(value[index]) : this.#byte(Tag.Hole);
    const count = this.#properties(value, isDense ? keys.slice(length) : keys);
    this.#byte(isDense ? Tag.EndDense : Tag.EndSparse);
    this.#number(count);
    this.#number(length);
  }

  #memory(value: ArrayBuffer): void {
    const transferred = this.#transferred.get(value);
    if (transferred !== undefined) {
      this.#byte(Tag.TransferredBuffer);
      return this.#number(transferred);
    }
    if (value.detached) throw new this._getDataCloneError('An ArrayBuffer is detached and could not be cloned.');
    this.#byte(value.resizable ? Tag.ResizableBuffer : Tag.Buffer);
    this.#number(value.byteLength);
    if (value.resizable) this.#number(value.maxByteLength);
    this.#raw(new Uint8Array(value));
  }

  #view(value: ArrayBufferView): void {
    if (this.#viewsAreForeign) {
      this.#byte(Tag.Host);
      if (!this._writeHostObject) throw codedError(TypeError, 'ERR_METHOD_NOT_IMPLEMENTED', 'The _writeHostObject() method is not implemented');
      return this._writeHostObject(value);
    }
    this.#byte(Tag.View);
    this.#byte(letter(VIEWS[value instanceof DataView ? 'DataView' : readTag.call(value)]!));
    this.#number(value.byteOffset);
    this.#number(value.byteLength);
    this.#number((value.buffer as ArrayBuffer).resizable ? 2 : 0);
  }

  #error(value: Error): void {
    this.#byte(Tag.Error);
    const kind = ERRORS[String(value.name)];
    if (kind) this.#byte(letter(kind));
    const own = (name: string): PropertyDescriptor | undefined => Object.getOwnPropertyDescriptor(value, name);
    const message = own('message');
    if (message && 'value' in message) {
      this.#byte(letter('m'));
      this.#text(String(message.value));
    }
    if (typeof value.stack === 'string') {
      this.#byte(letter('s'));
      this.#text(value.stack);
    }
    const cause = own('cause');
    if (cause && 'value' in cause) {
      this.#byte(letter('c'));
      this.#value(cause.value);
    }
    this.#byte(letter('.'));
  }

  writeHeader(): void {
    this.#byte(Tag.Version);
    this.#byte(VERSION);
  }

  writeValue(value: unknown): boolean {
    this.#value(value);
    return true;
  }

  releaseBuffer(): Uint8Array {
    const result = asBuffer(this.#bytes.slice(0, this.#length));
    this.#bytes = new Uint8Array(256);
    this.#length = 0;
    return result;
  }

  transferArrayBuffer(id: number, buffer: ArrayBuffer): void {
    this.#transferred.set(buffer, id >>> 0);
  }

  writeUint32(value: number): void {
    this.#number(value >>> 0);
  }

  writeUint64(high: number, low: number): void {
    let rest = (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
    for (; rest >= 0x80n; rest >>= 7n) this.#byte(Number(rest & 0x7fn) | 0x80);
    this.#byte(Number(rest));
  }

  writeDouble(value: number): void {
    this.#double(Number(value));
  }

  writeRawBytes(source: unknown): void {
    if (ArrayBuffer.isView(source)) return this.#raw(new Uint8Array(source.buffer, source.byteOffset, source.byteLength));
    if (source instanceof ArrayBuffer) return this.#raw(new Uint8Array(source));
    throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'source must be a TypedArray or a DataView');
  }

  _setTreatArrayBufferViewsAsHostObjects(isForeign: boolean): void {
    this.#viewsAreForeign = Boolean(isForeign);
  }
}

const KINDS = new Map(Object.entries(VIEWS).map(([name, key]) => [letter(key), name]));
const ERROR_KINDS = new Map(Object.entries(ERRORS).map(([name, key]) => [letter(key), name]));
const global = globalThis as unknown as Record<string, new (...args: any[]) => any>;

export class Deserializer {
  declare buffer: ArrayBufferView;
  declare _readHostObject?: () => object;
  #bytes: Uint8Array;
  #view: DataView;
  #at = 0;
  #version = 0;
  #objects = new Map<number, unknown>();
  #nextId = 0;
  #transferred = new Map<number, ArrayBuffer | SharedArrayBuffer>();

  constructor(source: unknown) {
    if (!ArrayBuffer.isView(source)) throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'buffer must be a TypedArray or a DataView');
    this.buffer = source;
    this.#bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    this.#view = new DataView(source.buffer, source.byteOffset, source.byteLength);
  }

  #fail(): never {
    throw new Error('Unable to deserialize cloned data.');
  }

  #byte(): number {
    if (this.#at >= this.#bytes.length) this.#fail();
    return this.#bytes[this.#at++]!;
  }

  #number(): number {
    let value = 0;
    for (let place = 1; ; place *= 0x80) {
      const byte = this.#byte();
      if (place < 2 ** 35) value += (byte & 0x7f) * place;
      if (byte < 0x80) return value % 2 ** 32;
    }
  }

  #double(): number {
    const at = this.#skip(8);
    return this.#view.getFloat64(at, true);
  }

  /** The place of so many bytes. */
  #skip(size: number): number {
    const at = this.#at;
    if (size > this.#bytes.length - at) this.#fail();
    this.#at += size;
    return at;
  }

  #tag(): number {
    let tag = this.#byte();
    while (tag === Tag.Padding) tag = this.#byte();
    return tag;
  }

  #bigint(): bigint {
    const bits = this.#number();
    const size = (bits >>> 1) & 0x3fff_ffff;
    const at = this.#skip(size);
    let value = 0n;
    for (let index = size - 1; index >= 0; index--) value = (value << 8n) | BigInt(this.#bytes[at + index]!);
    return bits & 1 ? -value : value;
  }

  #text(tag = this.#tag()): string {
    const size = this.#number();
    const at = this.#skip(size);
    if (tag === Tag.Utf8) return decodeUtf8(this.#bytes, at, at + size);
    const parts: string[] = [];
    if (tag === Tag.OneByte) {
      for (let done = 0; done < size; done += 8192) parts.push(String.fromCharCode(...this.#bytes.subarray(at + done, at + Math.min(done + 8192, size))));
    } else if (tag === Tag.TwoByte && size % 2 === 0) {
      for (let done = 0; done < size; done += 8192) {
        parts.push(String.fromCharCode(...Array.from({ length: Math.min(8192, size - done) / 2 }, (_, index) => this.#view.getUint16(at + done + 2 * index, true))));
      }
    } else this.#fail();
    return parts.join('');
  }

  /** Others can refer to an object before all of it is there. */
  #remember<T>(id: number, value: T): T {
    this.#objects.set(id, value);
    return value;
  }

  #value(): unknown {
    const value = this.#one(this.#tag());
    // A view comes behind its memory.
    return value instanceof ArrayBuffer || value instanceof SharedArrayBuffer ? this.#viewOf(value) : value;
  }

  #one(tag: number): unknown {
    switch (tag) {
      case Tag.Undefined: return undefined;
      case Tag.Null: return null;
      case Tag.True: return true;
      case Tag.False: return false;
      case Tag.Int32: {
        const bits = this.#number();
        return (bits >>> 1) ^ -(bits & 1);
      }
      case Tag.Uint32: return this.#number();
      case Tag.Double: return this.#double();
      case Tag.BigInt: return this.#bigint();
      case Tag.Utf8: case Tag.OneByte: case Tag.TwoByte: return this.#text(tag);
      case Tag.Reference: {
        const id = this.#number();
        if (!this.#objects.has(id)) this.#fail();
        return this.#objects.get(id);
      }
    }
    const id = this.#nextId++;
    switch (tag) {
      case Tag.Object: {
        const object = this.#remember(id, {});
        this.#properties(object, Tag.EndObject);
        return object;
      }
      case Tag.Sparse: {
        const length = this.#number();
        const list = this.#remember(id, new Array(length));
        this.#properties(list, Tag.EndSparse);
        if (this.#number() !== length) this.#fail();
        return list;
      }
      case Tag.Dense: {
        const length = this.#number();
        if (length > this.#bytes.length - this.#at) this.#fail();
        const list = this.#remember(id, new Array(length));
        for (let index = 0; index < length; index++) {
          if (this.#peek() === Tag.Hole) this.#at++;
          else list[index] = this.#value();
        }
        this.#properties(list, Tag.EndDense);
        if (this.#number() !== length) this.#fail();
        return list;
      }
      case Tag.Date: return this.#remember(id, new Date(this.#double()));
      case Tag.TrueObject: return this.#remember(id, Object(true));
      case Tag.FalseObject: return this.#remember(id, Object(false));
      case Tag.NumberObject: return this.#remember(id, Object(this.#double()));
      case Tag.BigIntObject: return this.#remember(id, Object(this.#bigint()));
      case Tag.StringObject: return this.#remember(id, Object(this.#text()));
      case Tag.RegExp: {
        const source = this.#text();
        const flags = this.#number();
        return this.#remember(id, new RegExp(source, FLAGS.filter(([, bit]) => flags & bit).map(([flag]) => flag).join('')));
      }
      case Tag.Map: {
        const map = this.#remember(id, new Map());
        let count = 0;
        for (; this.#peek() !== Tag.EndMap; count += 2) map.set(this.#value(), this.#value());
        return this.#end(count), map;
      }
      case Tag.Set: {
        const set = this.#remember(id, new Set());
        let count = 0;
        for (; this.#peek() !== Tag.EndSet; count++) set.add(this.#value());
        return this.#end(count), set;
      }
      case Tag.Buffer: {
        const size = this.#number();
        const at = this.#skip(size);
        return this.#remember(id, this.#bytes.slice(at, at + size).buffer);
      }
      case Tag.ResizableBuffer: {
        const [size, most] = [this.#number(), this.#number()];
        if (size > most) this.#fail();
        const at = this.#skip(size);
        const memory = new (ArrayBuffer as any)(size, { maxByteLength: most }) as ArrayBuffer;
        new Uint8Array(memory).set(this.#bytes.subarray(at, at + size));
        return this.#remember(id, memory);
      }
      case Tag.TransferredBuffer: case Tag.SharedBuffer: {
        const memory = this.#transferred.get(this.#number());
        return memory ? this.#remember(id, memory) : this.#fail();
      }
      case Tag.Error: return this.#error(id);
      case Tag.Host: {
        if (!this._readHostObject) throw codedError(TypeError, 'ERR_METHOD_NOT_IMPLEMENTED', 'The _readHostObject() method is not implemented');
        const object = this._readHostObject();
        if (typeof object !== 'object' && typeof object !== 'function' || object === null) throw new TypeError('readHostObject must return an object');
        return this.#remember(id, object);
      }
      default: return this.#fail();
    }
  }

  #peek(): number {
    const tag = this.#tag();
    this.#at--;
    return tag;
  }

  #end(count: number): void {
    this.#tag();
    if (this.#number() !== count) this.#fail();
  }

  #properties(object: object, end: number): void {
    let count = 0;
    for (; this.#peek() !== end; count++) {
      const key = this.#value();
      if (typeof key !== 'string' && typeof key !== 'number') this.#fail();
      Object.defineProperty(object, key, { value: this.#value(), writable: true, enumerable: true, configurable: true });
    }
    this.#end(count);
  }

  #viewOf(memory: ArrayBuffer | SharedArrayBuffer): unknown {
    if (this.#at >= this.#bytes.length || this.#peek() !== Tag.View) return memory;
    this.#tag();
    const name = KINDS.get(this.#byte());
    const [offset, size] = [this.#number(), this.#number()];
    if (this.#version >= 14) this.#number();
    if (!name || offset + size > memory.byteLength) this.#fail();
    const Kind = global[name]!;
    const each = (Kind as any).BYTES_PER_ELEMENT ?? 1;
    if (offset % each || size % each) this.#fail();
    return this.#remember(this.#nextId++, new Kind(memory, offset, size / each));
  }

  #error(id: number): Error {
    let Kind = global['Error']!;
    let [message, stack]: (string | undefined)[] = [];
    let cause: { cause: unknown } | undefined;
    // Its cause may refer to it.
    const error = this.#remember(id, new Kind()) as Error;
    for (;;) {
      const tag = this.#byte();
      const name = ERROR_KINDS.get(tag);
      if (name) Kind = global[name]!;
      else if (tag === letter('m')) message = this.#text();
      else if (tag === letter('c')) cause = { cause: this.#value() };
      else if (tag === letter('s')) stack = this.#text();
      else if (tag === letter('.')) break;
      else this.#fail();
    }
    Object.setPrototypeOf(error, Kind.prototype);
    const hidden = (name: string, value: unknown) => Object.defineProperty(error, name, { value, writable: true, enumerable: false, configurable: true });
    if (message !== undefined) hidden('message', message);
    if (cause) hidden('cause', cause.cause);
    hidden('stack', stack);
    return error;
  }

  readHeader(): boolean {
    if (this.#bytes[this.#at] === Tag.Version) {
      this.#at++;
      this.#version = this.#at < this.#bytes.length ? this.#number() : 0;
    }
    if (this.#version > VERSION || !this.#version) throw new Error('Unable to deserialize cloned data due to invalid or unsupported version.');
    return true;
  }

  readValue(): unknown {
    return this.#value();
  }

  getWireFormatVersion(): number {
    return this.#version;
  }

  transferArrayBuffer(id: number, buffer: ArrayBuffer | SharedArrayBuffer): void {
    this.#transferred.set(id >>> 0, buffer);
  }

  readUint32(): number {
    return this.#number();
  }

  readUint64(): [high: number, low: number] {
    let value = 0n;
    for (let place = 0n; ; place += 7n) {
      const byte = this.#byte();
      value |= BigInt(byte & 0x7f) << place;
      if (byte < 0x80) break;
    }
    return [Number((value >> 32n) & 0xffff_ffffn), Number(value & 0xffff_ffffn)];
  }

  readDouble(): number {
    return this.#double();
  }

  /** Where the bytes are in the buffer. */
  _readRawBytes(size: number): number {
    return this.#skip(size);
  }
}

export const makeSerdes = () => ({ Serializer, Deserializer });
