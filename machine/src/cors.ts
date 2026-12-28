// What a page may ask of the apps at other ports, and what it gets to see of their answers.
//
// To a browser, everything that a service worker answers is the page's own, so it checks nothing between
// http://localhost:8080 and http://localhost:3000. This does, with the rules of the Fetch standard:
// https://fetch.spec.whatwg.org/#http-cors-protocol
//
// An app can also send its requests here without the browser, so whatever a request says about itself can be
// a lie. It never gets more for it than a page can get from a browser.

import { valueOf, type HeaderList, type HttpResponse } from './http.ts';
import { localOrigin } from './preview-address.ts';
import type { PreviewRequest } from './preview-messages.ts';

/** The page may not have this. The message is for its console. */
export class BlockedError extends Error {}

/** What an app allows at one address. */
interface Permit {
  /** Milliseconds since 1970. */
  until: number;
  methods: string[];
  /** In small letters. */
  headers: string[];
}

/** The oldest permits and addresses are forgotten when there are more than this. */
const MAX_KNOWN = 200;
/** How long a permit lasts if the app does not say it, and at most, in seconds. As in Chrome. */
const USUAL_AGE = 5;
const MAX_AGE = 7200;

export class Cors {
  /** By page, address, and whether cookies go along. */
  readonly #permits = new Map<string, Permit>();
  /** Addresses of pictures, sounds and videos whose server does not say what they are. Only the start of a file shows it. */
  readonly #media = new Set<string>();

  /** Another container can be at a port now. */
  clear(): void {
    this.#permits.clear();
    this.#media.clear();
  }

  /**
   * Asks the app before a request that no form could send, because it may not expect it from another page. Fails if it
   * says no. `send` brings it the question.
   */
  async askFirst(request: PreviewRequest, origin: string, send: (question: PreviewRequest) => Promise<HttpResponse>): Promise<void> {
    const { method, port, target, cookies } = request;
    const names = [...new Set(request.headers.filter((header) => !isSimple(header)).map(([name]) => name.toLowerCase()))].sort();
    if (SIMPLE_METHOD.test(method) && !names.length) return;
    const key = keyOf(origin, port, target, Boolean(cookies));
    const known = this.#permits.get(key);
    if (known && known.until > Date.now() && !whatIsMissing(known, request, names)) return;

    const question = request.headers.filter(([name]) => name.toLowerCase() === 'user-agent');
    question.push(['Access-Control-Request-Method', method]);
    if (names.length) question.push(['Access-Control-Request-Headers', names.join(',')]);
    const { status, headers, body } = await send({ ...request, method: 'OPTIONS', headers: question, body: null, cookies: null });
    await body?.cancel();
    const problem = whyUnreadable(request, origin, headers) ?? (status >= 200 && status < 300 ? null : 'It does not have HTTP ok status.');
    if (problem) throw blocked(request, origin, `Response to preflight request doesn't pass access control check: ${problem}`);
    const permit = {
      until: Date.now() + readAge(headers) * 1000,
      methods: readList(headers, 'access-control-allow-methods'),
      headers: readList(headers, 'access-control-allow-headers').map((name) => name.toLowerCase()),
    };
    const missing = whatIsMissing(permit, request, names);
    if (missing) throw blocked(request, origin, missing);
    this.#permits.delete(key);
    this.#permits.set(key, permit);
    forgetOldest(this.#permits);
  }

  /** What the page gets of an answer. Fails if it may not have it. */
  async check<T extends HttpResponse>(request: PreviewRequest, origin: string, response: T): Promise<T> {
    try {
      if (request.mode === 'no-cors') return await this.#load(request, origin, response);
      const problem = whyUnreadable(request, origin, response.headers);
      if (problem) throw blocked(request, origin, problem);
      const names = readList(response.headers, 'access-control-expose-headers').map((name) => name.toLowerCase());
      const showsAll = !request.cookies && names.includes('*');
      const headers = response.headers.filter(([name]) => showsAll || names.includes(name.toLowerCase()) || isShown(name, response));
      return { ...response, headers };
    } catch (error) {
      // If something has read the start of it already, that has given it back.
      await response.body?.cancel().catch(() => {});
      throw error;
    }
  }

  /**
   * For an element that shows or runs a file of another app, such as a picture. That needs no permission, because the
   * browser keeps the file from scripts. But it does not do that with what comes from a service worker. So this has to be
   * a kind of file that elements load, and never a page or data.
   */
  async #load<T extends HttpResponse>(request: PreviewRequest, origin: string, response: T): Promise<T> {
    const { destination, port, target } = request;
    const { status, body } = response;
    const headers = response.headers.filter(([name]) => isShown(name, response));
    if (isRedirect(response)) return { ...response, headers };
    if (!destination) {
      // `fetch` with `no-cors`, or `sendBeacon`. In a browser, the answer does not say anything.
      await body?.cancel();
      return { ...response, status: 200, statusText: '', headers: [], body: null };
    }
    const refuse = (reason: string) => new BlockedError(`A page from '${origin}' cannot load '${addressOf(request)}', because ${reason}.`);
    if (valueOf(response.headers, 'cross-origin-resource-policy') === 'same-origin') throw refuse("its 'Cross-Origin-Resource-Policy' is 'same-origin'");
    const isFine = LOADABLE.test(valueOf(headers, 'content-type') ?? '') || !whyUnreadable(request, origin, response.headers);
    if (!body || isFine) return { ...response, headers };

    const { start, whole } = await peek(body);
    const key = keyOf(port, target);
    if (MEDIA.test(start)) {
      this.#media.add(key);
      forgetOldest(this.#media);
    } else if (start && !(status === 206 && this.#media.has(key))) {
      await whole.cancel();
      throw refuse('the answer is not a picture, a sound, a video, a style or a script');
    }
    return { ...response, headers, body: whole };
  }
}

const addressOf = ({ port, target }: PreviewRequest) => localOrigin(port) + target;

const blocked = (request: PreviewRequest, origin: string, problem: string) =>
  new BlockedError(`Access to ${request.destination || 'fetch'} at '${addressOf(request)}' from origin '${origin}' has been blocked by CORS policy: ${problem}`);

/** One text could not keep them apart: port 300 with the path `0/a` looks like port 3000 with `/a`. */
const keyOf = (...parts: (string | number | boolean)[]) => JSON.stringify(parts);

function forgetOldest(known: { size: number; keys(): Iterator<string>; delete(key: string): boolean }): void {
  if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!);
}

// --- What a page can send ----------------------------------------------------------

/** Those of links and forms. */
const SIMPLE_METHOD = /^(?:GET|HEAD|POST)$/;

/** Only the browser sets these, except for the first one. */
const OF_BROWSER = /^(?:user-agent|accept-encoding|cookie|host|origin|ping-from|ping-to|referer|save-data|sec-.*|upgrade-insecure-requests)$/i;

/** The types of what forms send, and of `<a ping>`. */
const OF_FORM = /^(?:application\/x-www-form-urlencoded|multipart\/form-data|text\/plain|text\/ping)\s*(?:;|$)/i;

/** Whether every page can send this header everywhere. The standard calls the others "CORS-unsafe". */
function isSimple([name, value]: [name: string, value: string]): boolean {
  if (OF_BROWSER.test(name)) return true;
  if (value.length > 128) return false;
  if (/^range$/i.test(name)) return /^bytes=\d+-\d*$/.test(value);
  if (/^content-type$/i.test(name) && !OF_FORM.test(value)) return false;
  return /^(?:accept|accept-language|content-language|content-type)$/i.test(name) && !/[\0-\x08\x0a-\x1f"():<>?@[\\\]{}\x7f]/.test(value);
}

/** A request to another port, as a browser lets a page make it. */
export function asFromPage(request: PreviewRequest): PreviewRequest {
  const body = /^(?:GET|HEAD)$/.test(request.method) ? null : request.body;
  if (request.mode !== 'no-cors' || !SIMPLE_METHOD.test(request.method)) return { ...request, mode: 'cors', body };
  return { ...request, headers: request.headers.filter(isSimple), body };
}

// --- What an app allows ------------------------------------------------------------

/** Why a page cannot read an answer with these headers, in Chrome's words. Null if it can. */
function whyUnreadable({ cookies }: PreviewRequest, origin: string, headers: HeaderList): string | null {
  const allowed = valueOf(headers, 'access-control-allow-origin');
  if (allowed === null) return "No 'Access-Control-Allow-Origin' header is present on the requested resource.";
  if (allowed === '*' && !cookies) return null;
  if (allowed === '*') return "The value of the 'Access-Control-Allow-Origin' header in the response must not be the wildcard '*' when the request's credentials mode is 'include'.";
  if (allowed !== origin) return `The 'Access-Control-Allow-Origin' header has a value '${allowed.slice(0, 200)}' that is not equal to the supplied origin.`;
  if (!cookies || valueOf(headers, 'access-control-allow-credentials') === 'true') return null;
  return "The value of the 'Access-Control-Allow-Credentials' header in the response must be 'true' when the request's credentials mode is 'include'.";
}

/** What a permit does not cover, in Chrome's words. Null if it covers the request. `names` are its headers that are not simple. */
function whatIsMissing({ methods, headers }: Permit, { method, cookies }: PreviewRequest, names: string[]): string | null {
  // With cookies, * is a name like any other.
  const allowsAll = (list: string[]) => !cookies && list.includes('*');
  if (!SIMPLE_METHOD.test(method) && !methods.includes(method) && !allowsAll(methods)) {
    return `Method ${method} is not allowed by Access-Control-Allow-Methods in preflight response.`;
  }
  const name = names.find((name) => !headers.includes(name) && (name === 'authorization' || !allowsAll(headers)));
  return name === undefined ? null : `Request header field ${name} is not allowed by Access-Control-Allow-Headers in preflight response.`;
}

const readList = (headers: HeaderList, name: string) => (valueOf(headers, name) ?? '').split(',').map((part) => part.trim()).filter(Boolean);

function readAge(headers: HeaderList): number {
  const age = valueOf(headers, 'access-control-max-age') ?? '';
  return /^-?\d+$/.test(age) ? Math.min(Number(age), MAX_AGE) : USUAL_AGE;
}

// --- What a page can see -----------------------------------------------------------

const isRedirect = ({ status, headers }: HttpResponse) => status >= 300 && status < 400 && valueOf(headers, 'location') !== null;

/** Whether the page sees this header although the app does not mention it, or the browser needs it. */
function isShown(name: string, response: HttpResponse): boolean {
  if (/^location$/i.test(name)) return isRedirect(response);
  if (/^content-range$/i.test(name)) return response.status === 206;
  return /^(?:accept-ranges|cache-control|content-language|content-length|content-type|expires|last-modified|pragma|x-content-type-options)$/i.test(name);
}

/** The types of pictures, sounds, videos, styles and scripts. Not of fonts, because browsers want permission for them. */
const LOADABLE = /^\s*(?:(?:image|audio|video)\/|text\/css\b|(?:text|application)\/(?:x-)?(?:java|ecma|j|live)script|application\/(?:ogg|x-mpegurl|vnd\.apple\.mpegurl)\b)/i;

/**
 * How pictures, sounds and videos start: PNG, JPEG, GIF, icons, JPEG XL, WebP, WAV, AVI, AVIF and MP4, WebM, Ogg, FLAC, MP3
 * and AAC. Storage servers often do not know what they have. No page and no data starts like this.
 */
const MEDIA = /^(?:\x89PNG|\xff\xd8\xff|GIF8[79]a|\0\0[\x01\x02]\0|\0\0\0\x0cJXL |RIFF[^]{4}(?:WEBP|WAVE|AVI )|\0\0\0[^]ftyp|\x1aE\xdf\xa3|OggS|fLaC|ID3[\x02-\x04]|\xff[\xf0-\xfb])/;

/** The first 12 bytes of a body as characters, or fewer if it is shorter, and then the whole of it. */
async function peek(body: ReadableStream<Uint8Array>): Promise<{ start: string; whole: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const pieces: Uint8Array[] = [];
  let start = '';
  while (start.length < 12) {
    const { value } = await reader.read();
    if (!value) break;
    pieces.push(value);
    start += String.fromCharCode(...value.subarray(0, 12 - start.length));
  }
  const whole = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const value = pieces.shift() ?? (await reader.read()).value;
      if (value) controller.enqueue(value);
      else controller.close();
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
  return { start, whole };
}
