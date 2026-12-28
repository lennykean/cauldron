// How strace writes values: numbers, strings, flags, structures and arrays.
//
// Everything here returns text and never throws, because a program can pass any
// address. What cannot be read is shown as an address, as strace does.

/** The first 64 KB of a program's memory are never mapped. */
const FIRST_ADDRESS = 0x1_0000;
/** From here on, addresses belong to another memory. */
const SHARED_WINDOW = 0xc000_0000;
/** Here a process has the place where its own memory goes on behind the shared window, see docs/machine.md. */
const BEHIND_AT = 20;
/** The only distance of far addresses that leads behind the shared window. */
const DISTANCE_BEHIND = 0x1000_0000;
const LAST_ADDRESS = 0x1_0000_0000;
/** Shared memory that is mapped twice has a second name, which is a multiple of `NAME` further up. */
const NAME = 2 ** 35;
const FIRST_NAME = 2 * NAME;
const LAST_NAME = 2 ** 47;
/** Here a process has the address of its table for far addresses, with an entry for each 64 MB, or 0. */
const TABLE_AT = 32;
const SLOT_SIZE = 2 ** 26;

/** What `Memory` needs to know about a program. `Tracee` in strace.ts explains it. */
export interface MemorySource {
  readonly memory: { readonly buffer: ArrayBufferLike };
  readShared?(address: number, length: number): Uint8Array | null;
}

export type AddressRange = readonly [start: number, end: number];

/** The memory of the program that made a call. */
export class Memory {
  readonly #source: MemorySource;
  /** Which addresses `readShared` is for. */
  readonly #shared: AddressRange;
  #buffer: ArrayBufferLike | undefined;
  #size = 0;
  /** Where the program's own memory goes on, if it does. */
  #behind = Infinity;

  constructor(source: MemorySource, shared: AddressRange = [SHARED_WINDOW, LAST_ADDRESS]) {
    this.#source = source;
    this.#shared = shared;
  }

  /** Has to be called now and then: a memory that has grown has a new buffer. */
  refresh(): void {
    this.#buffer = this.#source.memory.buffer;
    this.#size = Math.min(this.#buffer.byteLength, this.#shared[0]);
    this.#behind = this.#buffer.byteLength > SHARED_WINDOW ? new DataView(this.#buffer).getUint32(BEHIND_AT, true) : Infinity;
  }

  /** The bytes themselves if possible, so other threads may change them at any time. Null if there are none. */
  read(address: bigint, length: number): Struct | null {
    let start = Number(BigInt.asUintN(64, address));
    const place = start % NAME;
    const isName = start >= FIRST_NAME && start < LAST_NAME && place >= SHARED_WINDOW && place < LAST_ADDRESS;
    let far = start >= this.#shared[1] && start < LAST_NAME ? this.#farPlace(start) : null;
    if (far?.distance === 0 && isName) far = null;
    // A far address that the program does not have leads to the shared window.
    if (far !== null && far.place >= SHARED_WINDOW && !(far.distance === DISTANCE_BEHIND && far.place >= this.#behind)) return null;
    if (far !== null) start = far.place;
    else if (isName) start = place;
    const end = start + length;
    if (start < FIRST_ADDRESS || !(length >= 0) || end > this.#shared[1]) return null;
    const isBehind = start >= this.#behind && end <= this.#buffer!.byteLength;
    if (end <= this.#size || isBehind) return new Struct(new DataView(this.#buffer!, start, length), address);
    if (start < this.#shared[0]) return null;
    const bytes = this.#source.readShared?.(start, length);
    if (bytes?.length !== length) return null;
    return new Struct(new DataView(bytes.buffer, bytes.byteOffset, length), address);
  }

  /** Where a far address is, see docs/machine.md. `null` if the process has none. */
  #farPlace(address: number): { place: number; distance: number } | null {
    if (this.#size === 0) return null;
    const view = new DataView(this.#buffer!);
    const table = view.getUint32(TABLE_AT, true);
    const at = table + 4 * Math.floor(address / SLOT_SIZE);
    if (table === 0 || at + 4 > view.byteLength) return null;
    const entry = view.getUint32(at, true);
    if (entry === 0) return null;
    const place = (address % SLOT_SIZE + entry + LAST_ADDRESS - SLOT_SIZE) % LAST_ADDRESS;
    return { place, distance: (place - address % LAST_ADDRESS + LAST_ADDRESS) % LAST_ADDRESS };
  }

  /** The bytes up to a zero, but not more than `limit`. `ended` says whether there was one. */
  readText(address: bigint, limit: number): { bytes: Uint8Array; ended: boolean } | null {
    let bytes = this.read(address, limit)?.all();
    if (!bytes) {
      // The text may be right before the end of what can be read. Look at each page.
      const pages: Uint8Array[] = [];
      for (let done = 0; done < limit; ) {
        const start = BigInt.asUintN(64, address) + BigInt(done);
        const length = Math.min(limit - done, 4096 - Number(start & 4095n));
        const page = this.read(start, length)?.all();
        if (!page) return null;
        pages.push(page);
        done += length;
        if (page.includes(0)) break;
      }
      bytes = new Uint8Array(pages.reduce((sum, page) => sum + page.length, 0));
      let at = 0;
      for (const page of pages) {
        bytes.set(page, at);
        at += page.length;
      }
    }
    const end = bytes.indexOf(0);
    return { bytes: end < 0 ? bytes : bytes.subarray(0, end), ended: end >= 0 };
  }
}

/** A piece of a program's memory, to take fields from. All numbers are little-endian. */
export class Struct {
  readonly #view: DataView<ArrayBufferLike>;
  readonly address: bigint;

  constructor(view: DataView<ArrayBufferLike>, address: bigint) {
    this.#view = view;
    this.address = address;
  }

  get size(): number {
    return this.#view.byteLength;
  }

  u8(at: number): number {
    return this.#view.getUint8(at);
  }

  u16(at: number): number {
    return this.#view.getUint16(at, true);
  }

  /** A number in the byte order of networks, such as a port. */
  net16(at: number): number {
    return this.#view.getUint16(at);
  }

  net32(at: number): number {
    return this.#view.getUint32(at);
  }

  i16(at: number): number {
    return this.#view.getInt16(at, true);
  }

  u32(at: number): number {
    return this.#view.getUint32(at, true);
  }

  i32(at: number): number {
    return this.#view.getInt32(at, true);
  }

  u64(at: number): bigint {
    return this.#view.getBigUint64(at, true);
  }

  i64(at: number): bigint {
    return this.#view.getBigInt64(at, true);
  }

  /** A copy of some bytes. */
  bytes(at: number, length: number): Uint8Array {
    const { buffer, byteOffset } = this.#view;
    return new Uint8Array(buffer, byteOffset + at, length).slice();
  }

  all(): Uint8Array {
    return this.bytes(0, this.size);
  }

  /** A structure inside of this one. */
  part(at: number, length: number): Struct {
    const { buffer, byteOffset } = this.#view;
    return new Struct(new DataView(buffer, byteOffset + at, length), this.address + BigInt(at));
  }

  /** The same with zeros behind it, for structures that programs may give in part. */
  padded(size: number): Struct {
    const bytes = new Uint8Array(size);
    bytes.set(this.all());
    return new Struct(new DataView(bytes.buffer), this.address);
  }
}

// --- Numbers ---------------------------------------------------------------------------

/** The lower 32 bits, for parameters that are an `unsigned int`. */
export const low = (value: bigint): number => Number(BigInt.asUintN(32, value));

/** The lower 32 bits, for parameters that are an `int`. */
export const int = (value: bigint): number => Number(BigInt.asIntN(32, value));

/** C's `%#x`: zero has no prefix. */
export function hex(value: number | bigint): string {
  if (!value) return '0';
  return `0x${(value < 0 ? BigInt.asUintN(64, BigInt(value)) : value).toString(16)}`;
}

/** C's `%#o`, with at least three digits: `0644`, `000`. */
export const octal = (value: number): string => (value ? `0${value.toString(8)}`.padStart(3, '0') : '000');

export function pointer(address: bigint): string {
  return address === 0n ? 'NULL' : `0x${BigInt.asUintN(64, address).toString(16)}`;
}

/** A user, group or similar, where -1 means none. */
export const id = (value: number): string => ((value | 0) === -1 ? '-1' : String(value >>> 0));

// --- Strings ---------------------------------------------------------------------------

const ESCAPES: readonly string[] = Array.from({ length: 256 }, (_, byte) => {
  const character = String.fromCharCode(byte);
  const named = '\f\n\r\t\v'.indexOf(character);
  if (named >= 0) return `\\${'fnrtv'[named]}`;
  if (character === '"' || character === '\\') return `\\${character}`;
  return byte >= 32 && byte < 127 ? character : `\\${byte.toString(8)}`;
});

const isOctalDigit = (byte: number) => byte >= 48 && byte < 56;
/** Whether a byte is written as an octal number with fewer than three digits. */
const isShortNumber = (byte: number) => byte < 9 || (byte > 13 && byte < 32);

/** Bytes in quotes, as a C string. */
export function quote(bytes: Uint8Array, length = bytes.length): string {
  let text = '"';
  for (let at = 0; at < length; at++) {
    const byte = bytes[at];
    // An octal number has at most three digits, so a digit after it would change it.
    if (isShortNumber(byte) && at + 1 < length && isOctalDigit(bytes[at + 1])) {
      text += `\\${byte.toString(8).padStart(3, '0')}`;
    } else {
      text += ESCAPES[byte];
    }
  }
  return `${text}"`;
}

/** Bytes in quotes, all of them in hexadecimal. */
export function quoteHex(bytes: Uint8Array): string {
  let text = '"';
  for (const byte of bytes) text += `\\x${byte.toString(16).padStart(2, '0')}`;
  return `${text}"`;
}

/** An array of characters that has a zero at the end, unless it is full. */
export function quoteField(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  // The last byte should have been the zero, so it does not count.
  return end < 0 ? `${quote(bytes, bytes.length - 1)}...` : quote(bytes, end);
}

/** Six bytes of a network card, `02:42:ac:11:00:02`. */
export const macAddress = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(':');

/** C's `%#0*x`: zeros after the prefix, which counts for the width. Zero has no prefix. */
export function padded(value: number | bigint, width: number): string {
  const digits = value.toString(16);
  return value ? `0x${digits.padStart(width - 2, '0')}` : digits.padStart(width, '0');
}

export const ipv4 = (bytes: Uint8Array): string => bytes.join('.');

/** An address as `inet_ntop` writes it: the longest run of zeros becomes `::`. */
export function ipv6(bytes: Uint8Array): string {
  const groups = Array.from({ length: 8 }, (_, index) => (bytes[2 * index] << 8) | bytes[2 * index + 1]);
  let start = -1;
  let length = 1;
  for (let from = 0; from < 8; from++) {
    let to = from;
    while (to < 8 && groups[to] === 0) to++;
    if (to - from > length) [start, length] = [from, to - from];
    from = to;
  }
  const isMapped = start === 0 && (length === 6 || (length === 5 && groups[5] === 0xffff));
  const parts = groups.slice(0, isMapped ? 6 : 8).map((group) => group.toString(16));
  if (isMapped) parts.push(ipv4(bytes.subarray(12)));
  if (start < 0) return parts.join(':');
  return `${parts.slice(0, start).join(':')}::${parts.slice(start + length).join(':')}`;
}

// --- Names -----------------------------------------------------------------------------

type Values = Readonly<Record<string, number | bigint>>;

/** How many texts are kept. Programs use the same few flags again and again. */
const CACHE_SIZE = 500;

/** Constants of which a value is one. The first name of a number wins. */
export class Names {
  readonly #values: Values;
  readonly #unknown: string | null;
  #names: Map<number, string> | undefined;

  constructor(unknown: string | null, values: Values) {
    this.#unknown = unknown;
    this.#values = values;
  }

  find(value: number | bigint): string | undefined {
    if (!this.#names) {
      this.#names = new Map();
      for (const [name, number] of Object.entries(this.#values)) {
        if (!this.#names.has(Number(number))) this.#names.set(Number(number), name);
      }
    }
    return this.#names.get(Number(value));
  }

  show(value: number | bigint): string {
    return this.find(value) ?? this.comment(hex(value));
  }

  /** For values that are decimal if they have no name. */
  showDecimal(value: number | bigint): string {
    return this.find(value) ?? this.comment(String(value));
  }

  /** Adds what kind of name is missing. */
  comment(value: string): string {
    return this.#unknown === null ? value : `${value} /* ${this.#unknown} */`;
  }

  /** The number first, and what it means as a comment. */
  explain(value: number): string {
    return `${value} /* ${this.find(value >>> 0) ?? this.#unknown} */`;
  }
}

/** Constants that are combined with `|`. They are looked for in this order. */
export class Flags {
  readonly #values: Values;
  readonly #unknown: string | null;
  readonly #cache = new Map<number | bigint, string>();
  #names: [string, bigint][] | undefined;
  #part: Flags | undefined;

  constructor(unknown: string | null, values: Values) {
    this.#unknown = unknown;
    this.#values = values;
  }

  show(value: number | bigint): string {
    let text = this.#cache.get(value);
    if (text === undefined) {
      const { names, rest } = this.#split(value);
      if (rest || (names.length === 0 && this.#unknown !== null)) names.push(hex(rest));
      text = names.join('|');
      if (rest && names.length === 1 && this.#unknown !== null) text += ` /* ${this.#unknown} */`;
      if (this.#cache.size >= CACHE_SIZE) this.#cache.clear();
      this.#cache.set(value, text);
    }
    return text;
  }

  #split(value: number | bigint): { names: string[]; rest: bigint } {
    this.#names ??= Object.entries(this.#values).map(([name, flag]) => [name, BigInt(flag)]);
    const names: string[] = [];
    let rest = BigInt.asUintN(64, BigInt(value));
    for (const [name, flag] of this.#names) {
      if (rest !== flag && (flag === 0n || (rest & flag) !== flag)) continue;
      names.push(name);
      rest &= ~flag;
      if (rest === 0n) break;
    }
    return { names, rest };
  }

  /** The same names for a value that is only a part of an argument. Nothing says what is unknown, and 0 is empty. */
  get part(): Flags {
    return (this.#part ??= new Flags(null, this.#values));
  }
}

export const names = (unknown: string | null, values: Values): Names => new Names(unknown, values);
export const flags = (unknown: string | null, values: Values): Flags => new Flags(unknown, values);

/** Names that are numbered from `start` on. A `-` is a number without a name. */
export function list(text: string, start = 0): Values {
  const values: Record<string, number> = {};
  text.trim().split(/\s+/).forEach((name, index) => {
    if (name !== '-') values[name] = start + index;
  });
  return values;
}

// --- Calls and their arguments -----------------------------------------------------------

/** One call, for the functions that print its arguments. */
export interface Call {
  readonly number: number;
  readonly args: readonly bigint[];
  /** The result once the call has returned, and 0 before that. */
  readonly result: bigint;
  /** The error number, or 0. */
  readonly error: number;
  readonly memory: Memory;
  /** For the few structures that differ. */
  readonly isArm: boolean;
  /** How much of a string to show. */
  readonly strings: number;
  /** Show everything, not only what is usually interesting. */
  readonly verbose: boolean;
  /** The process, for the few values that name it. */
  readonly pid: number;
  /** What `keeping` of the call has returned: something from before the call. */
  readonly kept: unknown;
  /** The protocol, if a file descriptor is known to be a netlink socket. */
  netlinkProtocol(fd: number): number | undefined;
}

/** Prints an argument. Null means that strace leaves it out. */
export type Show = (value: bigint, call: Call) => string | null;

/** An argument that can only be printed when the call has returned, because the call writes it. */
export interface Late {
  late: Show;
  /** The part that can be printed before the call. `late` adds to it. */
  first?: Show;
}

export type Argument = Show | Late;

export const late = (show: Show, first?: Show): Late => ({ late: show, first });

/** Reads a structure that was there before the call. */
export const readAnyway = (call: Call, address: bigint, size: number): Struct | null =>
  address === 0n ? null : call.memory.read(address, size);

/** Reads a structure, unless the call has failed: then it wrote nothing. */
export const readStruct = (call: Call, address: bigint, size: number): Struct | null =>
  call.error ? null : readAnyway(call, address, size);

/**
 * Prints a structure, or its address if there is nothing to see. With `readAnyway`, also
 * after an error.
 */
export function struct(size: number, show: (at: Struct, call: Call) => string, read = readStruct): Show {
  return (address, call) => {
    const at = read(call, address, size);
    return at ? show(at, call) : pointer(address);
  };
}

/** The same for a structure that the call writes. */
export const written = (size: number, show: (at: Struct, call: Call) => string): Late => late(struct(size, show));

export const unlessFailed =
  (show: Show): Show =>
  (value, call) =>
    call.error ? pointer(value) : show(value, call);

/** An array of `count` structures. It stops at the limit for strings, and at what cannot be read. */
export function array(
  call: Call,
  start: bigint,
  count: number,
  size: number,
  show: (item: Struct, index: number) => string,
  read = readStruct,
): string {
  if (start === 0n) return 'NULL';
  if (count <= 0) return '[]';
  if (Number(start) + count * size >= 2 ** 64) return pointer(start);
  const limit = call.verbose ? Infinity : call.strings;
  const items: string[] = [];
  for (let index = 0; index < count; index++) {
    const address = start + BigInt(index * size);
    const item = read(call, address, size);
    if (!item && index === 0) return pointer(start);
    if (!item) {
      items.push(`... /* ${pointer(address)} */`);
      break;
    }
    if (index >= limit) {
      items.push('...');
      break;
    }
    items.push(show(item, index));
  }
  return `[${items.join(', ')}]`;
}

/** An array that is part of a structure, so it can be read. */
export function localArray(call: Call, items: readonly string[]): string {
  const limit = call.verbose ? Infinity : call.strings;
  return `[${(items.length > limit ? [...items.slice(0, limit), '...'] : items).join(', ')}]`;
}

/** A string of `length` bytes. */
export function buffer(call: Call, address: bigint, length: bigint | number): string {
  if (address === 0n) return 'NULL';
  const all = BigInt.asUintN(64, BigInt(length));
  if (all === 0n) return '""';
  const isCut = all > BigInt(call.strings);
  // One more byte has to be readable, because strace looks at it.
  const bytes = call.memory.read(address, isCut ? call.strings + 1 : Number(all));
  if (!bytes) return pointer(address);
  return isCut ? `${quote(bytes.bytes(0, call.strings))}...` : quote(bytes.all());
}

/** The same with all bytes in hexadecimal. */
export function hexBuffer(call: Call, address: bigint, length: bigint | number): string {
  if (address === 0n) return 'NULL';
  const all = BigInt.asUintN(64, BigInt(length));
  if (all === 0n) return '""';
  const isCut = all > BigInt(call.strings);
  const bytes = call.memory.read(address, isCut ? call.strings + 1 : Number(all));
  if (!bytes) return pointer(address);
  return isCut ? `${quoteHex(bytes.bytes(0, call.strings))}...` : quoteHex(bytes.all());
}

/** A string that ends with a zero. */
export function text(call: Call, address: bigint, limit = call.strings): string {
  if (address === 0n) return 'NULL';
  const found = call.memory.readText(address, limit + 1);
  if (!found) return pointer(address);
  return found.ended ? quote(found.bytes) : `${quote(found.bytes, limit)}...`;
}

/** A number behind an address: `[5]`. */
export const indirect = (size: number, show: (at: Struct, call: Call) => string): Show =>
  struct(size, (at, call) => `[${show(at, call)}]`);

/** Arguments that many calls have. */
export const arg = {
  int: (value) => String(int(value)),
  unsigned: (value) => String(low(value)),
  long: (value) => BigInt.asIntN(64, value).toString(),
  size: (value) => BigInt.asUintN(64, value).toString(),
  hex: (value) => hex(BigInt.asUintN(64, value)),
  hex32: (value) => hex(low(value)),
  id: (value) => id(low(value)),
  pointer,
  fd: (value) => String(int(value)),
  /** Where relative paths start. */
  directory: (value) => (int(value) === -100 ? 'AT_FDCWD' : String(int(value))),
  text: (value, call) => text(call, value),
  /** A path is short enough to show all of it. */
  path: (value, call) => {
    if (value === 0n) return 'NULL';
    const found = call.memory.readText(value, 4096);
    if (!found) return pointer(value);
    return found.ended ? quote(found.bytes) : `${quote(found.bytes, 4095)}...`;
  },
} satisfies Record<string, Show>;

/** A constant in the lower 32 bits. */
export const one =
  (constants: Names): Show =>
  (value) =>
    constants.show(low(value));

/** Flags in the lower 32 bits. */
export const some =
  (constants: Flags): Show =>
  (value) =>
    constants.show(low(value));

/** Flags in all 64 bits. */
export const someLong =
  (constants: Flags): Show =>
  (value) =>
    constants.show(BigInt.asUintN(64, value));

/** A string whose length is another argument. */
export const bytesOf =
  (length: number): Show =>
  (value, call) =>
    buffer(call, value, call.args[length]);

/** What a call has read: as many bytes as its result says. */
export const bytesRead: Late = late(unlessFailed((value, call) => buffer(call, value, call.result)));

// --- The table of calls ------------------------------------------------------------------

/** What a call looks like. */
export class Shape {
  readonly name: string;
  readonly args: readonly Argument[] | ((call: Call) => readonly Argument[]);
  result: ((call: Call) => string) | undefined;
  /** Whether the call can wait, so that one wants to see it before it has ended. */
  waits: ((call: Call) => boolean) | undefined;
  keeps: ((call: Call) => unknown) | undefined;

  constructor(name: string, args: Shape['args']) {
    this.name = name;
    this.args = args;
  }

  /** How to print a result that is not an error. Without this, it is a decimal number. */
  returns(show: (call: Call) => string): this {
    this.result = show;
    return this;
  }

  waiting(when: (call: Call) => boolean = () => true): this {
    this.waits = when;
    return this;
  }

  /** Reads something before the call that is needed after it. `call.kept` has it then. */
  keeping(what: (call: Call) => unknown): this {
    this.keeps = what;
    return this;
  }
}

/** Calls by number. */
export type Calls = Record<number, Shape>;

export const call = (name: string, ...args: Argument[]): Shape => new Shape(name, args);

/** For a call whose arguments depend on one of them. */
export const callBy = (name: string, args: (call: Call) => readonly Argument[]): Shape => new Shape(name, args);

/** For results that are addresses. The upper half of 32-bit addresses can arrive as negative numbers. */
export const asPointer = ({ result }: Call): string => hex(result < 0n ? BigInt.asUintN(32, result) : result);

/** Adds an explanation in parentheses. */
export const explained = ({ result }: Call, text: string | undefined | null): string =>
  text ? `${result} (${text})` : String(result);
