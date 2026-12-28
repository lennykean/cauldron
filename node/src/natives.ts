// What the browser gives a worker, taken before anything foreign runs. Afterwards most of these are not at the global
// object any more, see globals.ts, and an extension that replaces one does not break ours.

const scope = globalThis as any;

export const post: (message: unknown) => void = scope.postMessage.bind(scope);
/** `addEventListener` of any object of the browser. The method itself disappears together with the globals. */
export const listenTo: (target: object, type: string, listener: (event: any) => void) => void =
  Function.prototype.call.bind(scope.addEventListener);
export const listen = (type: string, listener: (event: any) => void): void => listenTo(scope, type, listener);
export const Channel: typeof MessageChannel = scope.MessageChannel;
export const now: () => number = performance.now.bind(performance);
export const date: () => number = Date.now;
export const timeOrigin: number = performance.timeOrigin;
export const clone: (value: unknown, options?: { transfer?: unknown[] }) => any = scope.structuredClone;
export const Decoder: typeof TextDecoder = scope.TextDecoder;
export const Encoder: typeof TextEncoder = scope.TextEncoder;
export const NativeDOMException: typeof DOMException = scope.DOMException;
export const { Module, Instance, Memory, Global, RuntimeError } = WebAssembly;
export const wait: (words: Int32Array, index: number, value: number, timeout?: number) => string = Atomics.wait;
export const waitAsync: (words: Int32Array, index: number, value: number, timeout?: number) => { value: unknown } = (Atomics as any).waitAsync;

/** Fills a part of an ordinary memory with random numbers, without any JavaScript of ours. */
const { crypto } = scope;
export const bindRandom = (bytes: Uint8Array<ArrayBuffer>): (() => void) => crypto.getRandomValues.bind(crypto, bytes);
export const fillRandom: (bytes: Uint8Array<ArrayBuffer>) => void = crypto.getRandomValues.bind(crypto);
export const queueMicrotask: (act: () => void) => void = scope.queueMicrotask.bind(scope);
export const NativeURL: typeof URL = scope.URL;
/** Evaluates a text in the global scope. */
export const evaluate: (text: string) => any = scope.eval;

/** Tells whoever has started this worker that the program is over, and which error ended it. Not a line of it may run any more. */
export function leave(status: number, lastWords?: string): never {
  post({ type: 'exit', status, lastWords });
  const forever = new Int32Array(new SharedArrayBuffer(4));
  for (;;) wait(forever, 0, 0);
}
