// Runs in every page of an app before the app's own scripts. It gives the page what a service worker
// cannot: WebSockets, and links to http://localhost:8080 that lead somewhere.
//
// This file is served on its own, without its types. It can only import types.

import type { FromSocket, ToSocket } from '../../machine/src/preview-messages.ts';
import type { FromApp, KeyFromApp, ToApp, ToPage, ToWorker } from './messages.ts';

(() => {
  const script = document.currentScript as HTMLScriptElement;
  let ports = (script.dataset.ports ?? '').split(' ').map(Number);
  script.remove();
  sessionStorage.removeItem('cauldron-boot'); // From boot.ts. The app should not find anything of ours.

  const [, label] = /\/\/(\d+)\./.exec(location.origin) ?? [];
  const ownPort = Number(label);
  const home = location.host.replace(/^\d+\./, '');

  // An app with a service worker of its own would replace the one that brings its pages here.
  // It works without one too, as in every browser that has none.
  const { serviceWorker, locks } = navigator;
  Reflect.deleteProperty(Navigator.prototype, 'serviceWorker');
  serviceWorker.addEventListener('message', ({ data }: MessageEvent<ToPage>) => {
    if (data?.type === 'ports') ports = data.ports;
    else if (data?.type === 'blocked') console.error(data.message);
  });
  serviceWorker.startMessages();

  // --- Addresses ---------------------------------------------------------------------

  const isLocal = ({ hostname }: URL) => /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])$/.test(hostname);

  /** The published port that an address leads to, whether it has the name of the preview or `localhost`. */
  function portOf(url: URL): number | null {
    if (url.host === location.host) return ownPort;
    if (url.host.endsWith(`.${home}`)) return Number(/^\d+(?=\.)/.exec(url.host)?.[0]) || null;
    const port = Number(url.port || 80);
    return isLocal(url) && /^(http|ws):$/.test(url.protocol) && ports.includes(port) ? port : null;
  }

  const rest = ({ pathname, search, hash }: URL) => pathname + search + hash;

  /** Where the browser finds a page that the app calls http://localhost:8080. Null if it is somewhere else. */
  function toPreview(address: string): string | null {
    const url = URL.parse(address, document.baseURI);
    const port = url?.protocol === 'http:' && isLocal(url) ? portOf(url) : null;
    return port === null ? null : `${location.protocol}//${port}.${home}${rest(url!)}`;
  }

  // --- Links and forms ---------------------------------------------------------------

  // Before the browser follows a link, so that a new tab gets the right address too.
  const correct = (element: Element | null, name: string) => {
    const address = element?.getAttribute(name);
    const preview = address && toPreview(address);
    if (preview) element!.setAttribute(name, preview);
  };
  for (const event of ['click', 'auxclick'] as const) {
    addEventListener(event, ({ target }) => {
      const link = target instanceof Element ? target.closest('a[href], area[href]') : null;
      correct(link, 'href');
    }, true);
  }
  addEventListener('submit', (event) => {
    const { target, submitter } = event as SubmitEvent;
    correct(submitter, 'formaction');
    correct(target as HTMLFormElement, 'action');
  }, true);

  // Without a referrer, the browser does not say where a form comes from. It could be another website.
  addEventListener('formdata', () => {
    const message: ToWorker = { type: 'form' };
    serviceWorker.controller?.postMessage(message);
  }, true);

  // `location.href = ...` in a script.
  navigation.addEventListener('navigate', (event) => {
    const preview = event.cancelable && !event.formData ? toPreview(event.destination.url) : null;
    if (!preview) return;
    event.preventDefault();
    if (event.navigationType === 'replace') location.replace(preview);
    else location.href = preview;
  });

  const { open } = window;
  window.open = function (address, ...more) {
    return open.call(this, address === undefined ? address : toPreview(`${address}`) ?? address, ...more);
  };

  // --- WebSockets --------------------------------------------------------------------

  const Native = window.WebSocket;
  const CONNECTING = 0;
  const OPEN = 1;
  const CLOSING = 2;
  const CLOSED = 3;
  type Data = string | ArrayBufferLike | Blob | ArrayBufferView;
  type Handler = ((event: Event) => void) | null;

  const fail = (name: string, message: string) => new DOMException(`Failed to execute on 'WebSocket': ${message}`, name);

  /** Behaves like the real one. The machine has the other end, and this is only a channel to it. */
  class PreviewSocket extends EventTarget {
    static readonly CONNECTING = CONNECTING;
    static readonly OPEN = OPEN;
    static readonly CLOSING = CLOSING;
    static readonly CLOSED = CLOSED;
    readonly CONNECTING = CONNECTING;
    readonly OPEN = OPEN;
    readonly CLOSING = CLOSING;
    readonly CLOSED = CLOSED;

    readonly url!: string;
    readonly extensions = '';
    protocol = '';
    readyState: number = CONNECTING;
    bufferedAmount = 0;
    binaryType: BinaryType = 'blob';
    readonly #handlers = new Map<string, Handler>();
    #channel!: MessagePort;
    /** Reading a Blob takes a while, and what comes after it has to wait. */
    #sending: Promise<void> = Promise.resolve();
    #taken = 0;
    readonly #over = new AbortController();

    constructor(address: string | URL, protocols: string | string[] = []) {
      super();
      const url = URL.parse(`${address}`, document.baseURI);
      if (!url || url.hash) throw fail('SyntaxError', `The URL '${address}' is invalid.`);
      url.protocol = url.protocol.replace('http', 'ws');
      if (!/^wss?:$/.test(url.protocol)) throw fail('SyntaxError', `The URL's scheme must be 'http', 'https', 'ws', or 'wss'.`);
      const port = portOf(url);
      // Somewhere in the internet.
      if (port === null) return new Native(address, protocols) as unknown as this;
      const names = typeof protocols === 'string' ? [protocols] : [...protocols].map(String);
      if (new Set(names).size < names.length || names.some((name) => !/^[\w!#$%&'*+.^`|~-]+$/.test(name))) {
        throw fail('SyntaxError', 'A subprotocol is invalid or used twice.');
      }
      this.url = url.href;
      const { port1, port2 } = new MessageChannel();
      this.#channel = port1;
      port1.onmessage = ({ data }: MessageEvent<ToSocket>) => this.#receive(data);
      // The lock is slower, but it also tells when the page crashes, or closes this before it is open.
      addEventListener('pagehide', () => this.#leave(), { signal: this.#over.signal });
      const lock = `cauldron-socket-${crypto.randomUUID()}`;
      const over = new Promise((resolve) => this.#over.signal.addEventListener('abort', resolve));
      const held = new Promise<void>((resolve) => void locks.request(lock, () => (resolve(), over)));
      const message: ToWorker = { type: 'socket', address: url.href, port, protocols: names, lock };
      void Promise.all([serviceWorker.ready, held]).then(([{ active }]) => active!.postMessage(message, [port2]));
    }

    send(data: Data): void {
      if (this.readyState === CONNECTING) throw fail('InvalidStateError', 'Still in CONNECTING state.');
      const part = typeof data === 'string' || data instanceof Blob ? data : copyBytes(data);
      const size = typeof part === 'string' ? new TextEncoder().encode(part).length : part instanceof Blob ? part.size : part.length;
      this.bufferedAmount += size;
      if (this.readyState !== OPEN) return;
      this.#sending = this.#sending.then(async () => {
        const message = part instanceof Blob ? new Uint8Array(await part.arrayBuffer()) : part;
        this.#post({ type: 'message', data: message }, typeof message === 'string' ? [] : [message.buffer]);
      });
    }

    close(code?: number, reason: string = ''): void {
      if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) {
        throw fail('InvalidAccessError', `The code must be either 1000, or between 3000 and 4999. ${code} is neither.`);
      }
      if (new TextEncoder().encode(reason).length > 123) throw fail('SyntaxError', 'The message must not be greater than 123 bytes.');
      if (this.readyState >= CLOSING) return;
      const wasOpen = this.readyState === OPEN;
      this.readyState = CLOSING;
      if (!wasOpen) return void setTimeout(() => this.#end(1006, '', false));
      this.#sending = this.#sending.then(() => this.#post({ type: 'close', code, reason }));
    }

    #post(message: FromSocket, transfer: Transferable[] = []): void {
      this.#channel.postMessage(message, transfer);
    }

    #leave(): void {
      this.#post({ type: 'close', code: 1001 });
      this.#end(1006, '', false);
    }

    #receive(message: ToSocket): void {
      if (message.type === 'lock') {
        const { signal } = this.#over;
        locks.request(message.name, { signal }, () => this.#end(1006, '', false)).catch(() => {});
      } else if (message.type === 'open' && this.readyState === CONNECTING) {
        this.protocol = message.protocol;
        this.readyState = OPEN;
        this.dispatchEvent(new Event('open'));
      } else if (message.type === 'message') {
        const { data } = message;
        this.#take(data.length);
        if (this.readyState !== OPEN) return;
        const value = typeof data === 'string' ? data : this.binaryType === 'blob' ? new Blob([data]) : data.buffer;
        this.dispatchEvent(new MessageEvent('message', { data: value, origin: new URL(this.url).origin }));
      } else if (message.type === 'sent') {
        this.bufferedAmount = Math.max(0, this.bufferedAmount - message.bytes);
      } else if (message.type === 'close') {
        this.#end(message.code, message.reason, message.isClean);
      }
    }

    /** The machine waits when too much is on its way to a page that is busy. */
    #take(bytes: number): void {
      this.#taken += bytes;
      if (this.#taken < 65536) return;
      this.#post({ type: 'taken', bytes: this.#taken });
      this.#taken = 0;
    }

    #end(code: number, reason: string, wasClean: boolean): void {
      if (this.readyState === CLOSED) return;
      this.readyState = CLOSED;
      this.#over.abort();
      this.#channel.close();
      if (!wasClean) this.dispatchEvent(new Event('error'));
      this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean }));
    }

    /** For `onmessage` and the others, which are defined below. */
    static handler(name: string): PropertyDescriptor {
      return {
        configurable: true,
        enumerable: true,
        get(this: PreviewSocket) {
          return this.#handlers.get(name) ?? null;
        },
        set(this: PreviewSocket, handler: unknown) {
          // As in the real one, a handler keeps its place among the listeners when it is replaced.
          if (!this.#handlers.has(name)) this.addEventListener(name, (event) => this.#handlers.get(name)?.call(this, event));
          this.#handlers.set(name, typeof handler === 'function' ? (handler as Handler) : null);
        },
      };
    }

    static override [Symbol.hasInstance](value: unknown): boolean {
      return value instanceof Native || (typeof value === 'object' && value !== null && PreviewSocket.prototype.isPrototypeOf(value));
    }
  }
  for (const name of ['open', 'message', 'error', 'close']) {
    Object.defineProperty(PreviewSocket.prototype, `on${name}`, PreviewSocket.handler(name));
  }
  Reflect.deleteProperty(PreviewSocket, 'handler');
  Object.defineProperty(PreviewSocket, 'name', { value: 'WebSocket', configurable: true });
  Object.defineProperty(PreviewSocket.prototype, Symbol.toStringTag, { value: 'WebSocket', configurable: true });
  window.WebSocket = PreviewSocket as unknown as typeof WebSocket;

  function copyBytes(data: ArrayBufferLike | ArrayBufferView): Uint8Array<ArrayBuffer> {
    const view = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
    return new Uint8Array(view);
  }

  // --- For whoever shows the app in a frame ------------------------------------------

  // Only Cauldron's own pages. Frames inside of the app are the app's own business, and other sites have none here.
  const [parentOrigin = ''] = location.ancestorOrigins;
  const parentHost = URL.parse(parentOrigin)?.host ?? '';
  const isCauldron = parentHost === home || (parentHost.endsWith(`.${home}`) && !/^\d+\./.test(parentHost));
  if (window.parent === window || !isCauldron) return;

  const tell = () => {
    const { canGoBack, canGoForward } = navigation;
    const local = `http://localhost${ownPort === 80 ? '' : `:${ownPort}`}${rest(new URL(location.href))}`;
    const message: FromApp = { type: 'cauldron-preview', address: local, title: document.title, canGoBack, canGoForward, began: performance.timeOrigin };
    window.parent.postMessage(message, parentOrigin);
  };
  // The editor around the app has Cmd+P, and the browser would print. The app's own shortcuts come first, so this
  // listens after all its listeners.
  const passOn = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    const { shiftKey, metaKey } = event;
    const message: KeyFromApp = { type: 'cauldron-preview-key', shiftKey, metaKey };
    window.parent.postMessage(message, parentOrigin);
  };
  addEventListener('keydown', ({ key, metaKey, ctrlKey, altKey }: KeyboardEvent) => {
    if (key.toLowerCase() === 'p' && metaKey !== ctrlKey && !altKey) addEventListener('keydown', passOn, { once: true });
  }, true);
  navigation.addEventListener('currententrychange', tell);
  addEventListener('pageshow', tell);
  document.addEventListener('DOMContentLoaded', () => {
    tell();
    new MutationObserver(tell).observe(document.head, { subtree: true, childList: true, characterData: true });
  });
  addEventListener('message', (event: MessageEvent<ToApp>) => {
    const { source, data } = event;
    if (source !== window.parent || data?.type !== 'cauldron-preview-do') return;
    event.stopImmediatePropagation();
    if (data.action === 'reload') location.reload();
    else if (data.action === 'back' && navigation.canGoBack) navigation.back();
    else if (data.action === 'forward' && navigation.canGoForward) navigation.forward();
    else if (data.action === 'open') {
      // With `javascript:`, an address would be a script that runs here.
      const url = URL.parse(toPreview(data.address) ?? data.address);
      if (url && /^https?:$/.test(url.protocol)) location.href = url.href;
    }
  }, true);
})();
