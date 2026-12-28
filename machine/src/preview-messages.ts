// What the service worker of an app preview and the machine tell each other, over a MessagePort.
// docs/networking.md explains who is who. Only types, because the service worker is a file of its own.

import type { SameSite } from './cookies.ts';
import type { HeaderList } from './http.ts';

/** From the service worker. */
export type ToMachine =
  | PreviewRequest
  /** The browser has taken this much of an answer. */
  | { type: 'more'; id: number; bytes: number }
  /** Nobody wants the answer any more. */
  | { type: 'cancel'; id: number }
  /** Tell me when something answers at this port. */
  | { type: 'wait'; id: number; port: number }
  /** A page of the app sends a form now, to any address. */
  | { type: 'form' }
  | PreviewSocket;

export interface PreviewRequest extends FromPage {
  type: 'request';
  /** The service worker chooses it. */
  id: number;
  method: string;
  body: Blob | null;
  /** The page or worker that asks. Another number after it was loaded again. */
  client: string;
  /** As in `Request`: `navigate` for a page. */
  mode: string;
  destination: string;
  /** For a page without a referrer: who has sent the user there, if the browser says it. */
  sender: Sender | null;
  /** For a page: the browser says that the user wants it. They have clicked a moment before, or load it again, or go back or forward. */
  isWanted: boolean;
}

/** As in `Sec-Fetch-Site`. `none` means that nobody has, for example because the user has typed the address. */
export type Sender = 'same-origin' | 'same-site' | 'cross-site' | 'none';

/** A page opens a WebSocket. Both sides then talk over `channel`, with `FromSocket` and `ToSocket`. */
export interface PreviewSocket extends FromPage {
  type: 'socket';
  protocols: string[];
  channel: MessagePort;
  /** Any message on it says that the page has left the WebSocket: `channel` does not tell. Missing for pages with the script of an older version. */
  gone?: MessagePort;
}

export interface FromPage {
  /** The published port that the page wants to reach. */
  port: number;
  /** Path and query. */
  target: string;
  /** What the service worker sees. The browser hides those that the machine then adds. */
  headers: HeaderList;
  /** The page that asks, or an empty text. */
  referrer: string;
  languages: readonly string[];
  /** The cookies that scripts can see. Null if this request may not have any, nor set them. */
  cookies: [name: string, value: string, sameSite: SameSite][] | null;
}

/** From the machine to the service worker. */
export type FromMachine =
  /** The first message, and again whenever ports were published or taken back. */
  | { type: 'ports'; ports: number[] }
  | PreviewAnswer
  /** At most 1 MB can be on its way. After that, the machine waits for `more`. */
  | { type: 'data'; id: number; data: Uint8Array<ArrayBuffer> }
  | { type: 'end'; id: number }
  /** There is no answer, or it broke off. */
  | { type: 'error'; id: number; reason: PreviewProblem; message: string }
  /** The page may not have this from another port. The message is for its console. */
  | { type: 'blocked'; id: number; message: string }
  /** Another project has sent the user to this page, and may not use it. The messages are for the user. */
  | {
      type: 'refused';
      id: number;
      message: string;
      advice: string;
      /** The user may want it all the same. That is so if no page of others is around this one, and nobody else sees that. */
      isWanted: boolean;
    }
  /** The answer to `wait`. False means that nothing has changed for a while. */
  | { type: 'ready'; id: number; isReady: boolean };

export interface PreviewAnswer {
  type: 'answer';
  id: number;
  status: number;
  statusText: string;
  headers: HeaderList;
  hasBody: boolean;
  /** For the browser, in the form that `document.cookie` takes. */
  cookies: string[];
}

export type PreviewProblem =
  /** No container has published this port. */
  | 'unpublished'
  /** The container is there, but no program answers at this port, at least not yet. */
  | 'refused'
  /** The program has closed the connection without an answer. */
  | 'broken'
  /** The program speaks another protocol, such as a database. */
  | 'notHttp';

/** From a page's WebSocket. */
export type FromSocket =
  | { type: 'message'; data: string | Uint8Array<ArrayBuffer> }
  | { type: 'close'; code?: number; reason?: string }
  /** The page has taken this much. A text counts as its number of characters. */
  | { type: 'taken'; bytes: number };

/** To a page's WebSocket. */
export type ToSocket =
  /** From the service worker, before the machine has the channel: whoever gets this lock knows that the machine is gone. */
  | { type: 'lock'; name: string }
  | { type: 'open'; protocol: string }
  | { type: 'message'; data: string | Uint8Array<ArrayBuffer> }
  /** This many bytes that the page has sent are on their way. For `bufferedAmount`. */
  | { type: 'sent'; bytes: number }
  | { type: 'close'; code: number; reason: string; isClean: boolean };
