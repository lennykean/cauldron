/**
 * Lets one thread use an object of another: `serve` on one side of a `MessagePort`, and `connect` on
 * the other. The engine reaches a machine or an image store in another thread like this.
 *
 * All methods of the object are asynchronous. Arguments and results are plain data, and these:
 *
 * - `Uint8Array`, and streams of them. They move to the other thread.
 * - Functions as arguments, such as `progress`. They can be called until the method has returned, or
 *   until the caller aborts it.
 * - An `AbortSignal` as an argument.
 * - Objects with methods as results, such as a `ProcessHandle`. They stay where they are. Whoever
 *   gets one calls its method `release` when nobody needs it any more.
 */

/** A value on its way. */
type Packed =
  | { data: unknown }
  /** A function. The number says which argument it was. */
  | { callback: number }
  | { isAborted: boolean }
  /** An object that stays where it is, with the fields that are not methods. */
  | { object: number; methods: string[]; data: Record<string, unknown> };

type Message =
  /** Always the first one: what the object can do. */
  | { type: 'methods'; methods: string[] }
  | { type: 'call'; id: number; object: number; method: string; args: Packed[] }
  | { type: 'result'; id: number; value: Packed }
  | { type: 'error'; id: number; error: { name: string; message: string; stack?: string; code?: unknown; kind?: unknown; port?: unknown } }
  | { type: 'callback'; id: number; argument: number; values: unknown[] }
  | { type: 'abort'; id: number }
  | { type: 'release'; object: number };

type Method = (...args: unknown[]) => unknown;
type Methods = Record<string, Method>;

/** The object that `serve` was called with. */
const FIRST = 0;

const isStream = (value: unknown): value is ReadableStream | WritableStream => value instanceof ReadableStream || value instanceof WritableStream;
const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** The names of all methods, also those from classes. */
function methodsOf(object: object): string[] {
  const names = new Set<string>();
  for (let at = object; at && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
    for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(at))) {
      if (typeof value === 'function' && name !== 'constructor') names.add(name);
    }
  }
  return [...names];
}

/** Prepares data. What moves to the other thread is added to `transfer`. */
function pack(value: unknown, transfer: Transferable[]): unknown {
  if (value instanceof Uint8Array) {
    // The bytes can be a small part of something large, or belong to somebody who still needs them.
    const copy = new Uint8Array(value);
    transfer.push(copy.buffer);
    return copy;
  }
  if (isStream(value)) {
    transfer.push(value);
    return value;
  }
  // Nothing is deeper than that.
  return isPlain(value) ? Object.fromEntries(Object.entries(value).map(([name, field]) => [name, field instanceof Uint8Array || isStream(field) ? pack(field, transfer) : field])) : value;
}

/** Answers the calls that arrive at a port, until the port is closed. */
export function serve(port: MessagePort, target: object): void {
  const objects = new Map<number, object>([[FIRST, target]]);
  const running = new Map<number, AbortController>();
  let next = FIRST + 1;
  const post = (message: Message, transfer: Transferable[] = []) => port.postMessage(message, transfer);

  function packResult(value: unknown, transfer: Transferable[]): Packed {
    const methods = typeof value === 'object' && value !== null && !(value instanceof Uint8Array) && !isStream(value) && !Array.isArray(value) ? methodsOf(value) : [];
    if (methods.length === 0) return { data: pack(value, transfer) };
    const object = next++;
    objects.set(object, value as object);
    const data: Record<string, unknown> = {};
    for (const name in value as object) if (!methods.includes(name)) data[name] = (value as Record<string, unknown>)[name];
    // A class can have its fields as getters, which the loop above does not see.
    if ('pid' in (value as object)) data.pid = (value as { pid: unknown }).pid;
    return { object, methods, data };
  }

  async function call({ id, object, method, args }: Message & { type: 'call' }): Promise<void> {
    const abort = new AbortController();
    running.set(id, abort);
    const unpack = (packed: Packed): unknown => {
      if ('callback' in packed) return (...values: unknown[]) => running.has(id) && post({ type: 'callback', id, argument: packed.callback, values });
      if ('isAborted' in packed) {
        if (packed.isAborted) abort.abort();
        return abort.signal;
      }
      return packed.data;
    };
    try {
      const target = objects.get(object) as Methods | undefined;
      if (!target) throw new Error('This object was released');
      const value = await target[method]!(...args.map(unpack));
      running.delete(id);
      const transfer: Transferable[] = [];
      post({ type: 'result', id, value: packResult(value, transfer) }, transfer);
    } catch (reason) {
      running.delete(id);
      const error = reason instanceof Error ? reason : new Error(String(reason));
      const { name, message, stack, code, kind, port } = error as Error & { code?: unknown; kind?: unknown; port?: unknown };
      post({ type: 'error', id, error: { name, message, stack, code, kind, port } });
    }
  }

  port.onmessage = ({ data: message }: MessageEvent<Message>) => {
    if (message.type === 'call') void call(message);
    else if (message.type === 'abort') running.get(message.id)?.abort();
    else if (message.type === 'release') {
      const object = objects.get(message.object);
      objects.delete(message.object);
      if (object && 'release' in object && typeof object.release === 'function') object.release();
    }
  };
  post({ type: 'methods', methods: methodsOf(target) });
}

/**
 * Resolves to an object with the same methods as the one on the other side. A method that is missing
 * there is missing here too.
 */
export function connect<T extends object>(port: MessagePort): Promise<T> {
  const { promise, resolve } = Promise.withResolvers<T>();
  const waiting = new Map<number, PromiseWithResolvers<unknown> & { args: unknown[]; signal: AbortSignal | undefined }>();
  let next = 1;
  let failure: Error | undefined;
  const post = (message: Message, transfer: Transferable[] = []) => port.postMessage(message, transfer);

  function call(object: number, method: string, args: unknown[]): Promise<unknown> {
    if (failure) return Promise.reject(failure);
    const id = next++;
    const signal = args.find((arg) => arg instanceof AbortSignal);
    const call = { ...Promise.withResolvers<unknown>(), args, signal };
    const transfer: Transferable[] = [];
    const packed = args.map((arg, index): Packed => {
      if (typeof arg === 'function') return { callback: index };
      if (arg instanceof AbortSignal) return { isAborted: arg.aborted };
      return { data: pack(arg, transfer) };
    });
    waiting.set(id, call);
    const abort = () => post({ type: 'abort', id });
    signal?.addEventListener('abort', abort);
    post({ type: 'call', id, object, method, args: packed }, transfer);
    return call.promise.finally(() => signal?.removeEventListener('abort', abort));
  }

  const methods = (object: number, names: string[]): Methods =>
    Object.fromEntries(names.filter((name) => object === FIRST || name !== 'release').map((name) => [name, (...args: unknown[]) => call(object, name, args)]));

  function unpack(packed: Packed): unknown {
    if ('object' in packed) return { ...packed.data, ...methods(packed.object, packed.methods), release: () => post({ type: 'release', object: packed.object }) };
    return 'data' in packed ? packed.data : undefined;
  }

  port.onmessage = ({ data: message }: MessageEvent<Message>) => {
    if (message.type === 'methods') return resolve(methods(FIRST, message.methods) as T);
    if (!('id' in message)) return;
    const call = waiting.get(message.id);
    if (!call) return;
    if (message.type === 'callback') {
      // This can have been on its way when the caller gave up. The function can be gone by now.
      if (!call.signal?.aborted) (call.args[message.argument] as Method)(...message.values);
      return;
    }
    waiting.delete(message.id);
    if (message.type === 'result') call.resolve(unpack(message.value));
    else if (message.type === 'error') {
      const given = Object.entries(message.error).filter(([, value]) => value !== undefined);
      call.reject(Object.assign(new Error(message.error.message), Object.fromEntries(given)));
    }
  };
  // Node tells when the other thread is gone. In a browser, whoever started that thread has to know.
  port.addEventListener('close', () => {
    failure = new Error('The other thread has ended');
    for (const { reject } of waiting.values()) reject(failure);
    waiting.clear();
  });
  return promise;
}
