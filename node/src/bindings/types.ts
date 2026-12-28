// `internalBinding('types')`: what something is inside of the engine, whatever it says about itself.

const { getPrototypeOf } = Object;
const toString = Object.prototype.toString;
const tagOf = (value: unknown): string => toString.call(value).slice(8, -1);
const isObject = (value: unknown): value is object => (typeof value === 'object' && value !== null) || typeof value === 'function';

/**
 * Finds out by calling a method that only works for the real thing. Nearly everything that is asked about is an
 * ordinary object, which needs no attempt.
 */
function brand(check: (value: any) => unknown): (value: unknown) => boolean {
  return (value) => {
    if (!isObject(value) || typeof value === 'function') return false;
    const prototype = getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === Array.prototype) return false;
    try {
      check(value);
      return true;
    } catch {
      return false;
    }
  };
}

const getter = (object: object, name: PropertyKey): ((value: unknown) => unknown) => {
  const { get } = Object.getOwnPropertyDescriptor(object, name)!;
  return (value) => get!.call(value);
};
const method = (act: Function, ...args: unknown[]) => (value: unknown) => act.call(value, ...args);

/** Objects of the language that have no `Symbol.toStringTag` of their own. The engine says what they are. */
const builtin = (name: string, check?: (value: any) => unknown) => {
  const isIt = check && brand(check);
  return (value: unknown): boolean => {
    if (!isObject(value)) return false;
    if (Symbol.toStringTag in value) return isIt ? isIt(value) : false;
    return tagOf(value) === name;
  };
};

/** Only the tag says it. */
const tagged = (name: string) => (value: unknown): boolean => isObject(value) && tagOf(value) === name;

const nothing = {};
const isArrayBuffer = brand(getter(ArrayBuffer.prototype, 'byteLength'));
const isSharedArrayBuffer = brand(getter(SharedArrayBuffer.prototype, 'byteLength'));
const isNumberObject = builtin('Number', method(Number.prototype.valueOf));
const isStringObject = builtin('String', method(String.prototype.valueOf));
const isBooleanObject = builtin('Boolean', method(Boolean.prototype.valueOf));
const isBigIntObject = brand(method(BigInt.prototype.valueOf));
const isSymbolObject = brand(method(Symbol.prototype.valueOf));

const AsyncFunction = getPrototypeOf(async () => {});
const GeneratorFunction = getPrototypeOf(function* () {});
const AsyncGeneratorFunction = getPrototypeOf(async function* () {});
const kindOf = (value: unknown): object | null => (typeof value === 'function' ? getPrototypeOf(value) : null);

/** Proxies that programs have made, with what is behind them. */
const proxies = new WeakMap<object, [target: object, handler: object]>();
export const proxyDetails = (value: object): [target: object, handler: object] | undefined => proxies.get(value);

/** The engine does not say what is a proxy, so programs get a constructor that remembers it. */
export function replaceProxy(): void {
  const EngineProxy = Proxy;
  const { revocable } = EngineProxy;
  const remember = <T extends object>(proxy: T, target: object, handler: object): T => {
    proxies.set(proxy, [target, handler]);
    return proxy;
  };
  const Replacement = {
    Proxy: function (target: object, handler: object) {
      if (!new.target) throw new TypeError("Constructor Proxy requires 'new'");
      return remember(new EngineProxy(target, handler), target, handler);
    },
  }.Proxy as unknown as ProxyConstructor;
  Object.defineProperty(Replacement, 'prototype', { value: undefined, writable: true });
  Object.defineProperty(Replacement, 'revocable', {
    value: (target: object, handler: object) => {
      const result = revocable(target, handler);
      remember(result.proxy, target, handler);
      return result;
    },
    writable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, 'Proxy', { value: Replacement, writable: true, configurable: true });
}

/** What `import * as` gives. The modules make these themselves, see modules.ts. */
export const namespaces = new WeakSet<object>();

const { isError } = Error as unknown as { isError?: (value: unknown) => boolean };

/** It can be the prototype of a promise, too. But only a call that changes the promise would tell. */
export const isPromise = (value: unknown): value is Promise<unknown> =>
  value instanceof Promise && value !== Promise.prototype && (tagOf(value) === 'Promise' || getPrototypeOf(value) !== Promise.prototype);

export const types = {
  isExternal: (_value: unknown) => false,
  isDate: builtin('Date', method(Date.prototype.getTime)),
  isArgumentsObject: builtin('Arguments'),
  isBigIntObject,
  isBooleanObject,
  isNumberObject,
  isStringObject,
  isSymbolObject,
  isBoxedPrimitive: (value: unknown) => isObject(value)
    && (isNumberObject(value) || isStringObject(value) || isBooleanObject(value) || isBigIntObject(value) || isSymbolObject(value)),
  isNativeError: (value: unknown): boolean => (isError ? isError(value) : value instanceof Error && tagOf(value) === 'Error'),
  isRegExp: builtin('RegExp', method(RegExp.prototype.exec, '')),
  isAsyncFunction: (value: unknown) => {
    const kind = kindOf(value);
    return kind === AsyncFunction || kind === AsyncGeneratorFunction;
  },
  isGeneratorFunction: (value: unknown) => {
    const kind = kindOf(value);
    return kind === GeneratorFunction || kind === AsyncGeneratorFunction;
  },
  isGeneratorObject: (value: unknown) => ['Generator', 'AsyncGenerator'].includes(isObject(value) ? tagOf(value) : ''),
  isPromise,
  isMap: brand(getter(Map.prototype, 'size')),
  isSet: brand(getter(Set.prototype, 'size')),
  isMapIterator: tagged('Map Iterator'),
  isSetIterator: tagged('Set Iterator'),
  isWeakMap: brand(method(WeakMap.prototype.has, nothing)),
  isWeakSet: brand(method(WeakSet.prototype.has, nothing)),
  isArrayBuffer,
  isDataView: brand(getter(DataView.prototype, 'byteLength')),
  isSharedArrayBuffer,
  isAnyArrayBuffer: (value: unknown) => isArrayBuffer(value) || isSharedArrayBuffer(value),
  isProxy: (value: unknown) => isObject(value) && proxies.has(value),
  isModuleNamespaceObject: (value: unknown) => isObject(value) && namespaces.has(value),
};
