// The way from Scry to the extension's service worker, which makes the requests.
//
// Chrome only tells `webRequest` about requests of the extension itself if they come from the process of the listener.
// Pages with shared memory have a process of their own, so the service worker never sees the requests of Scry's thread.
//
//   Scry --> page --> service worker     a question, over the channel QUESTIONS and a port
//   Scry <----------> service worker     everything after it, over the channel DATA
//
// Chrome only starts the service worker, and keeps it, for somebody who has a port to it. A worker cannot open one, so a
// page of the extension passes the questions on: forward.ts. Nobody outside of the extension can open the channels.

import type { ExtensionHelper, HelpedRequest, Upstream, WebRequestMeta } from '../scry.ts';
import type { Header } from '../http.ts';

export const QUESTIONS = 'scry';
export const DATA = 'scry-data';
/** This much of an answer can be on its way. In bytes. */
export const WINDOW = 4 << 20;

/** From Scry, and from the page to the service worker. */
export type Question = Omit<HelpedRequest, 'body'> & {
  op: 'fetch';
  id: string;
  /** A lock that the asking thread has for as long as it is there. */
  lock: string;
  hasBody: boolean;
};
/** From the page, so that Chrome does not end the service worker while a site takes its time. */
export type Reminder = { op: 'stay' };

/** From the service worker to the page: `begun` means that nobody may ask for the same again. */
export type Progress = { op: 'begun' | 'done'; id: string };

/** From Scry to the service worker. */
export type FromScry =
  | { op: 'body'; id: string; body: Uint8Array<ArrayBuffer> | Blob }
  /** The program has taken this much of the answer. */
  | { op: 'more'; id: string; bytes: number }
  | { op: 'cancel'; id: string };

/** To Scry. */
export type ToScry =
  | { op: 'wantsBody'; id: string }
  | { op: 'head'; id: string; meta: WebRequestMeta; response?: { type: ResponseType; status: number; statusText: string; headers: Header[]; hasBody: boolean } }
  | { op: 'data'; id: string; data: Uint8Array<ArrayBuffer> }
  | { op: 'end'; id: string }
  /** The connection broke, or the service worker is gone. */
  | { op: 'broken'; id: string };

/** For the worker with Scry. */
export class ServiceWorkerHelper implements ExtensionHelper {
  readonly #questions = new BroadcastChannel(QUESTIONS);
  readonly #data = new BroadcastChannel(DATA);
  readonly #lock = `scry ${crypto.randomUUID()}`;
  readonly #hasLock: Promise<void>;
  readonly #inboxes = new Map<string, Inbox<ToScry>>();
  #count = 0;

  constructor() {
    this.#hasLock = new Promise((resolve) => {
      void navigator.locks.request(this.#lock, () => (resolve(), new Promise<never>(() => {})));
    });
    this.#data.onmessage = ({ data }: MessageEvent<ToScry>) => this.#inboxes.get(data.id)?.put(data);
  }

  async fetch({ body, ...request }: HelpedRequest): Promise<Upstream> {
    await this.#hasLock;
    const id = `${this.#lock} ${++this.#count}`;
    const tell = (message: FromScry) => this.#data.postMessage(message);
    const inbox = new Inbox<ToScry>();
    this.#inboxes.set(id, inbox);
    this.#questions.postMessage({ op: 'fetch', id, lock: this.#lock, hasBody: body !== undefined, ...request } satisfies Question);
    let answer = await inbox.take();
    // It asks a second time if Chrome has ended the first service worker too early.
    for (; answer.op === 'wantsBody'; answer = await inbox.take()) tell({ op: 'body', id, body: body! });
    if (answer.op !== 'head' || !answer.response?.hasBody) this.#inboxes.delete(id);
    if (answer.op !== 'head') return {};
    const { meta, response } = answer;
    return { meta, response: response && { ...response, headers: new Headers(response.headers), body: response.hasBody ? this.#read(id, inbox) : null } };
  }

  #read(id: string, inbox: Inbox<ToScry>): ReadableStream<Uint8Array<ArrayBuffer>> {
    const tell = (message: FromScry) => this.#data.postMessage(message);
    return new ReadableStream({
      pull: async (controller) => {
        const next = await inbox.take();
        if (next.op === 'data') {
          controller.enqueue(next.data);
          return tell({ op: 'more', id, bytes: next.data.length });
        }
        this.#inboxes.delete(id);
        if (next.op === 'end') controller.close();
        else controller.error(new Error('The site has broken off its answer'));
      },
      cancel: () => {
        this.#inboxes.delete(id);
        tell({ op: 'cancel', id });
      },
    }, { highWaterMark: 0 });
  }
}

/** What has arrived, until somebody takes it. */
class Inbox<T> {
  readonly #messages: T[] = [];
  #wake = () => {};

  put(message: T): void {
    this.#messages.push(message);
    this.#wake();
  }

  async take(): Promise<T> {
    while (!this.#messages.length) await new Promise<void>((resolve) => (this.#wake = resolve));
    return this.#messages.shift()!;
  }
}
