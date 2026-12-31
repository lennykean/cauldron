// Talks to registries, as the OCI Distribution Specification says, and with the
// tokens that Docker's own registry uses and all others copied from it.

import { type Descriptor, type Document, DOCUMENT_TYPES, readDocument } from './documents.ts';
import { fullName, type Reference, REGISTRY, repositoryName, shortName } from './reference.ts';
import type { RegistryAccess } from '../images.ts';
import type { Fetch } from './local-registry.ts';
import { ImageError, type ImageInRegistry } from '../types.ts';

export type Headers = Record<string, string>;

/** What the header `X-Registry-Auth` can contain. */
export interface Login {
  username?: string;
  password?: string;
  /** From a registry that does not want the password again. */
  identitytoken?: string;
  /** For the registry itself, without asking for another one. */
  registrytoken?: string;
}

export function readLogin(header: string | null): Login | null {
  if (!header) return null;
  try {
    const bytes = Uint8Array.fromBase64(header.replace(/=+$/, ''), { alphabet: /[+/]/.test(header) ? 'base64' : 'base64url' });
    const { username, password, identitytoken, registrytoken } = JSON.parse(new TextDecoder().decode(bytes)) as Login;
    return username || identitytoken || registrytoken ? { username, password, identitytoken, registrytoken } : null;
  } catch {
    // Docker also goes on without a login. Public images need none.
    return null;
  }
}

/** An address where the images of a registry are. */
export interface Endpoint {
  /** `/v2/` comes behind it. */
  address: string;
  /** If it fails, there is another one. */
  isMirror: boolean;
  /** Takes the place of the browser's own, which only reaches the PC and not the containers. */
  fetch?: Fetch;
}

/** Is it on this computer? For the page, that is what containers publish. */
export const isLocal = (host: string): boolean => /^(localhost|127(\.\d+){3}|\[::1\])(:\d+)?$/.test(host);

/** The registry's own address. */
function addressOf(registry: string): string {
  // As in Docker, only this computer can be reached without encryption.
  return `${isLocal(registry) ? 'http' : 'https'}://${registry === 'docker.io' ? 'registry-1.docker.io' : registry}`;
}

/** Where to ask for an image. The first one that has it counts. */
export function endpoints({ registry }: Reference, { proxy, mirrors = {}, local, bridge }: Access): Endpoint[] {
  if (local && isLocal(registry)) return [{ address: addressOf(registry), isMirror: false, fetch: local }];
  if (needsBridge(proxy)) {
    const fetch = bridge?.();
    if (!fetch) throw new ImageError('failed', 'This site can’t download images by itself. Turn on the bridge or use the Cauldron extension.');
    // Upload Locations are resolved by URL, which folds host case and omits default ports.
    const origin = URL.parse(addressOf(registry))?.origin;
    if (!origin) throw new ImageError('failed', 'Invalid registry address: ' + registry);
    return [{ address: origin, isMirror: false, fetch }];
  }
  if (proxy) return [{ address: new URL(`${proxy}${registry}`, location.href).href, isMirror: false }];
  const itself = { address: addressOf(registry), isMirror: false };
  const mirror = mirrors[registry];
  return mirror ? [{ address: mirror.replace(/\/$/, ''), isMirror: true }, itself] : [itself];
}

export const needsBridge = (proxy?: string): boolean => !!proxy?.startsWith('cauldron-static:');

/** What the store works with. */
export interface Access extends RegistryAccess {
  /** Reaches registries on this computer. */
  local?: Fetch;
  /** Re-evaluated for each operation, as the bridge can come and go. */
  bridge?: () => Fetch | undefined;
}

/** Docker Hub always wants a token from the same place, so there is no need to be sent away first. */
const DOCKER_HUB = 'https://registry-1.docker.io';
const DOCKER_HUB_CHALLENGE = 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"';

/** The browser must not add anything of the user, or keep a copy of what we keep ourselves. */
export const REQUEST: RequestInit = { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' };

/** For small answers. Layers have other rules, see download.ts. */
const TIMEOUT = 30_000;
/** Somebody waits at a prompt. */
const LOGIN_TIMEOUT = 30_000;
const LARGEST_DOCUMENT = 16 << 20;
/** Registries say how long a token is valid. This is for those that do not. */
const TOKEN_LIFETIME = 60_000;
/** Nobody wants to wait longer for something small, in milliseconds. */
const LONGEST_WAIT = 10_000;

/** Tokens that are still valid, for the next pull from the same repository. */
export type Tokens = Map<string, { authorization: string; until: number }>;

/** What a registry says about one of its documents. */
export interface Found {
  document: Document;
  digest: string;
  bytes: Uint8Array;
}

const DOCUMENTS = { accept: DOCUMENT_TYPES.join(', ') };
const BYTES = { 'content-type': 'application/octet-stream' };

/** How often to begin with an upload. */
const UPLOAD_ATTEMPTS = 3;

/** What somebody wants from a registry. */
type Purpose = 'pull' | 'push' | 'login';

/** A request, without the login. */
interface Ask {
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT';
  headers?: Headers;
  body?: Blob | URLSearchParams;
  /** For something large: learns how many bytes were sent. */
  onProgress?: (done: number) => void;
}

/** One repository in a registry, such as `library/nginx` on Docker Hub. */
export class Repository {
  readonly #reference: Reference;
  readonly #endpoint: Endpoint;
  readonly #login: Login | null;
  readonly #tokens: Tokens;
  readonly #signal: AbortSignal;
  readonly #purpose: Purpose;
  /** The header that the last answer wanted. Null if it wanted none so far. */
  #authorization: Promise<string | null> = Promise.resolve(null);
  /** What the registry wants to see from now on instead of the password, if it has said so. */
  #identityToken = '';

  constructor(reference: Reference, endpoint: Endpoint, login: Login | null, tokens: Tokens, signal: AbortSignal, purpose: Purpose = 'pull') {
    this.#reference = reference;
    this.#endpoint = endpoint;
    this.#login = login;
    this.#tokens = tokens;
    this.#signal = signal;
    this.#purpose = purpose;
    if (endpoint.address === DOCKER_HUB) this.#authorization = this.#authorize(DOCKER_HUB_CHALLENGE, null);
    // Whoever needs it gets the error.
    this.#authorization.catch(() => {});
  }

  /** For example `docker.io/library/nginx`. */
  get name(): string {
    return repositoryName(this.#reference);
  }

  /** Whether this pull uses a user-supplied login. Only this fact belongs in the catalog. */
  get usesLogin(): boolean {
    return this.#login !== null;
  }

  /** How to reach this registry, if not in the usual way. */
  get fetch(): Fetch | undefined {
    return this.#endpoint.fetch;
  }

  // --- Pull ------------------------------------------------------------------------

  /** The digest that the name stands for right now, or null if we may not have it. Unlike `document`, this does not count towards Docker Hub's limit. */
  async currentDigest(): Promise<string | null> {
    const { tag, digest } = this.#reference;
    const response = await this.#ask(`manifests/${digest ?? tag}`, { method: 'HEAD', headers: DOCUMENTS });
    return response.ok ? (digest ?? response.headers.get('docker-content-digest')) : null;
  }

  /** Fetches a manifest or a list of manifests. Without an entry of a list, it is the one that the image's name stands for. */
  async document(entry?: Descriptor): Promise<Found> {
    const { tag, digest: wanted = null } = entry ? { tag: '', digest: entry.digest } : this.#reference;
    const response = await this.#ask(`manifests/${wanted ?? tag}`, { headers: DOCUMENTS });
    if (!response.ok) throw await this.#refusal(response);
    const what = `the manifest of ${shortName(fullName(this.#reference))}`;
    const bytes = await collect(what, response);
    const digest = await digestOf(bytes);
    // For a tag, the header is the only thing to compare with.
    const promised = wanted ?? response.headers.get('docker-content-digest') ?? digest;
    checkDigest(what, promised, digest);
    return { document: readDocument(what, bytes), digest, bytes };
  }

  /** Fetches the config of an image. */
  config(blob: Descriptor): Promise<Uint8Array> {
    return this.blob(`the config of ${shortName(fullName(this.#reference))}`, blob);
  }

  /** Fetches something small. `what` is for messages. */
  async blob(what: string, blob: Descriptor): Promise<Uint8Array> {
    const response = await this.#ask(`blobs/${blob.digest}`);
    if (!response.ok) throw await this.#refusal(response);
    const bytes = await collect(what, response);
    checkDigest(what, blob.digest, await digestOf(bytes));
    return bytes;
  }

  /** What a worker needs to download a blob itself. */
  async request(blob: Descriptor): Promise<{ url: string; headers: Headers }> {
    return { url: this.#url(`blobs/${blob.digest}`), headers: await this.#headers({}) };
  }

  // --- Push ------------------------------------------------------------------------

  async has(digest: string): Promise<boolean> {
    return (await this.#ask(`blobs/${digest}`, { method: 'HEAD' })).ok;
  }

  /** Takes a blob over from another repository. Returns false if the registry cannot or will not do this. */
  async mount(digest: string, from: string): Promise<boolean> {
    const { registry } = this.#reference;
    if (!from.startsWith(`${registry}/`)) return false;
    const query = new URLSearchParams({ mount: digest, from: from.slice(registry.length + 1) });
    const response = await this.#ask(`blobs/uploads/?${query}`, { method: 'POST' });
    // Otherwise it begins an upload, which nobody has to finish.
    await response.body?.cancel();
    return response.status === 201;
  }

  async upload(blob: Blob, digest: string, onProgress: (done: number) => void = () => {}): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      const start = await this.#ask('blobs/uploads/', { method: 'POST' });
      const place = start.headers.get('location');
      if (start.status !== 202 || !place) throw await this.#refusal(start);
      await start.body?.cancel();
      const target = new URL(place, start.url || this.#url('blobs/uploads/'));
      target.searchParams.set('digest', digest);
      const response = await this.#ask(target.href, { method: 'PUT', headers: BYTES, body: blob, onProgress }).catch((error) => {
        this.#signal.throwIfAborted();
        if (error instanceof ImageError) throw error;
        if (attempt === UPLOAD_ATTEMPTS) throw unreachable(target.href, error);
      });
      if (response?.ok) return void (await response.body?.cancel());
      if (response && (!isBusy(response) || attempt === UPLOAD_ATTEMPTS)) throw await this.#refusal(response);
      await response?.body?.cancel();
      await pause(attempt, this.#signal);
    }
  }

  /** Gives the reference's tag to a manifest. Everything that the manifest names has to be there. */
  async putManifest(bytes: Uint8Array<ArrayBuffer>, type: string): Promise<void> {
    const response = await this.#ask(`manifests/${this.#reference.tag}`, { method: 'PUT', headers: { 'content-type': type }, body: new Blob([bytes]) });
    if (!response.ok) throw await this.#refusal(response);
    await response.body?.cancel();
  }

  // --- Tokens ----------------------------------------------------------------------

  /** Returns the identity token, if the registry has one for this user. */
  async checkLogin(): Promise<string> {
    const { ok, status, statusText, body } = await this.#ask(`${this.#endpoint.address}/v2/`);
    await body?.cancel();
    if (ok) return this.#identityToken;
    throw new ImageError(status === 401 || status === 403 ? 'denied' : 'failed', `login attempt to ${addressOf(this.#reference.registry)}/v2/ failed with status: ${status} ${statusText}`);
  }

  /**
   * New headers for somebody whose request was refused with this challenge. Null if there is no
   * way to get in.
   */
  async refused(headers: Headers, challenge: string): Promise<Headers | null> {
    const refused = headers.authorization ?? null;
    // Another request may have been refused before, and has a new token already.
    if (refused === (await this.#authorization)) this.#authorization = this.#authorize(challenge, refused);
    const authorization = await this.#authorization;
    return authorization ? { ...headers, authorization } : null;
  }

  #url(path: string): string {
    return `${this.#endpoint.address}/v2/${this.#reference.repository}/${path}`;
  }

  async #headers(headers: Headers): Promise<Headers> {
    const authorization = await this.#authorization;
    return authorization ? { ...headers, authorization } : headers;
  }

  /** `place` is a path in this repository, or a whole address. */
  async #ask(place: string, request: Ask = {}): Promise<Response> {
    const url = place.includes('://') ? place : this.#url(place);
    // Registries can send uploads to other servers, which must not see the login.
    const isElsewhere = !url.startsWith(`${this.#endpoint.address}/`);
    let headers = isElsewhere ? (request.headers ?? {}) : await this.#headers(request.headers ?? {});
    for (let attempt = 1; ; attempt++) {
      const response = await this.#send(url, { ...request, headers });
      if (response.status !== 401 || attempt === 3 || isElsewhere) return response;
      // A token request can need this same host. Release the connection first,
      // keeping the registry's explanation in case we cannot answer the challenge.
      const body = await collect('the registry challenge', response);
      const fresh = await this.refused(headers, response.headers.get('www-authenticate') ?? '');
      if (!fresh) return new Response(body, response);
      headers = fresh;
    }
  }

  /** Sends a request. If the registry cannot be reached or is busy, this tries again. */
  async #send(url: string, { onProgress, ...init }: Ask): Promise<Response> {
    // Whoever uploads something large has to begin again at an earlier step.
    const ask = this.#endpoint.fetch;
    if (onProgress) return ask ? ask(url, { ...init, signal: this.#signal, onSent: onProgress }) : sendLarge(url, init, onProgress, this.#signal);
    const attempts = this.#endpoint.isMirror ? 1 : 4;
    for (let attempt = 1; ; attempt++) {
      let wait = 0;
      try {
        const signal = AbortSignal.any([this.#signal, AbortSignal.timeout(TIMEOUT)]);
        const response = await (ask ?? fetch)(url, { ...REQUEST, ...init, signal });
        wait = timeToWait(response);
        // Whoever has reached the limit of Docker Hub should know it now, and not in an hour.
        if (!isBusy(response) || attempt === attempts || wait > LONGEST_WAIT) return response;
        await response.body?.cancel();
      } catch (error) {
        this.#signal.throwIfAborted();
        if (error instanceof ImageError) throw error;
        if (attempt === attempts) throw unreachable(url, error);
      }
      await pause(attempt, this.#signal, wait);
    }
  }

  /** Finds out what to answer to a challenge such as `Bearer realm="https://auth.docker.io/token",service="…"`. */
  async #authorize(challenge: string, refused: string | null): Promise<string | null> {
    const login = this.#login;
    if (login?.registrytoken) return refused ? null : `Bearer ${login.registrytoken}`;
    const scheme = /^\s*(\w+)/.exec(challenge)?.[1].toLowerCase();
    if (scheme === 'basic') return login?.username && !refused ? basic(login) : null;
    const field = (name: string) => new RegExp(`${name}="([^"]*)"`, 'i').exec(challenge)?.[1];
    const realm = field('realm');
    if (scheme !== 'bearer' || !realm || !URL.canParse(realm)) return null;
    const service = field('service') ?? '';
    const scope = field('scope') ?? this.#scope();
    const key = JSON.stringify([realm, service, scope, login]);
    const known = this.#tokens.get(key);
    if (known && known.authorization !== refused && known.until > Date.now()) return known.authorization;
    const token = await this.#fetchToken(realm, service, scope);
    this.#tokens.set(key, token);
    return token.authorization;
  }

  /** What the token has to be good for. */
  #scope(): string {
    if (this.#purpose === 'login') return '';
    return `repository:${this.#reference.repository}:${this.#purpose === 'push' ? 'pull,push' : 'pull'}`;
  }

  async #fetchToken(realm: string, service: string, scope: string): Promise<{ authorization: string; until: number }> {
    const login = this.#login;
    const url = new URL(realm);
    const init: Ask = {};
    if (login?.identitytoken) {
      init.method = 'POST';
      init.body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: login.identitytoken,
        client_id: 'docker',
        service,
        scope,
      });
    } else {
      if (service) url.searchParams.set('service', service);
      // There can be several, with spaces in between.
      for (const one of scope.split(' ').filter(Boolean)) url.searchParams.append('scope', one);
      if (login?.username) {
        url.searchParams.set('account', login.username);
        init.headers = { authorization: basic(login) };
      }
      if (this.#purpose === 'login') {
        url.searchParams.set('client_id', 'docker');
        url.searchParams.set('offline_token', 'true');
      }
    }
    const response = await this.#send(url.href, init);
    if (!response.ok) throw await this.#refusal(response);
    const { token, access_token, refresh_token, expires_in } = (await response.json()) as Record<string, unknown>;
    const found = token || access_token;
    if (typeof found !== 'string') throw new ImageError('failed', noEntry(this.#reference.registry, 'authorization server did not include a token in the response'));
    if (typeof refresh_token === 'string') this.#identityToken = refresh_token;
    // A little less than the registry says, because the way there takes time too.
    const lifetime = typeof expires_in === 'number' ? expires_in * 900 : TOKEN_LIFETIME;
    return { authorization: `Bearer ${found}`, until: Date.now() + lifetime };
  }

  #refusal(response: Response): Promise<ImageError> {
    return refusal(response, this.#reference, this.#purpose);
  }
}

/** `fetch` does not tell how far it is with sending something. Browsers have another way, which does. */
function sendLarge(url: string, { method = 'PUT', headers = {}, body }: Ask, onProgress: (done: number) => void, signal: AbortSignal): Promise<Response> {
  if (typeof XMLHttpRequest === 'undefined') return fetch(url, { ...REQUEST, method, headers, body, signal });
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  const request = new XMLHttpRequest();
  request.open(method, url);
  for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
  request.upload.onprogress = ({ loaded }) => onProgress(loaded);
  request.onload = () => {
    const { status, statusText, responseText } = request;
    const retryAfter = request.getResponseHeader('retry-after');
    const challenge = request.getResponseHeader('www-authenticate');
    resolve(
      new Response(responseText || null, {
        status,
        statusText,
        headers: { ...(retryAfter ? { 'retry-after': retryAfter } : {}), ...(challenge ? { 'www-authenticate': challenge } : {}) },
      }),
    );
  };
  request.onerror = () => reject(new Error('the connection broke'));
  const abort = () => {
    request.abort();
    reject(signal.reason);
  };
  signal.addEventListener('abort', abort);
  request.onloadend = () => signal.removeEventListener('abort', abort);
  request.send(body);
  return promise;
}

/** Fails if the registry does not accept the login. Returns what replaces the password from now on, if there is something. */
export async function checkLogin(registry: string, header: string, access: Access, signal?: AbortSignal): Promise<string> {
  if (!REGISTRY.test(registry)) throw new ImageError('failed', `${JSON.stringify(registry)} is not the name of a registry`);
  const login = readLogin(header);
  if (!login) throw new ImageError('failed', noEntry(registry, 'no basic auth credentials'));
  const reference = { registry, repository: '', tag: '', digest: null };
  const timeout = AbortSignal.timeout(LOGIN_TIMEOUT);
  const either = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    // A mirror could accept everybody.
    return await new Repository(reference, endpoints(reference, access).at(-1)!, login, new Map(), either, 'login').checkLogin();
  } catch (error) {
    if (error !== timeout.reason) throw error;
    throw new ImageError('failed', noEntry(registry, 'the registry does not answer'));
  }
}

/** Docker Hub answers this at another address than the rest. */
const DOCKER_HUB_SEARCH = 'https://index.docker.io';

/** Asks the registry itself, because a mirror only knows what somebody has pulled. It needs no login. */
export async function searchRegistry(registry: string, term: string, limit: number, access: Access, signal?: AbortSignal): Promise<ImageInRegistry[]> {
  if (!REGISTRY.test(registry)) throw new ImageError('failed', `${JSON.stringify(registry)} is not the name of a registry`);
  const { address, fetch: ownFetch } = endpoints({ registry, repository: '', tag: '', digest: null }, access).at(-1)!;
  const isDirect = registry === 'docker.io' && (!access.proxy || !!ownFetch);
  const url = `${isDirect ? DOCKER_HUB_SEARCH : address}/v1/search?${new URLSearchParams({ q: term, n: String(limit) })}`;
  const timeout = AbortSignal.timeout(TIMEOUT);
  let response: Response;
  try {
    response = await (ownFetch ?? fetch)(url, { ...REQUEST, headers: { accept: 'application/json' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (error) {
    signal?.throwIfAborted();
    throw new ImageError('failed', error === timeout.reason ? `${registry} does not answer` : `Cannot reach ${registry}: ${(error as Error).message}`);
  }
  if (!response.ok) await response.body?.cancel();
  if (response.status === 404) throw new ImageError('failed', `${registry} has no search`);
  if (response.status === 429) throw new ImageError('failed', `${registry} wants fewer questions. It answers again in a minute`);
  if (!response.ok) throw new ImageError('failed', `${registry} answers the search with ${response.status}`);
  const { results } = (await response.json().catch(() => ({}))) as { results?: Record<string, unknown>[] };
  if (!Array.isArray(results)) throw new ImageError('failed', `${registry} has given an answer to the search that nobody can read`);
  return results.slice(0, limit).map(({ name, description, star_count, is_official }) => ({
    name: String(name ?? ''),
    description: String(description ?? ''),
    stars: Number(star_count) || 0,
    isOfficial: is_official === true,
  }));
}

/** What Docker says if it does not even get in. */
const noEntry = (registry: string, reason: string): string => `Get "${addressOf(registry)}/v2/": ${reason}`;

/** Says what Docker says about such an answer. */
async function refusal(response: Response, reference: Reference, purpose: Purpose): Promise<ImageError> {
  const { status, statusText } = response;
  const message = errorMessage(status, await response.text().catch(() => ''));
  const isDenied = status === 401 || status === 403;
  if (purpose === 'login') {
    const reason = message || (isDenied ? 'unauthorized: authentication required' : `received unexpected HTTP status: ${status} ${statusText}`);
    return new ImageError(isDenied ? 'denied' : 'failed', noEntry(reference.registry, reason));
  }
  if (isDenied && purpose === 'push') {
    const reason = message ? `: server message: ${message}` : '';
    return new ImageError('denied', `push access denied, repository does not exist or may require authorization${reason}`);
  }
  if (isDenied) {
    const reason = message ? `: ${message}` : '';
    return new ImageError(
      'denied',
      `pull access denied for ${shortName(repositoryName(reference))}, repository does not exist or may require 'docker login'${reason}`,
    );
  }
  if (status === 404) return new ImageError('notFound', `manifest for ${shortName(fullName(reference))} not found: ${message || 'manifest unknown'}`);
  if (status === 429) return new ImageError('failed', message || 'toomanyrequests: the registry wants to be asked less often');
  return new ImageError('failed', `received unexpected HTTP status: ${status} ${statusText}${message ? ` (${message})` : ''}`);
}

/** Finds the text in `{"errors": [{"code": "DENIED", "message": "…"}]}`, or in `{"details": "…"}` from Docker Hub's server for tokens. */
function errorMessage(status: number, body: string): string {
  try {
    const { errors, details, message } = JSON.parse(body);
    const [first] = errors ?? [];
    if (first) return first.code ? `${String(first.code).toLowerCase().replaceAll('_', ' ')}: ${first.message}` : first.message;
    if (details && status === 401) return `unauthorized: ${details}`;
    return String(details ?? message ?? '');
  } catch {
    return '';
  }
}

const basic = ({ username = '', password = '' }: Login): string =>
  `Basic ${new TextEncoder().encode(`${username}:${password}`).toBase64()}`;

export function unreachable(url: string, error: unknown): ImageError {
  // In Node, `fetch` hides the reason in `cause`.
  const { cause, message } = error as Error;
  const reason = cause instanceof Error ? cause.message || (cause as { code?: string }).code : message;
  return new ImageError('failed', `cannot reach ${new URL(url).host}: ${reason}`);
}

/** Whether the same request can work a bit later. */
export const isBusy = ({ status }: Response): boolean => status >= 500 || status === 429 || status === 408;

/** For how long a registry does not want to be asked again, in milliseconds. */
export const timeToWait = ({ headers }: Response): number => 1000 * Number(headers.get('retry-after') ?? 0) || 0;

/** Waits longer after every attempt. */
export async function pause(attempt: number, signal: AbortSignal, atLeast = 0): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, Math.max(atLeast, Math.min(250 * 2 ** (attempt - 1), 8000)));
  signal.addEventListener('abort', () => resolve(), { once: true });
  await promise;
  clearTimeout(timer);
  signal.throwIfAborted();
}

async function collect(what: string, response: Response): Promise<Uint8Array<ArrayBuffer>> {
  const pieces: Uint8Array[] = [];
  let size = 0;
  for await (const piece of response.body ?? []) {
    size += piece.length;
    if (size > LARGEST_DOCUMENT) throw new ImageError('failed', `${what} is larger than 16 MB`);
    pieces.push(piece);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const piece of pieces) {
    bytes.set(piece, at);
    at += piece.length;
  }
  return bytes;
}

export async function digestOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return `sha256:${new Uint8Array(digest).toHex()}`;
}

export function checkDigest(what: string, expected: string, actual: string): void {
  if (expected !== actual) throw new ImageError('failed', `${what} is damaged: expected ${expected}, got ${actual}`);
}
