// Image registries do not let web pages read their answers, so the server
// fetches images for the page:
//
//   /registry/registry-1.docker.io/v2/library/alpine/manifests/latest
//
// It passes on logins, follows redirects, and keeps everything that is named by
// its digest. A second pull comes from the disk, and does not count towards
// Docker Hub's limit. What somebody only gets with a login is not kept, or the
// next one would get it without. `docker push` goes through here too, but nothing of it is
// kept. It only knows the addresses that registries have, so it is no way to
// fetch anything else, or to send something elsewhere.

import { createHash, randomUUID, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, utimes, writeFile, type FileHandle } from 'node:fs/promises';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Outgoing } from '../machine/src/outgoing-node.ts';
import type { HostSockets } from '../machine/src/way-out-node.ts';
import { BlockedError } from '../machine/src/way-out.ts';

export interface RegistryOptions {
  /** Where to keep what was downloaded. */
  cache: string;
  sockets: HostSockets;
  /** Other addresses for registries, for example `{ 'docker.io': 'http://127.0.0.1:5001' }`. */
  mirrors?: Record<string, string>;
  /** Where registries really are, for tests with invented names: `{ 'registry.test': 'http://127.0.0.1:5001' }`. */
  places?: Record<string, string>;
  /** How many bytes to keep. What was not used for the longest time goes first. */
  cacheLimit?: number;
}

/** What a page can ask for. The names follow the rules of the OCI distribution specification. */
const HOST = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+(?::\d{1,5})?$/i;
const NAME = '[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*';
const TAG = '[\\w][\\w.-]{0,127}';
const DIGEST = 'sha256:[a-f0-9]{64}';
const MANIFEST = new RegExp(`^/v2/(${NAME})/manifests/(${TAG}|${DIGEST})$`);
const BLOB = new RegExp(`^/v2/(${NAME})/blobs/(${DIGEST})$`);
const OTHER = new RegExp(`^/v2/(?:${NAME}/(?:tags/list|referrers/${DIGEST}))?$`);
const UPLOADS = new RegExp(`^/v2/(${NAME})/blobs/uploads/$`);
/** Not an address of registries: here, a page finds the place that a registry has named for an upload. */
const UPLOAD = /^\/upload\/([\da-f-]{36})$/;

const DOCKER_HUB = 'registry-1.docker.io';
/** Docker Hub answers searches elsewhere, as it did before there was a `/v2/`. */
const DOCKER_HUB_SEARCH = 'index.docker.io';
const SEARCH = '/v1/search';
const LONGEST_TERM = 200;

/** Headers of a registry that say something to its client. */
const PASS_ON = [
  'content-type',
  'content-length',
  'docker-content-digest',
  'docker-distribution-api-version',
  'link',
  'ratelimit-limit',
  'ratelimit-remaining',
  'retry-after',
];

const MAX_REDIRECTS = 5;
/** How many tokens for everybody to remember. After that, a page gets its images without the disk. */
const MAX_TOKENS = 5000;
const MAX_MANIFEST = 16 * 1024 * 1024;
/** How long to answer for a tag without asking the registry again. */
const TAG_IS_FRESH = 60_000;
/** Registries say how long a token is valid. This is for those that do not. */
const TOKEN_LIFETIME = 60_000;
const IDLE_TIMEOUT = 60_000;
/** After the last byte of an upload, a registry checks all of it before it answers. */
const UPLOAD_TIMEOUT = 5 * 60_000;
/** How many places for uploads to remember. Pages do not say when they need one no longer. */
const MAX_UPLOADS = 1000;
/** How long a download goes on after everybody has left. A page that reloads comes back. */
const ALONE_TIMEOUT = 5000;
const ATTEMPTS = 4;

class RegistryError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class RegistryProxy {
  readonly #options: RegistryOptions;
  readonly #outgoing: Outgoing;
  readonly #downloads = new Map<string, Download>();
  /** Where each registry hands out tokens, as it said itself. */
  readonly #realms = new Map<string, { realm: string; service?: string }>();
  /** What pages have got as a token without a login. Everybody can have these. */
  readonly #handedOut = new Set<string>();
  /** Tokens for people without an account, by address and repository. */
  readonly #tokens = new Map<string, { token: string; until: number }>();
  /** Where registries want to have uploads, by the name that the page knows. The oldest is first. */
  readonly #uploads = new Map<string, { registry: string; url: URL }>();

  constructor(options: RegistryOptions) {
    this.#options = options;
    const { sockets, mirrors = {}, places = {} } = options;
    this.#outgoing = new Outgoing({ sockets, agent: 'oci-client', trusted: [...Object.values(mirrors), ...Object.values(places)] });
    void this.#makeRoom();
  }

  close(): void {
    for (const download of this.#downloads.values()) download.stop();
    this.#outgoing.close();
  }

  /** Answers a request whose path starts with `/registry/`. `self` is this proxy's own address. */
  async handle(request: IncomingMessage, response: ServerResponse, self: string): Promise<void> {
    let context: Context | undefined;
    try {
      const url = new URL(request.url!, 'http://localhost');
      const [, host = '', rest = ''] = /^\/registry\/([^/]+)(\/.*)$/.exec(decodeURI(url.pathname)) ?? [];
      if (!HOST.test(host)) throw new RegistryError(400, `${JSON.stringify(host)} is not the name of a registry`);
      const registry = host === 'docker.io' ? DOCKER_HUB : host.toLowerCase();
      const { method, headers } = request;
      context = {
        registry,
        address: this.#address(registry),
        login: headers.authorization,
        accept: headers.accept ?? '*/*',
        isHead: method === 'HEAD',
        response,
        self,
      };
      if (method === 'GET' || method === 'HEAD') await this.#download(context, rest, url);
      else if (method === 'POST' || method === 'PUT') await this.#upload(context, request, rest, url.searchParams);
      else throw new RegistryError(405, `This proxy does not know ${method}`);
    } catch (error) {
      if (response.headersSent) return void response.destroy();
      if (error instanceof DownloadRefused && context) {
        const { status, headers, body } = error.answer;
        this.#writeHead(context, status, headers);
        return void response.end(body);
      }
      const status =
        error instanceof RegistryError ? error.status : error instanceof BlockedError ? 403 : error instanceof URIError ? 400 : 502;
      sendJson(response, status, { errors: [{ code: 'PROXY', message: (error as Error).message }] });
    }
  }

  async #download(context: Context, rest: string, { search, searchParams }: URL): Promise<void> {
    const [, repository, reference] = MANIFEST.exec(rest) ?? [];
    const [, blobRepository, digest] = BLOB.exec(rest) ?? [];
    if (repository && reference) await this.#manifest(context, repository, reference);
    else if (blobRepository && digest) await this.#blob(context, blobRepository, digest);
    else if (rest === '/token') await this.#token(context, searchParams);
    else if (rest === SEARCH) await this.#search(context, searchParams);
    else if (OTHER.test(rest)) await this.#other(context, `${rest}${search}`);
    else throw new RegistryError(404, 'This is not an address of a registry');
  }

  /** `docker search`. Without a login, and never at a mirror, which only knows what somebody has pulled. */
  async #search(context: Context, query: URLSearchParams): Promise<void> {
    const { registry } = context;
    const [term, count] = [query.get('q') ?? '', Number(query.get('n') ?? 25)];
    if (!term || term.length > LONGEST_TERM || !Number.isInteger(count) || count < 1 || count > 100) throw new RegistryError(400, 'A search needs a word, and at most 100 answers');
    const url = new URL(`${this.#itself(registry === DOCKER_HUB && !this.#options.places?.[registry] ? DOCKER_HUB_SEARCH : registry)}${SEARCH}`);
    url.search = String(new URLSearchParams({ q: term, n: String(count) }));
    this.#passOn(context, await this.#fetch(url, 'GET', { accept: 'application/json' }));
  }

  // --- Uploads --------------------------------------------------------------------------

  async #upload(context: Context, request: IncomingMessage, rest: string, query: URLSearchParams): Promise<void> {
    const { method } = request;
    const [, uploads] = UPLOADS.exec(rest) ?? [];
    const [, id] = UPLOAD.exec(rest) ?? [];
    const [, repository, reference] = MANIFEST.exec(rest) ?? [];
    if (method === 'POST' && uploads) await this.#beginUpload(context, request, uploads, query);
    else if (method === 'POST' && rest === '/token') await this.#token(context, query, request);
    else if (method === 'PUT' && id) await this.#finishUpload(context, request, id, query);
    else if (method === 'PUT' && repository && reference) await this.#putManifest(context, request, repository, reference);
    else throw new RegistryError(405, 'Nobody can send anything to this address');
  }

  /** Asks a registry where it wants to have a blob, or to take it over from another repository. */
  async #beginUpload(context: Context, request: IncomingMessage, repository: string, query: URLSearchParams): Promise<void> {
    const { registry, response } = context;
    const [mount, from] = [query.get('mount') ?? '', query.get('from') ?? ''];
    const isMount = new RegExp(`^${DIGEST}$`).test(mount) && new RegExp(`^${NAME}$`).test(from);
    const url = new URL(`${this.#itself(registry)}/v2/${repository}/blobs/uploads/`);
    if (isMount) url.search = String(new URLSearchParams({ mount, from }));
    const answer = await this.#passUp(context, url, request);
    const { location } = answer.headers;
    if (answer.statusCode !== 202 || !location) return this.#passOn(context, answer);
    answer.resume();
    const id = randomUUID();
    this.#uploads.set(id, { registry, url: follow(location, url) });
    if (this.#uploads.size > MAX_UPLOADS) this.#uploads.delete(this.#uploads.keys().next().value!);
    response.writeHead(202, { ...KEEP_OUT, location: `/registry/${registry}/upload/${id}`, 'content-length': 0 }).end();
  }

  async #finishUpload(context: Context, request: IncomingMessage, id: string, query: URLSearchParams): Promise<void> {
    const digest = query.get('digest') ?? '';
    const upload = this.#uploads.get(id);
    if (!upload || upload.registry !== context.registry) throw new RegistryError(404, 'There is no such upload');
    if (!new RegExp(`^${DIGEST}$`).test(digest)) throw new RegistryError(400, 'An upload needs a digest');
    const url = new URL(upload.url);
    url.searchParams.set('digest', digest);
    const answer = await this.#passUp(context, url, request);
    // After any other answer, the page may come again with a better login.
    if (answer.statusCode === 201) this.#uploads.delete(id);
    this.#passOn(context, answer);
  }

  async #putManifest(context: Context, request: IncomingMessage, repository: string, reference: string): Promise<void> {
    const { registry } = context;
    const answer = await this.#passUp(context, new URL(`${this.#itself(registry)}/v2/${repository}/manifests/${reference}`), request);
    // From now on, the tag stands for something else.
    await rm(this.#tagFile(registry, repository, reference), { force: true });
    this.#passOn(context, answer);
  }

  /** Sends on what comes from the page. Not to a mirror, which only has copies, and without keeping anything. */
  async #passUp({ registry, login }: Context, url: URL, request: IncomingMessage): Promise<IncomingMessage> {
    // Some registries want to have uploads elsewhere, where nobody must see the login.
    const isElsewhere = url.origin !== new URL(this.#itself(registry)).origin;
    const answer = await this.#outgoing.pass(url, request.method!, { ...describeBody(request), authorization: isElsewhere ? undefined : login }, request, UPLOAD_TIMEOUT);
    if (answer.statusCode === 401) this.#noteRealm(registry, this.#itself(registry), answer);
    return answer;
  }

  // --- Manifests ------------------------------------------------------------------------

  async #manifest(context: Context, repository: string, reference: string): Promise<void> {
    const { registry } = context;
    if (this.#isPrivate(context)) return this.#passOn(context, await this.#ask(context, context.isHead ? 'HEAD' : 'GET', `/v2/${repository}/manifests/${reference}`, repository));
    const isDigest = reference.startsWith('sha256:');
    const tagFile = this.#tagFile(registry, repository, reference);
    const known = isDigest ? null : await readJson<KnownTag>(tagFile);
    // The registry chooses between a list and a single manifest by what the client accepts.
    const digest = isDigest ? reference : known?.accept === context.accept ? known.digest : null;
    const kept = digest ? await readJson<KeptManifest>(this.#manifestFile(registry, digest)) : null;
    if (kept && (isDigest || Date.now() - known!.checkedAt < TAG_IS_FRESH)) return sendManifest(context, digest!, kept, 'kept');

    const place = `/v2/${repository}/manifests/${reference}`;
    if (kept) {
      // Unlike GET, HEAD does not count towards Docker Hub's limit.
      const current = await this.#ask(context, 'HEAD', place, repository).catch(() => null);
      current?.resume();
      const isCurrent = current?.statusCode === 200 && current.headers['docker-content-digest'] === digest;
      const isUnreachable = !current || current.statusCode === 429 || current.statusCode! >= 500;
      if (isCurrent) await writeJson(tagFile, { ...known, checkedAt: Date.now() });
      if (isCurrent || isUnreachable) return sendManifest(context, digest!, kept, isCurrent ? 'current' : 'old');
    }

    const answer = await this.#ask(context, 'GET', place, repository);
    if (answer.statusCode !== 200) return this.#passOn(context, answer);
    const body = await collect(answer);
    const actual = `sha256:${createHash('sha256').update(body).digest('hex')}`;
    if (isDigest && actual !== reference) throw new RegistryError(502, `${registry} sent something else than ${reference}`);
    const manifest: KeptManifest = { type: answer.headers['content-type'] ?? 'application/json', body: body.toString() };
    await writeJson(this.#manifestFile(registry, actual), manifest);
    if (!isDigest) await writeJson(tagFile, { digest: actual, accept: context.accept, checkedAt: Date.now() } satisfies KnownTag);
    sendManifest(context, actual, manifest, 'new');
  }

  // --- Blobs ----------------------------------------------------------------------------

  async #blob(context: Context, repository: string, digest: string): Promise<void> {
    const { response, registry } = context;
    const place = `/v2/${repository}/blobs/${digest}`;
    // Only somebody who wants to upload it asks like this, and what other repositories have does not help them.
    if (context.isHead) return this.#passOn(context, await this.#ask({ ...context, address: this.#itself(registry) }, 'HEAD', place, repository));
    const name = digest.slice('sha256:'.length);
    const file = this.#file('blobs', name.slice(0, 2), name);
    const headers = { ...KEEP_OUT, 'content-type': 'application/octet-stream', 'docker-content-digest': digest };
    const kept = await stat(file).catch(() => null);
    if (kept) {
      const now = new Date();
      await utimes(file, now, now).catch(() => {}); // For `makeRoom`.
      response.writeHead(200, { ...headers, 'content-length': kept.size, 'x-cauldron-cache': 'kept' });
      return pipeline(createReadStream(file), response);
    }

    if (this.#isPrivate(context)) return this.#passOn(context, await this.#ask(context, 'GET', place, repository));

    let download = this.#downloads.get(name);
    if (!download) {
      const range = (from: number) => (from > 0 ? { range: `bytes=${from}-` } : {});
      download = new Download(file, digest, (from) => this.#ask(context, 'GET', place, repository, range(from)));
      this.#downloads.set(name, download);
      void download.finished.then(() => {
        this.#downloads.delete(name);
        return this.#makeRoom();
      });
    }
    // Everybody who asks for it now reads the same download.
    const content = download.read();
    const size = await download.size.catch((error) => {
      download.cancel();
      throw error;
    });
    response.writeHead(200, { ...headers, ...(size === null ? {} : { 'content-length': size }), 'x-cauldron-cache': 'new' });
    await pipeline(content, response);
  }

  // --- Everything else --------------------------------------------------------------------

  async #other(context: Context, place: string): Promise<void> {
    const repository = /^\/v2\/(.+)\/(?:tags|referrers)\//.exec(place)?.[1];
    // Without a repository, somebody wants to know whether a login is right. A mirror accepts all of them.
    const address = repository ? context.address : this.#itself(context.registry);
    this.#passOn(context, await this.#ask({ ...context, address }, context.isHead ? 'HEAD' : 'GET', place, repository));
  }

  /**
   * Hands out a token. The registry has said itself where it comes from, so this leads nowhere
   * else. `form` is for people who signed in before and have no password to send, only a token.
   */
  async #token(context: Context, query: URLSearchParams, form?: IncomingMessage): Promise<void> {
    const { registry, address, login } = context;
    if (!this.#realms.has(registry)) {
      const answer = await this.#fetch(new URL(`${address}/v2/`), 'GET', {});
      answer.resume();
      this.#noteRealm(registry, address, answer);
    }
    const realm = this.#realms.get(registry)?.realm;
    if (!realm) throw new RegistryError(404, `${registry} does not say where it hands out tokens`);
    const url = new URL(realm);
    for (const [key, value] of query) url.searchParams.append(key, value);
    if (form) return this.#passOn(context, await this.#outgoing.pass(url, form.method!, describeBody(form), form, UPLOAD_TIMEOUT));
    const answer = await this.#fetch(url, 'GET', login ? { authorization: login } : {});
    if (login || answer.statusCode !== 200) return this.#passOn(context, answer);
    const body = await collect(answer);
    const { token, access_token } = JSON.parse(body.toString()) as Record<string, unknown>;
    if (this.#handedOut.size >= MAX_TOKENS) this.#handedOut.clear();
    for (const one of [token, access_token]) if (one) this.#handedOut.add(`Bearer ${one}`);
    this.#writeHead(context, 200, { ...answer.headers, 'content-length': String(body.length) });
    context.response.end(body);
  }

  /** Whether somebody shows a login for this, or a token that they have got for one. */
  #isPrivate({ login }: Context): boolean {
    return login !== undefined && !this.#handedOut.has(login);
  }

  /**
   * Sends a request to a registry. If it wants a token and the client has none, this gets one for
   * people without an account, which is enough for public images.
   */
  async #ask(
    { registry, address, login, accept }: Context,
    method: string,
    place: string,
    repository?: string,
    headers: OutgoingHttpHeaders = {},
  ): Promise<IncomingMessage> {
    const url = new URL(`${address}${place}`);
    const key = `${address} ${repository}`;
    const known = this.#tokens.get(key);
    const token = known && known.until > Date.now() ? `Bearer ${known.token}` : undefined;
    const send = (authorization?: string) =>
      this.#fetch(url, method, { accept, ...headers, ...(authorization ? { authorization } : {}) });
    const answer = await send(login ?? token);
    if (answer.statusCode !== 401) return answer;
    this.#noteRealm(registry, address, answer);
    if (login || !repository) return answer;
    const fresh = await this.#anonymousToken(registry, repository).catch(() => null);
    if (!fresh) return answer;
    answer.resume();
    this.#tokens.set(key, fresh);
    const second = await send(`Bearer ${fresh.token}`);
    if (second.statusCode === 401) this.#tokens.delete(key);
    return second;
  }

  async #anonymousToken(registry: string, repository: string): Promise<{ token: string; until: number } | null> {
    const { realm, service } = this.#realms.get(registry) ?? {};
    if (!realm) return null;
    const url = new URL(realm);
    if (service) url.searchParams.set('service', service);
    url.searchParams.set('scope', `repository:${repository}:pull`);
    const answer = await this.#fetch(url, 'GET', {});
    const body = await collect(answer);
    if (answer.statusCode !== 200) return null;
    const { token, access_token, expires_in } = JSON.parse(body.toString()) as Record<string, string | number | undefined>;
    const found = token ?? access_token;
    // A little less than the registry says, because the request takes time too.
    const lifetime = typeof expires_in === 'number' ? (expires_in * 1000 * 9) / 10 : TOKEN_LIFETIME;
    return found ? { token: String(found), until: Date.now() + lifetime } : null;
  }

  /** Remembers what `WWW-Authenticate: Bearer realm="…",service="…"` says. */
  #noteRealm(registry: string, address: string, answer: IncomingMessage): void {
    const challenge = answer.headers['www-authenticate'] ?? '';
    const field = (name: string) => new RegExp(`${name}="([^"]*)"`, 'i').exec(challenge)?.[1];
    const realm = /^bearer\s/i.test(challenge) ? field('realm') : undefined;
    if (!realm || !URL.canParse(realm)) return;
    // Only this PC can be reached without encryption, as in Docker.
    const isLocal = new URL(address).protocol === 'http:';
    if (new URL(realm).protocol === 'https:' || isLocal) this.#realms.set(registry, { realm, service: field('service') });
  }

  /** Where to ask a registry for something: at its mirror, if it has one. */
  #address(registry: string): string {
    const { mirrors = {} } = this.#options;
    const mirror = mirrors[registry] ?? (registry === DOCKER_HUB ? mirrors['docker.io'] : undefined);
    return mirror ? mirror.replace(/\/$/, '') : this.#itself(registry);
  }

  /** Where a registry really is. Only one on this PC is asked without encryption. */
  #itself(registry: string): string {
    const place = this.#options.places?.[registry];
    if (place) return place;
    const isLocal = /^(localhost|127\.0\.0\.1)(:|$)/.test(registry);
    return `${isLocal ? 'http' : 'https'}://${registry}`;
  }

  /** Sends one request, and follows redirects. */
  async #fetch(url: URL, method: string, headers: OutgoingHttpHeaders): Promise<IncomingMessage> {
    const { origin } = url;
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      const answer = await this.#send(url, method, headers);
      const { location } = answer.headers;
      if (![301, 302, 303, 307, 308].includes(answer.statusCode!) || !location) return answer;
      answer.resume();
      const next = follow(location, url);
      // Docker Hub leads to a storage service, which must not see the login and refuses requests that have one.
      if (next.origin !== origin) headers = { ...headers, authorization: undefined };
      url = next;
    }
    throw new RegistryError(502, 'The registry only leads from one address to the next');
  }

  #send(url: URL, method: string, headers: OutgoingHttpHeaders): Promise<IncomingMessage> {
    const { request, answer } = this.#outgoing.open(url, method, headers, IDLE_TIMEOUT);
    request.end();
    return answer;
  }

  #passOn(context: Context, answer: IncomingMessage): void {
    const { response, isHead } = context;
    this.#writeHead(context, answer.statusCode!, answer.headers);
    if (isHead) {
      answer.resume();
      response.end();
    } else {
      pipeline(answer, response).catch(() => response.destroy());
    }
  }

  #writeHead({ response, registry, self }: Context, status: number, from: IncomingHttpHeaders): void {
    const headers: OutgoingHttpHeaders = { ...KEEP_OUT };
    for (const name of PASS_ON) if (from[name] !== undefined) headers[name] = from[name];
    // The page cannot reach the place that hands out tokens either, so it gets ours instead.
    const challenge = from['www-authenticate'];
    if (challenge) headers['www-authenticate'] = challenge.replace(/realm="[^"]*"/i, `realm="${self}/registry/${registry}/token"`);
    response.writeHead(status, headers);
  }

  // --- Files ----------------------------------------------------------------------------------

  #file(...parts: string[]): string {
    return path.join(this.#options.cache, ...parts.map((part) => part.replace(/[^\w.-]/g, '_')));
  }

  #tagFile(registry: string, repository: string, reference: string): string {
    return this.#file('tags', registry, ...repository.split('/'), `${reference.replace(':', '-')}.json`);
  }

  /** One for each registry, because the digest says nothing about the type that a registry calls it. */
  #manifestFile(registry: string, digest: string): string {
    return this.#file('manifests', registry, `${digest.slice('sha256:'.length)}.json`);
  }

  /**
   * Deletes the blobs that were not used for the longest time, and what is left of broken downloads. The files of
   * downloads that are still running are here too.
   */
  async #makeRoom(): Promise<void> {
    const { cache, cacheLimit = 40 * 1024 ** 3 } = this.#options;
    const folder = path.join(cache, 'blobs');
    const names = await readdir(folder, { recursive: true }).catch(() => []);
    const files = await Promise.all(
      names.map(async (name) => {
        const file = path.join(folder, name);
        const info = await stat(file).catch(() => null);
        return info?.isFile() ? { file, size: info.size, usedAt: info.mtimeMs } : null;
      }),
    );
    let left = cacheLimit;
    for (const { file, size, usedAt } of files.filter((file) => file !== null).sort((a, b) => b.usedAt - a.usedAt)) {
      left -= size;
      const isAbandoned = Date.now() - usedAt > 24 * 60 * 60 * 1000;
      // Windows can refuse this while somebody reads the file.
      if (file.endsWith('.part') ? isAbandoned : left < 0) await rm(file, { force: true }).catch(() => {});
    }
  }
}

interface Context {
  registry: string;
  /** Where to ask it. */
  address: string;
  login: string | undefined;
  accept: string;
  isHead: boolean;
  response: ServerResponse;
  self: string;
}

interface KnownTag {
  digest: string;
  accept: string;
  checkedAt: number;
}

interface KeptManifest {
  type: string;
  body: string;
}

/** What comes from a registry must never run as a page of ours, whatever it says it is. */
const KEEP_OUT = {
  'cache-control': 'no-store',
  'content-security-policy': "sandbox; default-src 'none'",
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
};

function sendManifest({ response, isHead }: Context, digest: string, { type, body }: KeptManifest, from: string): void {
  response.writeHead(200, {
    ...KEEP_OUT,
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    'docker-content-digest': digest,
    'x-cauldron-cache': from,
  });
  response.end(isHead ? undefined : body);
}

/** Where a registry leads to. The address itself is checked like every other one, right before the connection opens. */
function follow(location: string, from: URL): URL {
  const next = new URL(location, from);
  if (next.protocol !== 'https:' && from.protocol === 'https:') {
    throw new RegistryError(502, 'The registry leads to an address without encryption');
  }
  return next;
}

const describeBody = ({ headers }: IncomingMessage): OutgoingHttpHeaders => ({
  'content-type': headers['content-type'],
  'content-length': headers['content-length'],
});

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { ...KEEP_OUT, 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function collect(stream: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_MANIFEST) throw new RegistryError(502, 'The answer is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

/** Writes to another name first, so that nobody ever sees half of a file. */
async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const draft = `${file}.${randomUUID()}`;
  await writeFile(draft, JSON.stringify(value));
  await rename(draft, file);
}

/** A registry refused a download. */
class DownloadRefused extends Error {
  readonly answer: { status: number; headers: IncomingHttpHeaders; body: Buffer };

  constructor(answer: DownloadRefused['answer']) {
    super(`The registry answered with status ${answer.status}`);
    this.answer = answer;
  }
}

/**
 * A blob on its way to the disk. Whoever wants it reads the file while it
 * grows, so nobody waits for the end, and several can read the same download.
 */
class Download {
  /** The size of the blob, or null if the registry does not say. Fails if there is nothing to read. */
  readonly size: Promise<number | null>;
  /** Resolves when it is over, whether it worked or not. */
  readonly finished: Promise<void>;
  readonly #file: string;
  readonly #digest: string;
  readonly #open: (from: number) => Promise<IncomingMessage>;
  /** A name of its own, because several servers can share a folder. */
  readonly #draft: string;
  #handle: FileHandle | null = null;
  #answer: IncomingMessage | null = null;
  #written = 0;
  /**
   * How much readers may have. The last piece only follows when the digest is
   * right, so that nobody takes something wrong for a complete blob.
   */
  #released = 0;
  #isDone = false;
  #isStopped = false;
  #error: Error | null = null;
  #news = Promise.withResolvers<void>();
  #readers = 0;
  #aloneTimer: NodeJS.Timeout | undefined;

  constructor(file: string, digest: string, open: (from: number) => Promise<IncomingMessage>) {
    this.#file = file;
    this.#digest = digest;
    this.#open = open;
    this.#draft = `${file}.${randomUUID()}.part`;
    const size = Promise.withResolvers<number | null>();
    this.size = size.promise;
    this.size.catch(() => {});
    this.finished = this.#run(size.resolve).catch((error: Error) => {
      this.#error = error;
      size.reject(error);
    }).then(() => {
      this.#isDone = true;
      clearTimeout(this.#aloneTimer);
      this.#tell();
      this.#closeFile();
    });
  }

  stop(): void {
    this.#isStopped = true;
    this.#answer?.destroy();
  }

  /** Reads the blob from the beginning. Whoever calls this has to read, or to end it with `return`. */
  read(): AsyncGenerator<Buffer> {
    // Counted here and not at the first read, because a small blob can be complete before that.
    this.#readers++;
    clearTimeout(this.#aloneTimer);
    return this.#read();
  }

  async *#read(): AsyncGenerator<Buffer> {
    try {
      for (let position = 0; ; ) {
        const length = Math.min(this.#released - position, 256 * 1024);
        if (length > 0) {
          const { buffer, bytesRead } = await this.#handle!.read(Buffer.allocUnsafe(length), 0, length, position);
          if (bytesRead === 0) throw new Error('The file is shorter than what was written to it');
          position += bytesRead;
          yield buffer.subarray(0, bytesRead);
        } else if (this.#error) {
          throw this.#error;
        } else if (this.#isDone) {
          return;
        } else {
          await this.#news.promise;
        }
      }
    } finally {
      this.#leave();
    }
  }

  /** A reader that never starts does not get to its `finally`, so `cancel` is for that. */
  cancel(): void {
    this.#leave();
  }

  #leave(): void {
    this.#readers--;
    this.#closeFile();
    if (this.#readers === 0 && !this.#isDone) this.#aloneTimer = setTimeout(() => this.stop(), ALONE_TIMEOUT).unref();
  }

  async #run(tellSize: (size: number | null) => void): Promise<void> {
    await mkdir(path.dirname(this.#file), { recursive: true });
    // Goes on where an earlier download stopped.
    const abandoned = `${this.#file}.part`;
    await rename(abandoned, this.#draft).catch(() => {});
    this.#handle = await open(this.#draft, 'a+');
    let hash = createHash('sha256');
    let start = 0;
    for await (const chunk of this.#handle.createReadStream({ start: 0, autoClose: false }) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      start += chunk.length;
    }
    for (let attempt = 1; ; attempt++) {
      try {
        const answer = await this.#open(start);
        this.#answer = answer;
        if (answer.statusCode === 416) {
          // What is here cannot be the beginning of this blob.
          await this.#handle.truncate(0);
          [hash, start, this.#written] = [createHash('sha256'), 0, 0];
          const text = 'The registry has no more than what is here';
          throw this.#released > 0 ? new RegistryError(502, text) : new Error(text);
        }
        if (answer.statusCode !== 200 && answer.statusCode !== 206) {
          throw new DownloadRefused({ status: answer.statusCode!, headers: answer.headers, body: await collect(answer) });
        }
        // Some registries always start from the beginning. Readers may have that part already, so it stays as it is, and
        // the digest is about the same bytes that they get.
        const known = answer.statusCode === 200 ? start : 0;
        const length = answer.headers['content-length'];
        const size = length === undefined ? null : start - known + Number(length);
        tellSize(size);
        start = await this.#receive(answer, hash, start, known);
        if (size !== null && start !== size) throw new Error('The download broke off');
        break;
      } catch (error) {
        const isFinal = error instanceof DownloadRefused || error instanceof BlockedError || error instanceof RegistryError;
        if (this.#isStopped || isFinal || attempt === ATTEMPTS) {
          await rename(this.#draft, start > 0 ? abandoned : this.#draft).catch(() => {});
          if (start === 0) await rm(this.#draft, { force: true });
          throw error;
        }
        start = this.#written;
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));
      }
    }
    const actual = `sha256:${hash.digest('hex')}`;
    if (actual !== this.#digest) {
      await rm(this.#draft, { force: true });
      throw new Error(`The registry sent something else than ${this.#digest}`);
    }
    await rename(this.#draft, this.#file);
    this.#released = start;
  }

  /** Adds an answer to the file, without the first `known` bytes. Returns how many bytes the file has now. */
  async #receive(answer: IncomingMessage, hash: Hash, position: number, known: number): Promise<number> {
    this.#written = position;
    for await (const piece of answer as AsyncIterable<Buffer>) {
      const chunk = piece.subarray(known);
      known -= piece.length - chunk.length;
      if (chunk.length === 0) continue;
      hash.update(chunk);
      await this.#handle!.write(chunk);
      this.#released = Math.max(this.#released, position);
      this.#written = position += chunk.length;
      this.#tell();
    }
    return position;
  }

  #tell(): void {
    this.#news.resolve();
    this.#news = Promise.withResolvers();
  }

  #closeFile(): void {
    if (!this.#isDone || this.#readers > 0 || !this.#handle) return;
    void this.#handle.close();
    this.#handle = null;
  }
}
