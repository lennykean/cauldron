// A registry for tests. It has whatever images a test puts into it, and can be made
// to behave badly.
import { createHash } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import { gzipSync, zstdCompressSync } from 'node:zlib';

export const sha256 = (data: Uint8Array | string): string => `sha256:${createHash('sha256').update(data).digest('hex')}`;

/** Makes a tar archive with these files. */
export function tar(files: Record<string, string | Uint8Array>): Buffer {
  const parts: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content as Uint8Array);
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write('14500000000\0', 136);
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar\x0000', 257);
    const sum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    parts.push(header, data, Buffer.alloc(-data.length & 511));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

/** Data that cannot be compressed, and that is the same every time. */
export function noise(size: number, seed = 1): Buffer {
  const data = Buffer.alloc(size);
  for (let at = 0, state = seed; at + 4 <= size; at += 4) {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0;
    data.writeInt32LE(state, at);
  }
  return data;
}

type Compression = 'gzip' | 'zstd' | 'none';
const compress: Record<Compression, (data: Uint8Array) => Buffer> = {
  gzip: (data) => gzipSync(data),
  zstd: (data) => zstdCompressSync(data),
  none: (data) => Buffer.from(data),
};

export interface ImageParts {
  /** The archives of its layers. */
  layers: Buffer[];
  compression?: Compression;
  architecture?: string;
  /** What to change in the config before it gets its digest. */
  config?: object;
}

export interface Request {
  method: string;
  path: string;
  authorization: string | undefined;
  range: string | undefined;
}

export class FakeRegistry {
  /** Manifests, configs and layers, by their digest. */
  readonly blobs = new Map<string, Buffer>();
  /** Digests of manifests, by `REPOSITORY:TAG`. */
  readonly tags = new Map<string, string>();
  /** Which blobs are in a repository. Only counts if `isStrict` is set, otherwise everything is everywhere. */
  readonly repositories = new Map<string, Set<string>>();
  isStrict = false;
  readonly requests: Request[] = [];
  /** For example `127.0.0.1:1234`. */
  host = '';
  /** What it wants to see before it hands anything out. */
  access: 'open' | 'token' | 'basic' = 'open';
  /** Who can see everything. Without it, everybody gets a token. `identity` stands for name and password. */
  user: { name: string; password: string; identity?: string } | null = null;
  /** How often a token can be used. */
  tokenUses = Infinity;
  /** Whether it takes over blobs from other repositories. */
  canMount = true;
  /** Where uploads go, if not to this registry. */
  uploadTo = '';
  /** Called before the answer. Returns true if it has answered itself. */
  misbehave: (request: IncomingMessage, response: ServerResponse) => boolean = () => false;
  readonly #tokens = new Map<string, number>();

  static async start(t: Pick<TestContext, 'after'>): Promise<FakeRegistry> {
    const registry = new FakeRegistry();
    const server = http.createServer((request, response) => registry.#answer(request, response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    registry.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
    return registry;
  }

  /** Paths of requests for layers and configs, without the digest's first part. */
  get downloads(): string[] {
    return this.requests.filter(({ path, method }) => method === 'GET' && path.includes('/blobs/')).map(({ path }) => path.split('sha256:')[1]);
  }

  put(data: Buffer): string {
    const digest = sha256(data);
    this.blobs.set(digest, data);
    return digest;
  }

  /** Adds an image, and returns the digests of its manifest, its config and its compressed layers. */
  add(name: string | null, { layers, compression = 'gzip', architecture = 'arm64', config = {} }: ImageParts) {
    const settings = Buffer.from(JSON.stringify({ architecture, os: 'linux', config: { Cmd: ['sh'] }, rootfs: { type: 'layers', diff_ids: layers.map(sha256) }, ...config }));
    const compressed = layers.map((layer) => this.put(compress[compression](layer)));
    const id = this.put(settings);
    if (name) for (const digest of [...compressed, id]) this.#owned(name.split(':')[0]).add(digest);
    const type = 'application/vnd.oci.image.layer.v1.tar';
    const manifest = this.putDocument(name, {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: id, size: settings.length },
      layers: compressed.map((digest) => ({ mediaType: type, digest, size: this.blobs.get(digest)!.length })),
    });
    return { manifest, id, layers: compressed };
  }

  /** Adds a list with an image for each architecture. */
  addList(name: string, images: Record<string, { manifest: string }>): string {
    const manifests = Object.entries(images).map(([platform, { manifest: digest }]) => {
      const [os, architecture, variant] = platform.split('/');
      return { mediaType: 'application/vnd.oci.image.manifest.v1+json', digest, size: this.blobs.get(digest)!.length, platform: { os, architecture, variant } };
    });
    return this.putDocument(name, { schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests });
  }

  putDocument(name: string | null, document: object): string {
    const digest = this.put(Buffer.from(JSON.stringify(document)));
    if (name) this.tags.set(name, digest);
    return digest;
  }

  #owned(repository: string): Set<string> {
    if (!this.repositories.has(repository)) this.repositories.set(repository, new Set());
    return this.repositories.get(repository)!;
  }

  /** Takes what somebody uploads. */
  async #receive(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const [, repository, rest] = /^\/v2\/(.+?)\/(blobs\/uploads\/.*|manifests\/.+)$/.exec(url.pathname)!;
    const owned = this.#owned(repository);
    if (request.method === 'POST') {
      const [mount, from] = [url.searchParams.get('mount'), url.searchParams.get('from')];
      if (this.canMount && mount && from && this.repositories.get(from)?.has(mount)) {
        owned.add(mount);
        return void response.writeHead(201, { 'docker-content-digest': mount }).end();
      }
      const place = `/v2/${repository}/blobs/uploads/${this.requests.length}?state=x`;
      return void response.writeHead(202, { location: this.uploadTo + place }).end();
    }
    const data = Buffer.concat(await Array.fromAsync(request));
    const digest = url.searchParams.get('digest') ?? sha256(data);
    if (digest !== sha256(data)) return fail(response, 400, 'DIGEST_INVALID', 'provided digest did not match uploaded content');
    if (rest.startsWith('manifests/')) {
      const { config, layers } = JSON.parse(data.toString());
      const missing = [config, ...layers].find(({ digest }) => !owned.has(digest));
      if (missing) return fail(response, 400, 'MANIFEST_BLOB_UNKNOWN', `blob unknown to registry: ${missing.digest}`);
      this.tags.set(`${repository}:${rest.slice('manifests/'.length)}`, digest);
    }
    this.blobs.set(digest, data);
    owned.add(digest);
    response.writeHead(201, { 'docker-content-digest': digest }).end();
  }

  #answer(request: IncomingMessage, response: ServerResponse): void {
    const { authorization, range } = request.headers;
    const url = new URL(request.url!, `http://${this.host}`);
    this.requests.push({ method: request.method!, path: url.pathname + url.search, authorization, range });
    if (this.misbehave(request, response)) return;
    if (url.pathname === '/token') return void this.#handOutToken(request, response);
    const isUpload = request.method === 'POST' || request.method === 'PUT';
    // A login that is not about a repository.
    const isCheck = url.pathname === '/v2/';
    if (!this.#mayEnter(authorization)) {
      const scope = isCheck ? '' : `,scope="repository:x:${isUpload ? 'pull,push' : 'pull'}"`;
      const scheme = this.access === 'basic' ? 'Basic realm="test"' : `Bearer realm="http://${this.host}/token",service="test"${scope}`;
      return fail(response, 401, 'UNAUTHORIZED', 'authentication required', { 'www-authenticate': scheme });
    }
    if (isCheck) return void response.end('{}');
    if (isUpload) return void this.#receive(request, response, url);
    const [, repository, kind, reference] = /^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/.exec(url.pathname) ?? [];
    const digest = reference?.startsWith('sha256:') ? reference : this.tags.get(`${repository}:${reference}`);
    const isElsewhere = this.isStrict && kind === 'blobs' && !this.repositories.get(repository)?.has(digest!);
    const data = digest && !isElsewhere && this.blobs.get(digest);
    if (!data) return fail(response, 404, kind === 'blobs' ? 'BLOB_UNKNOWN' : 'MANIFEST_UNKNOWN', kind === 'blobs' ? 'blob unknown' : 'manifest unknown');
    const start = Number(/^bytes=(\d+)-$/.exec(range ?? '')?.[1] ?? 0);
    const part = data.subarray(start);
    response.writeHead(range ? 206 : 200, {
      'content-length': part.length,
      'docker-content-digest': digest,
      ...(range ? { 'content-range': `bytes ${start}-${data.length - 1}/${data.length}` } : {}),
    });
    response.end(request.method === 'HEAD' ? undefined : part);
  }

  #mayEnter(authorization: string | undefined): boolean {
    if (this.access === 'open') return true;
    if (this.access === 'basic') return authorization === this.#basic();
    const uses = this.#tokens.get(authorization ?? '') ?? 0;
    this.#tokens.set(authorization ?? '', uses - 1);
    return uses > 0;
  }

  #basic(): string {
    return `Basic ${Buffer.from(`${this.user?.name}:${this.user?.password}`).toString('base64')}`;
  }

  async #handOutToken(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let isUser = request.headers.authorization === this.#basic();
    if (request.method === 'POST') {
      const form = new URLSearchParams(Buffer.concat(await Array.fromAsync(request)).toString());
      isUser = form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === this.user?.identity;
    }
    if (!isUser && (request.headers.authorization || request.method === 'POST')) {
      return fail(response, 401, 'UNAUTHORIZED', 'incorrect username or password');
    }
    const token = this.newToken(!this.user || isUser ? this.tokenUses : 0);
    const wantsIdentity = isUser && request.url!.includes('offline_token=true');
    // Registries give it one name or the other.
    response.end(JSON.stringify({
      [request.method === 'POST' ? 'access_token' : 'token']: token,
      expires_in: 300,
      ...(wantsIdentity ? { refresh_token: this.user?.identity } : {}),
    }));
  }

  /** Makes a token that can be used so many times. */
  newToken(uses: number): string {
    const token = `token-${this.#tokens.size}`;
    this.#tokens.set(`Bearer ${token}`, uses);
    return token;
  }
}

export function fail(response: ServerResponse, status: number, code: string, message: string, headers: http.OutgoingHttpHeaders = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify({ errors: [{ code, message }] }));
}
