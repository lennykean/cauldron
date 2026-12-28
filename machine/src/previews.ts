// App previews: servers in containers answer the pages of the browser.
//
// The requests come from a service worker (preview/src/worker.ts). It does not see everything that
// belongs to a request, and cannot give the browser everything that belongs to an answer. This adds
// what is missing. The app gets the same request as from a browser at http://localhost:8080.

import { CookieJar, readCookie, writeCookie, type SameSite } from './cookies.ts';
import { asFromPage, BlockedError, Cors } from './cors.ts';
import { EventIds } from './event-ids.ts';
import { NetworkError, type Duplex } from './gossamer.ts';
import { HttpClient, HttpError, valueOf, type HeaderList, type HttpResponse } from './http.ts';
import { localHost, localOrigin, PreviewAddresses } from './preview-address.ts';
import { insertScript } from './preview-html.ts';
import type {
  FromMachine,
  FromPage,
  FromSocket,
  PreviewAnswer,
  PreviewProblem,
  PreviewRequest,
  PreviewSocket,
  Sender,
  ToMachine,
  ToSocket,
} from './preview-messages.ts';
import { WebSocketConnection } from './websocket.ts';

/** The published ports of the machine. */
export interface PublishedPorts {
  /** The TCP ports. */
  ports(): number[];
  /** Connects to one of them. Null if no container has published it. */
  connect(port: number): Promise<Duplex> | null;
  /** Why a page may not use one of them, or null if it may. `from` is null if nobody knows whose page it is. */
  refusal?(from: PageOwner | null, port: number): Promise<Words | null>;
}

/** Whose page something is: that of a published port, or a view that an extension shows for the container with this ID. */
export type PageOwner = { port: number } | { view: string };

interface Words {
  message: string;
  advice: string;
}

/** Which preview a channel belongs to. */
export interface PreviewPlace {
  /** The published port that it shows. */
  port: number;
  /** The origin of the page with the machine, such as `http://cauldron.localhost:2739`. */
  home: string;
}

/** This much of an answer can be on its way to the browser. */
const WINDOW = 1 << 20;
/** This much can wait in a page that is slow with the messages of its WebSocket. */
const SOCKET_WINDOW = 8 << 20;
/** How long a page waits for an app that is still starting, before it asks again. */
const MAX_WAIT = 20_000;
const PROBE_EVERY = 250;
/** How long the word of a page about its form counts, and how long a form waits for it. */
const FORM_COUNTS = 5000;
const FORM_WAITS = 1000;

/** The service worker answers this address itself. See preview/src/page.ts. */
const SCRIPT = '/.cauldron/page.js';

class PreviewError extends Error {
  readonly reason: PreviewProblem;

  constructor(reason: PreviewProblem, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** Another project has sent the user here. */
class RefusedError extends Error {
  readonly words: Words;
  readonly isWanted: boolean;

  constructor(words: Words, isWanted: boolean) {
    super(words.message);
    this.words = words;
    this.isWanted = isWanted;
  }
}

/** Who has sent the user to a page. */
interface Visitor {
  site: Sender;
  from: PageOwner | null;
  /** The user has done it, or Cauldron for them. */
  isPerson?: boolean;
  /** Another website, which belongs to no project. */
  isWebsite?: boolean;
}

export class Previews {
  readonly #published: PublishedPorts;
  readonly #clients = new Map<number, HttpClient>();
  /** By published port. */
  readonly #channels = new Map<number, { tell(): void; end(): void }>();
  /** Shared by all ports, as at a real localhost. */
  readonly #cookies = new CookieJar();
  readonly #eventIds = new EventIds();
  readonly #cors = new Cors();
  readonly #forms = new Forms();

  constructor(published: PublishedPorts) {
    this.#published = published;
  }

  /** Answers the service worker of a preview. */
  serve(channel: MessagePort, place: PreviewPlace): void {
    const addresses = new PreviewAddresses(place.home);
    const running = new Map<number, { stop: AbortController; window: Window }>();
    const post = (message: FromMachine, transfer: ArrayBuffer[] = []) => channel.postMessage(message, transfer);
    /** Runs until the other side cancels it. Problems go there too. */
    const run = async (id: number, work: (signal: AbortSignal, window: Window) => Promise<void>) => {
      const stop = new AbortController();
      const window = new Window(WINDOW);
      stop.signal.addEventListener('abort', () => window.close());
      running.set(id, { stop, window });
      try {
        await work(stop.signal, window);
      } catch (error) {
        if (stop.signal.aborted) return;
        if (error instanceof BlockedError) post({ type: 'blocked', id, message: error.message });
        else if (error instanceof RefusedError) post({ type: 'refused', id, ...error.words, isWanted: error.isWanted });
        else post({ type: 'error', id, ...explain(error) });
      } finally {
        running.delete(id);
      }
    };
    const end = () => {
      for (const { stop } of running.values()) stop.abort();
      channel.close();
    };
    listen<ToMachine>(channel, end, (message) => {
      if (message.type === 'more') return running.get(message.id)?.window.give(message.bytes);
      if (message.type === 'cancel') return running.get(message.id)?.stop.abort();
      if (message.type === 'socket') return this.#openSocket(message, place);
      if (message.type === 'form') return this.#forms.add(place.port);
      const { id } = message;
      if (message.type === 'wait') {
        // Only for itself, or it could find out what other projects do.
        return run(id, async (signal) => post({ type: 'ready', id, isReady: message.port === place.port && (await this.#wait(place.port, signal)) }));
      }
      return run(id, async (signal, window) => {
        const { body, ...answer } = await this.#ask(message, place, addresses, signal);
        post({ type: 'answer', id, ...answer, hasBody: body !== null });
        for await (const piece of body ?? []) {
          // The rest of this memory can belong to other pieces, so it cannot go along.
          const data = piece.slice();
          await window.take(data.length);
          if (signal.aborted) return;
          post({ type: 'data', id, data }, [data.buffer]);
        }
        post({ type: 'end', id });
      });
    });
    // Browsers stop service workers all the time, and nobody tells. But a preview only has one, so
    // when a new one asks, the last one is gone, and nobody waits for its answers any more.
    this.#channels.get(place.port)?.end();
    const tell = () => post({ type: 'ports', ports: this.#published.ports() });
    this.#channels.set(place.port, { tell, end });
    tell();
  }

  /** Call this whenever a port was published or taken back. */
  portsChanged(): void {
    // Another container can have the port now. Requests that are under way finish at the old one.
    for (const client of this.#clients.values()) client.close();
    this.#clients.clear();
    this.#cors.clear();
    for (const { tell } of this.#channels.values()) tell();
  }

  close(): void {
    for (const { end } of this.#channels.values()) end();
    this.#channels.clear();
    for (const client of this.#clients.values()) client.close();
  }

  // --- Connections ---------------------------------------------------------------

  #client(port: number): HttpClient {
    let client = this.#clients.get(port);
    if (!client) this.#clients.set(port, (client = new HttpClient(() => this.#connect(port))));
    return client;
  }

  async #connect(port: number): Promise<Duplex> {
    const connection = this.#published.connect(port);
    if (!connection) throw new PreviewError('unpublished', `No container has published port ${port}`);
    return connection.catch((error: Error) => {
      throw new PreviewError('refused', error.message);
    });
  }

  /** Whether something answers at this port, now or soon. */
  async #wait(port: number, signal: AbortSignal): Promise<boolean> {
    for (const end = Date.now() + MAX_WAIT; Date.now() < end && !signal.aborted; ) {
      const connection = await this.#connect(port).catch(() => null);
      connection?.reset();
      if (connection) return true;
      await new Promise((resolve) => setTimeout(resolve, PROBE_EVERY));
    }
    return false;
  }

  // --- Requests ------------------------------------------------------------------

  /** Asks the app, and returns what the browser gets. */
  async #ask(message: PreviewRequest, place: PreviewPlace, addresses: PreviewAddresses, signal: AbortSignal): Promise<Translated> {
    const visitor = message.mode === 'navigate' && message.port === place.port ? await this.#visitorOf(message, addresses) : null;
    if (visitor) await this.#checkVisitor(visitor, message);
    else await this.#checkPage(message.port, place);
    const send = async (request: PreviewRequest) => {
      const headers = this.#requestHeaders(request, place, addresses, visitor?.site);
      return this.#client(request.port).request({ method: request.method, target: request.target, headers, body: request.body, signal });
    };
    if (message.port === place.port) return this.#translate(message, await send(message), place, addresses);
    // Every port is an origin of its own. The browser does not check these requests, because a service worker answers them.
    const origin = localOrigin(place.port);
    const request = asFromPage(message);
    await this.#cors.askFirst(request, origin, send);
    return this.#cors.check(request, origin, this.#translate(request, await send(request), place, addresses));
  }

  /**
   * What a page loads by itself. Its service worker has a channel of its own, so the port of the page is certain, and
   * the page reaches what its container does.
   */
  async #checkPage(port: number, place: PreviewPlace): Promise<void> {
    const refusal = port === place.port ? null : await this.#published.refusal?.(place, port);
    if (refusal) throw new BlockedError(`${refusal.message} ${refusal.advice}`);
  }

  /**
   * The user can go everywhere, also with a link of another project. But a page cannot go there by itself, send a form,
   * or put the other one into a frame. A script can use a click that was meant for something else, and the browser does
   * not tell the two apart. All that it gets is that the other page opens in the tab, and it cannot read that.
   */
  async #checkVisitor({ from, isPerson, isWebsite }: Visitor, { port, method, destination, isWanted }: PreviewRequest): Promise<void> {
    const isTab = destination === 'document';
    const isChosen = method === 'GET' && isWanted === true;
    if (isPerson || (isTab && (isWebsite || isChosen)) || (from && 'port' in from && from.port === port)) return;
    const refusal = await this.#published.refusal?.(from, port);
    if (refusal) throw new RefusedError(refusal, isChosen);
  }

  /** What a browser at http://localhost:8080 would send. `site` is for a page. */
  #requestHeaders(request: PreviewRequest, place: PreviewPlace, addresses: PreviewAddresses, site: Sender = request.port === place.port ? 'same-origin' : 'same-site'): HeaderList {
    const { method, mode, destination, port, headers, languages, cookies, target, referrer } = request;
    const result: HeaderList = [['Host', localHost(port)], ...headers.filter(([name]) => !HIDDEN.test(name))];
    const has = (name: string) => valueOf(result, name) !== null;
    if (!has('accept')) result.push(['Accept', '*/*']);
    // The service worker cannot say how an answer is compressed, so it should not be.
    result.push(['Accept-Encoding', 'identity']);
    if (!has('accept-language')) result.push(['Accept-Language', listLanguages(languages)]);
    const isReading = method === 'GET' || method === 'HEAD';
    if (!isReading || (mode === 'cors' && site !== 'same-origin')) {
      // For a form, the service worker sees it. Everything else comes from a page of this preview, whatever it says.
      const origin = mode === 'navigate' ? valueOf(headers, 'origin') ?? 'null' : localOrigin(place.port);
      const from = addresses.port(origin);
      result.push(['Origin', from === null ? origin : localOrigin(from)]);
    }
    // The app does not know Cauldron's own pages, and no page can say that it is another one.
    const isPassedOn = mode === 'navigate' ? !addresses.isOurs(referrer) : addresses.port(referrer) === place.port;
    if (referrer && isPassedOn) result.push(['Referer', addresses.toLocal(referrer) ?? referrer]);
    if (isEventSource(request)) {
      const id = this.#eventIds.take(eventKey(request));
      result.push(['Cache-Control', 'no-cache'], ['Pragma', 'no-cache']);
      if (id) result.push(['Last-Event-ID', id]);
    }
    result.push(['Sec-Fetch-Site', site], ['Sec-Fetch-Mode', mode], ['Sec-Fetch-Dest', destination || 'empty']);
    // Links of other sites bring the lax cookies along, but their forms and frames do not.
    const allowed: SameSite[] = site !== 'cross-site' ? ALL_COOKIES : isReading && destination === 'document' ? ['lax', 'none'] : ['none'];
    return [...result, ...this.#cookieHeader(target, cookies, allowed)];
  }

  /** Who has sent the user to a page. */
  async #visitorOf({ method, port, headers, referrer, sender }: PreviewRequest, addresses: PreviewAddresses): Promise<Visitor> {
    // Without a referrer, a form can still say its origin. Often, that is `null`.
    const address = referrer || (valueOf(headers, 'origin') ?? '').replace(/^null$/, '');
    let from = addresses.port(address);
    if (from === null && address) {
      if (!addresses.isOurs(address)) return { site: 'cross-site', from: null, isWebsite: true };
      const view = addresses.view(address);
      return { site: 'none', from: view === null ? null : { view }, isPerson: addresses.isCauldron(address) };
    }
    // An app can hide that it is the sender, and then it looks like a page of Cauldron that does.
    if (from === null && (sender || method === 'GET')) {
      return { site: !sender || sender === 'same-site' ? 'none' : sender, from: null, isPerson: sender === 'none' || sender === 'same-origin' };
    }
    from ??= await this.#forms.take();
    return from === null ? { site: 'cross-site', from } : { site: from === port ? 'same-origin' : 'same-site', from: { port: from } };
  }

  #cookieHeader(target: string, visible: FromPage['cookies'], allowed: SameSite[] = ALL_COOKIES): HeaderList {
    if (!visible) return [];
    const hidden = this.#cookies.find(target);
    const names = new Set(hidden.map(({ name }) => name));
    const all = [
      ...hidden,
      ...visible.filter(([name]) => !names.has(name)).map(([name, value, sameSite]) => ({ name: encode(name), value: encode(value), sameSite })),
    ].filter(({ sameSite }) => allowed.includes(sameSite));
    return all.length ? [['Cookie', all.map(({ name, value }) => (name ? `${name}=${value}` : value)).join('; ')]] : [];
  }

  // --- Answers -------------------------------------------------------------------

  /** What the browser gets. The service worker only passes it on. */
  #translate(request: PreviewRequest, response: HttpResponse, place: PreviewPlace, addresses: PreviewAddresses): Translated {
    let { headers, body } = response;
    const { status, statusText } = response;
    const isPage = request.mode === 'navigate';
    const isFramed = isPage && request.destination !== 'document';
    const cookies = request.cookies ? this.#takeCookies(headers, request) : [];
    const encoding = body && valueOf(headers, 'content-encoding')?.toLowerCase();
    if (encoding && encoding !== 'identity') {
      body = decompress(body!, encoding);
      headers = without(headers, 'content-encoding', 'content-length');
    }
    headers = without(headers, 'set-cookie', 'set-cookie2', 'clear-site-data', 'connection', 'keep-alive', 'transfer-encoding', 'trailer', 'upgrade');
    headers = headers.map(([name, value]): [string, string] => {
      const isAddress = /^location$/i.test(name) || (isPage && /^refresh$/i.test(name));
      return [name, isAddress ? this.#redirect(value, request, place, addresses) : value];
    });
    if (isFramed) headers = allowInFrame(headers);
    else if (/worker$/.test(request.destination)) headers = withDefault(headers, 'Cross-Origin-Embedder-Policy', 'credentialless');
    if (body && isEventSource(request)) body = this.#eventIds.watch(eventKey(request), body);
    const isHtml = /^\s*text\/html\b/i.test(valueOf(headers, 'content-type') ?? '');
    const isDownload = /^\s*attachment\b/i.test(valueOf(headers, 'content-disposition') ?? '');
    if (isPage && isHtml && !isDownload && body) {
      const { headers: allowed, nonce } = allowScript(headers, addresses.origin(request.port) + SCRIPT);
      headers = without(allowed, 'content-length');
      const ports = this.#published.ports().join(' ');
      body = insertScript(body, `<script src="${SCRIPT}" data-ports="${ports}"${nonce ? ` nonce="${nonce}"` : ''}></script>`);
    }
    return { status, statusText, headers, cookies, body };
  }

  /** Apps redirect to http://localhost:8080, where the browser finds nothing. */
  #redirect(value: string, { port, mode }: PreviewRequest, place: PreviewPlace, addresses: PreviewAddresses): string {
    return value.replace(/https?:\/\/[^\s"']+/i, (address) => {
      const target = addresses.port(address);
      // What a page loads from other ports goes through its service worker, which knows them by this name.
      const isWanted = mode === 'navigate' ? this.#published.ports().includes(target!) : target === port && port === place.port;
      return (isWanted && addresses.toPreview(address)) || address;
    });
  }

  /** Keeps those that scripts may not see, and returns the others for the browser. */
  #takeCookies(headers: HeaderList, { target, cookies }: PreviewRequest): string[] {
    const visible = new Set(cookies!.map(([name]) => encode(name)));
    const result: string[] = [];
    for (const [name, value] of headers) {
      if (name.toLowerCase() !== 'set-cookie') continue;
      const cookie = readCookie(value, target);
      if (!cookie) continue;
      if (!cookie.httpOnly) {
        this.#cookies.delete(cookie);
        result.push(decode(writeCookie(cookie)));
        continue;
      }
      this.#cookies.set(cookie);
      // It was visible until now.
      if (visible.has(cookie.name)) result.push(decode(writeCookie({ ...cookie, value: '', expires: 0 })));
    }
    return result;
  }

  // --- WebSockets ----------------------------------------------------------------

  async #openSocket(request: PreviewSocket, place: PreviewPlace): Promise<void> {
    const { channel, gone, port, target, protocols, headers, languages, cookies } = request;
    const post = (message: ToSocket, transfer: ArrayBuffer[] = []) => channel.postMessage(message, transfer);
    const window = new Window(SOCKET_WINDOW);
    const stop = new AbortController();
    let socket: WebSocketConnection | undefined;
    const leave = () => {
      stop.abort();
      window.close();
      socket?.close(1001);
      channel.close();
    };
    if (gone) gone.onmessage = leave;
    const end = (code: number, reason: string, isClean: boolean) => {
      post({ type: 'close', code, reason, isClean });
      channel.close();
    };
    try {
      await this.#checkPage(port, place);
      const opened = socket = await WebSocketConnection.open(this.#client(port), {
        target,
        protocols,
        signal: stop.signal,
        headers: [
          ['Host', localHost(port)],
          // A page cannot add any.
          ...headers.filter(([name]) => /^user-agent$/i.test(name)),
          ['Origin', localOrigin(place.port)],
          ['Accept-Language', listLanguages(languages)],
          ['Cache-Control', 'no-cache'],
          ['Pragma', 'no-cache'],
          ...this.#cookieHeader(target, cookies),
        ],
      });
      listen<FromSocket>(channel, leave, async (message) => {
        if (message.type === 'close') return opened.close(message.code, message.reason);
        if (message.type === 'taken') return window.give(message.bytes);
        const { data } = message;
        if (typeof data !== 'string' && !(data instanceof Uint8Array)) throw new TypeError('Nobody can send this');
        post({ type: 'sent', bytes: await opened.send(data) });
      });
      post({ type: 'open', protocol: opened.protocol });
      opened.listen({
        onMessage: async (data) => {
          await window.take(data.length);
          if (typeof data === 'string') return post({ type: 'message', data });
          const copy = data.slice();
          post({ type: 'message', data: copy }, [copy.buffer]);
        },
        onClose: end,
      });
    } catch {
      end(1006, '', false);
    }
  }
}

/**
 * Receives messages from a preview. The app is on the same origin as its service worker, so they can come from the app
 * itself, and be anything. One that makes no sense ends its channel and nothing else: the kernel runs in this thread too.
 */
function listen<T>(channel: MessagePort, end: () => void, receive: (message: T) => unknown): void {
  channel.onmessage = async ({ data }: MessageEvent<T>) => {
    try {
      await receive(data);
    } catch {
      end();
    }
  };
}

/**
 * Remembers which app sends a form. Without a referrer, the browser does not say where a form comes from, and a form of
 * another website looks the same. But the page tells it, before the form is here or right after it.
 */
class Forms {
  #last: { from: number; time: number } | null = null;
  #wake: () => void = () => {};

  add(from: number): void {
    this.#last = { from, time: Date.now() };
    this.#wake();
  }

  /** The published port of the page that has sent the form. Null if no app has. Its word counts for one form. */
  async take(): Promise<number | null> {
    const isThere = () => this.#last !== null && Date.now() - this.#last.time < FORM_COUNTS;
    if (!isThere()) {
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        setTimeout(resolve, FORM_WAITS);
      });
    }
    const from = isThere() ? this.#last!.from : null;
    this.#last = null;
    return from;
  }
}

/** How much one side can send before the other has taken it. */
class Window {
  readonly #size: number;
  #left: number;
  #wake: () => void = () => {};
  #isClosed = false;

  constructor(size: number) {
    this.#size = size;
    this.#left = size;
  }

  /** Waits until there is room. A piece that is larger than the window goes when nothing else is on its way. */
  async take(bytes: number): Promise<void> {
    while (this.#left <= 0 && !this.#isClosed) await new Promise<void>((resolve) => (this.#wake = resolve));
    this.#left -= bytes;
  }

  /** The other side says that it has taken this much. Whatever it says, there is never more room than at first. */
  give(bytes: number): void {
    if (bytes > 0) this.#left = Math.min(this.#size, this.#left + bytes);
    this.#wake();
  }

  close(): void {
    this.#isClosed = true;
    this.#wake();
  }
}

function explain(error: unknown): { reason: PreviewProblem; message: string } {
  const { message } = error as Error;
  if (error instanceof PreviewError) return { reason: error.reason, message };
  if (error instanceof HttpError) return { reason: 'notHttp', message };
  if (!(error instanceof NetworkError)) console.warn(error);
  return { reason: 'broken', message };
}

/** An answer in the form that the browser needs. */
type Translated = Omit<PreviewAnswer, 'type' | 'id' | 'hasBody'> & Pick<HttpResponse, 'body'>;

// --- Headers -----------------------------------------------------------------------

const ALL_COOKIES: SameSite[] = ['strict', 'lax', 'none'];

/** Those that this adds itself. A page cannot set most of them, and it should not. */
const HIDDEN = /^(?:host|origin|referer|cookie|cookie2|accept-encoding|sec-fetch-.*|sec-websocket-.*)$/i;

const without = (headers: HeaderList, ...names: string[]) => headers.filter(([name]) => !names.includes(name.toLowerCase()));

const withDefault = (headers: HeaderList, name: string, value: string): HeaderList =>
  valueOf(headers, name.toLowerCase()) === null ? [...headers, [name, value]] : headers;

/** `de-DE, de, en` becomes `de-DE,de;q=0.9,en;q=0.8`, as browsers write it. */
const listLanguages = (languages: readonly string[]) =>
  languages.slice(0, 9).map((language, i) => (i ? `${language};q=${(1 - i / 10).toFixed(1)}` : language)).join(',') || 'en';

/** Text in headers is UTF-8, but each character there stands for one byte. */
const encode = (text: string) => Array.from(new TextEncoder().encode(text), (byte) => String.fromCharCode(byte)).join('');
const decode = (bytes: string) => new TextDecoder().decode(Uint8Array.from(bytes, (character) => character.charCodeAt(0)));

/** Only `EventSource` asks for exactly this. */
const isEventSource = ({ headers }: PreviewRequest) => valueOf(headers, 'accept') === 'text/event-stream';

const eventKey = ({ client, port, target }: PreviewRequest) => `${client} ${port} ${target}`;

/** Not Brotli or Zstandard, where a few bytes can become gigabytes at once. With these two, it is at most 1032 times as much. */
function decompress(body: ReadableStream<Uint8Array>, encoding: string): ReadableStream<Uint8Array> {
  const format = ({ gzip: 'gzip', 'x-gzip': 'gzip', deflate: 'deflate' } as const)[encoding];
  if (!format) throw new HttpError(`The app has compressed its answer with ${encoding}, although nobody has asked for that`);
  return body.pipeThrough(new DecompressionStream(format) as ReadableWritablePair<Uint8Array, Uint8Array>);
}

/** Many apps do not want to be in a frame, or do not say that they do not mind. Here they are at home. */
function allowInFrame(headers: HeaderList): HeaderList {
  const allowed = without(headers, 'x-frame-options', 'cross-origin-resource-policy').map(([name, value]): [string, string] =>
    [name, isPolicy(name) ? value.replace(/(^|[;,])\s*frame-ancestors[^;,]*/gi, '$1') : value]);
  allowed.push(['Cross-Origin-Resource-Policy', 'cross-origin']);
  // The page with the machine can only have shared memory if all of its frames agree to this.
  return withDefault(allowed, 'Cross-Origin-Embedder-Policy', 'credentialless');
}

const isPolicy = (name: string) => name.toLowerCase() === 'content-security-policy';

/** Adds our script to what the app's `Content-Security-Policy` allows. Returns the nonce that it needs, if any. */
function allowScript(headers: HeaderList, script: string): { headers: HeaderList; nonce: string | null } {
  let nonce: string | null = null;
  const allow = (policy: string) => {
    const directives = policy.split(';').map((directive) => directive.trim()).filter((directive) =>
      // A real localhost is exempt from this, but not every browser knows that our names are the same.
      directive && !/^upgrade-insecure-requests\b/i.test(directive));
    const find = (name: string) => directives.findIndex((directive) => directive.toLowerCase().split(/\s/, 1)[0] === name);
    const index = [find('script-src-elem'), find('script-src'), find('default-src')].find((index) => index >= 0) ?? -1;
    if (index < 0) return directives.join('; ');
    const [name, ...sources] = directives[index]!.split(/\s+/);
    const [, known] = /'nonce-([^']+)'/.exec(directives[index]!) ?? [];
    if (known && !nonce) nonce = known;
    if (nonce === known && known) return directives.join('; ');
    const needsNonce = sources.some((source) => /^'strict-dynamic'$/i.test(source));
    if (needsNonce) nonce ??= btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(12))));
    const others = sources.filter((source) => !/^'none'$/i.test(source));
    directives[index] = [name, ...others, needsNonce ? `'nonce-${nonce}'` : script].join(' ');
    return directives.join('; ');
  };
  const allowed = headers.map(([name, value]): [string, string] => [name, isPolicy(name) ? value.split(',').map(allow).join(', ') : value]);
  return { headers: allowed, nonce };
}
