// Calls from one thread to another. This is for the parts of the machine among
// themselves. The engine has its own way, in core/web/remote.ts.

import type { Port } from './platform.ts';

interface Request {
  id: number;
  method: string;
  args: unknown[];
}

interface Reply {
  id: number;
  value?: unknown;
  error?: { name: string; message: string; stack?: string; details: object };
}

/** What a thread says without being asked. */
export interface News {
  news: string;
  value: unknown;
}

type Methods = Record<string, (...args: any[]) => unknown>;

/** Answers the calls that arrive at a port. */
export function serve(port: Port, methods: Methods): void {
  const reply = (id: number, value: unknown) => port.post({ id, value } satisfies Reply, transferList(value));
  const fail = (id: number, error: unknown) => {
    const { name, message, stack, ...details } = error instanceof Error ? error : new Error(String(error));
    port.post({ id, error: { name, message, stack, details } } satisfies Reply);
  };
  port.listen(({ id, method, args }: Request) => {
    try {
      const value = methods[method](...args);
      if (value instanceof Promise) value.then((value) => reply(id, value), (error) => fail(id, error));
      else reply(id, value);
    } catch (error) {
      fail(id, error);
    }
  });
}

/** Sends news to whoever calls. */
export const tell = (port: Port, news: string, value: unknown): void =>
  port.post({ news, value } satisfies News, transferList(value));

/** The side that calls. */
export class Caller {
  readonly #port: Port;
  readonly #waiting = new Map<number, PromiseWithResolvers<any>>();
  #next = 1;
  #failure: Error | undefined;

  constructor(port: Port, onNews: (news: string, value: any) => void = () => {}) {
    this.#port = port;
    port.listen((message: Reply | News) => {
      if ('news' in message) return onNews(message.news, message.value);
      const { id, value, error } = message;
      const waiting = this.#waiting.get(id);
      this.#waiting.delete(id);
      if (error) waiting?.reject(Object.assign(new Error(error.message), { name: error.name }, error.details));
      else waiting?.resolve(value);
    });
  }

  call<T = void>(method: string, ...args: unknown[]): Promise<T> {
    return this.callAndGive([], method, ...args);
  }

  /** Objects in `transfer` move to the other thread, instead of being copied. */
  callAndGive<T = void>(transfer: Transferable[], method: string, ...args: unknown[]): Promise<T> {
    if (this.#failure) return Promise.reject(this.#failure);
    const id = this.#next++;
    const waiting = Promise.withResolvers<T>();
    this.#waiting.set(id, waiting);
    this.#port.post({ id, method, args } satisfies Request, transfer);
    return waiting.promise;
  }

  /** The other side is gone. All calls fail, also later ones. */
  fail(error: Error): void {
    this.#failure = error;
    for (const { reject } of this.#waiting.values()) reject(error);
    this.#waiting.clear();
  }
}

/** Bytes, streams and ports in a reply move to the other thread. Only looks where our replies have them. */
function transferList(value: unknown): Transferable[] {
  const { data, readable, writable } = (value ?? {}) as { data?: unknown; readable?: unknown; writable?: unknown };
  const list: Transferable[] = [];
  for (const part of [value, data, readable, writable]) {
    if (part instanceof ReadableStream || part instanceof WritableStream || part instanceof MessagePort) list.push(part);
    if (part instanceof Uint8Array && part.buffer instanceof ArrayBuffer) list.push(part.buffer);
  }
  return list;
}
