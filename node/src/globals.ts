// Takes away what a browser has and Node does not. Packages look for these to find out where they run, and would take
// another way. This is no wall: a program that wants to find more of the browser can.

/** What the language itself brings, and what Node keeps of V8. */
const KEPT = new Set(`Object Function Array Number parseFloat parseInt Infinity NaN undefined Boolean String Symbol Date Promise
RegExp Error AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError SuppressedError globalThis
JSON Math Intl ArrayBuffer Atomics Uint8Array Int8Array Uint16Array Int16Array Uint32Array Int32Array Float16Array
Float32Array Float64Array Uint8ClampedArray BigUint64Array BigInt64Array DataView Map BigInt Set Iterator WeakMap WeakSet
WeakRef Proxy Reflect FinalizationRegistry SharedArrayBuffer DisposableStack AsyncDisposableStack decodeURI
decodeURIComponent encodeURI encodeURIComponent escape unescape eval isFinite isNaN console WebAssembly`.split(/\s+/));

/**
 * Removes them from the global object and everything that it inherits from. A few of what it inherits cannot be removed.
 * These are hidden behind an empty one that no loop over the names finds. Returns them.
 */
export function clearGlobals(): string[] {
  const left: string[] = [];
  for (let object: object = globalThis; object !== Object.prototype; object = Object.getPrototypeOf(object)) {
    for (const name of Reflect.ownKeys(object)) {
      if (object === globalThis && KEPT.has(String(name))) continue;
      if (Reflect.deleteProperty(object, name)) continue;
      left.push(String(name));
      if (object !== globalThis) Object.defineProperty(globalThis, name, { value: undefined, enumerable: false, configurable: true, writable: true });
    }
  }
  return left;
}
