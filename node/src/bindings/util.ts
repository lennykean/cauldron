// `internalBinding('util')`: node_util.cc and node_dotenv.cc.

import { call, view } from '../door.ts';
import { description, environment, privateSymbols } from '../environment.ts';
import { SMALL, SYS } from '../system.ts';
import { framesAbove } from '../stacks.ts';
import { isPromise, proxyDetails, types } from './types.ts';

const { ownKeys, defineProperty } = Reflect;

/** `uv_guess_handle`, as the number of the name in `handleTypes` of lib/internal/util.js. */
export const Handle = { Tcp: 0, Tty: 1, Udp: 2, File: 3, Pipe: 4, Unknown: 5 } as const;

const TIOCGWINSZ = 0x5413;
export const isTerminal = (fd: number): boolean => call(SYS.ioctl, fd, TIOCGWINSZ, SMALL) === 0;

export function guessHandleType(fd: number): number {
  if (fd < 0) return Handle.Unknown;
  if (isTerminal(fd)) return Handle.Tty;
  if (call(SYS.newfstatat, fd, emptyPath(), SMALL, 0x1000) < 0) return Handle.Unknown;
  switch (view.getUint32(SMALL + 16, true) & 0o170000) {
    case 0o100000:
    case 0o020000: return Handle.File;
    case 0o010000: return Handle.Pipe;
    case 0o140000: break;
    default: return Handle.Unknown;
  }
  const type = socketOption(fd, 3); // SO_TYPE
  const family = socketOption(fd, 39); // SO_DOMAIN
  if (type === 1) return family === 2 || family === 10 ? Handle.Tcp : family === 1 ? Handle.Pipe : Handle.Unknown;
  return type === 2 && (family === 2 || family === 10) ? Handle.Udp : Handle.Unknown;
}

/** An empty text, for calls that can take an open file instead of a path. */
function emptyPath(): number {
  view.setUint8(SMALL + 255, 0);
  return SMALL + 255;
}

function socketOption(fd: number, option: number): number {
  view.setUint32(SMALL + 8, 4, true);
  return call(SYS.getsockopt, fd, 1, option, SMALL, SMALL + 8) < 0 ? -1 : view.getInt32(SMALL, true);
}

/** Arrays of this kind are large enough that looking for other properties would take seconds. */
const MANY = 200_000;

const Filter = { All: 0, OnlyEnumerable: 2, SkipSymbols: 16 } as const;

function getOwnNonIndexProperties(object: object, filter: number): PropertyKey[] {
  if (ArrayBuffer.isView(object) && (object as Uint8Array).length > MANY) return [];
  const { length } = object as ArrayLike<unknown>;
  // Indices come first.
  const isIndexed = Array.isArray(object) || (ArrayBuffer.isView(object) && !(object instanceof DataView));
  const keys = ownKeys(object).filter((key) => {
    if (typeof key === 'symbol') return !(filter & Filter.SkipSymbols);
    return !(isIndexed && /^(?:0|[1-9]\d*)$/.test(key) && (Number(key) < length || Number(key) < 0xffff_ffff));
  });
  return filter & Filter.OnlyEnumerable ? keys.filter((key) => Object.prototype.propertyIsEnumerable.call(object, key)) : keys;
}

function getConstructorName(object: object): string {
  for (let from: object | null = object; from; from = Object.getPrototypeOf(from)) {
    const constructor = Object.getOwnPropertyDescriptor(from, 'constructor')?.value;
    if (typeof constructor === 'function' && constructor.name) return constructor.name;
  }
  return Object.prototype.toString.call(object).slice(8, -1);
}

function defineLazyProperties(target: object, id: string, keys: string[], enumerable = true): void {
  for (const key of keys) {
    defineProperty(target, key, {
      enumerable,
      configurable: true,
      get() {
        const value = environment.requireBuiltin(id)[key];
        defineProperty(target, key, { value, writable: true, enumerable, configurable: true });
        return value;
      },
      set(value) {
        defineProperty(target, key, { value, writable: true, enumerable, configurable: true });
      },
    });
  }
}

export function sleep(milliseconds: number): void {
  view.setBigInt64(SMALL, BigInt(Math.floor(milliseconds / 1000)), true);
  view.setBigInt64(SMALL + 8, BigInt(milliseconds % 1000) * 1_000_000n, true);
  // The rest of the time goes to the same place.
  while (call(SYS.nanosleep, SMALL, SMALL) === -4);
}

/** Reads the lines of an `.env` file: `Dotenv::ParseContent`. */
export function parseEnv(content: string): Record<string, string> {
  const values: Record<string, string> = {};
  const text = content.replaceAll('\r', '');
  const line = /^[ \t]*(?:export[ \t]+)?([^=#\n]*?)[ \t]*=[ \t]*/gm;
  for (let match; (match = line.exec(text)); ) {
    const name = match[1]!.trim();
    let at = line.lastIndex;
    let value: string;
    const quote = text[at];
    const close = quote === '"' || quote === "'" || quote === '`' ? text.indexOf(quote, at + 1) : -1;
    if (close > 0) {
      value = text.slice(at + 1, close);
      if (quote === '"') value = value.replaceAll('\\n', '\n');
      at = close + 1;
    } else {
      const end = text.indexOf('\n', at);
      value = text.slice(at, end < 0 ? undefined : end);
      const comment = value.indexOf('#');
      if (comment >= 0) value = value.slice(0, comment);
      value = value.trim();
      if (value && value[0] === value.at(-1) && value.length > 1 && /["'`]/.test(value[0]!)) value = value.slice(1, -1);
    }
    if (name) values[name] = value;
    const next = text.indexOf('\n', at);
    if (next < 0) break;
    line.lastIndex = next + 1;
  }
  return values;
}

const pending = description.utilConstants.kPending;

/** Promises that somebody has made known, with what they hold. The engine tells nobody else. */
const known = new WeakMap<object, [state: number, value: unknown]>();
export const rememberPromise = (promise: object, state: number, value: unknown): void => void known.set(promise, [state, value]);

export const silenced = new WeakSet<object>();

export const makeUtil = () => ({
  constants: description.utilConstants,
  privateSymbols,
  shouldAbortOnUncaughtToggle: new Uint32Array(1),
  getOwnNonIndexProperties,
  getConstructorName,
  getExternalValue: () => 0n,
  getPromiseDetails: (promise: unknown) => (isPromise(promise) ? known.get(promise) ?? [pending] : undefined),
  getProxyDetails(proxy: object, isFull = true) {
    const details = proxyDetails(proxy);
    return details && (isFull ? details : details[0]);
  },
  getCallerLocation() {
    const frame = framesAbove(binding.getCallerLocation, 2)[1];
    return frame && [frame.getLineNumber(), frame.getColumnNumber(), frame.getScriptNameOrSourceURL()];
  },
  previewEntries: (_object: unknown, isIterator?: boolean) => (isIterator ? [[], false] : []),
  getCallSites: (count: number) => framesAbove(binding.getCallSites, count + 1).slice(1).map((frame) => ({
    __proto__: null,
    functionName: frame.getFunctionName() ?? '',
    scriptId: frame.getScriptHash?.() ?? '0',
    scriptName: frame.getFileName() ?? '',
    lineNumber: frame.getLineNumber(),
    columnNumber: frame.getColumnNumber(),
    column: frame.getColumnNumber(),
  })),
  isInsideNodeModules(limit = 10) {
    for (const frame of framesAbove(binding.isInsideNodeModules, limit)) {
      const file = frame.getFileName();
      if (file && !file.startsWith('node:')) return file.includes('/node_modules/');
    }
    return false;
  },
  defineLazyProperties,
  sleep,
  parseEnv,
  arrayBufferViewHasBuffer: () => true,
  getSharedArrayBufferGrowable: (buffer: SharedArrayBuffer) => (buffer as unknown as { growable: boolean }).growable,
  constructSharedArrayBuffer: (length: number) => new SharedArrayBuffer(length),
  markPromiseAsHandled(promise: Promise<unknown>) {
    silenced.add(promise);
    promise.then(undefined, () => {});
  },
  guessHandleType,
  isArrayBuffer: types.isArrayBuffer,
  isArrayBufferView: ArrayBuffer.isView,
  isAsyncFunction: types.isAsyncFunction,
  isDataView: types.isDataView,
  isDate: types.isDate,
  isExternal: types.isExternal,
  isMap: types.isMap,
  isMapIterator: types.isMapIterator,
  isNativeError: types.isNativeError,
  isPromise,
  isRegExp: types.isRegExp,
  isSet: types.isSet,
  isSetIterator: types.isSetIterator,
  isTypedArray: (value: unknown) => ArrayBuffer.isView(value) && !(value instanceof DataView),
  isUint8Array: (value: unknown) => value instanceof Uint8Array,
  isAnyArrayBuffer: types.isAnyArrayBuffer,
});

const binding: ReturnType<typeof makeUtil> = makeUtil();
export const utilBinding = binding;
