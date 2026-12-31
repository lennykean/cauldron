// The image store: downloads images, and keeps their layers where the kernel finds
// them. See "Stores" in docs/machine.md for what it leaves there.
//
// It works in any thread, and in Node. Everything that takes long happens in
// workers of its own: see images/worker.ts.

import { host } from '#images-host';
import { platform } from '#platform';
import { Catalog, hex, type ImageRecord } from './images/catalog.ts';
import { accepts, type Manifest, parsePlatform, type Platform, platformName, readConfig } from './images/documents.ts';
import { type Folder, NO_SPACE, storeNames } from './images/host.ts';
import { Layers } from './images/layers.ts';
import { manifestOf, MANIFEST_TYPE, Uploads } from './images/push.ts';
import { bridgeFetch, localFetch } from './images/local-registry.ts';
import { fullName, parseReference, type Reference, repositoryName, shortName } from './images/reference.ts';
import { type Access, checkLogin, digestOf, endpoints, type Found, needsBridge, readLogin, Repository, searchRegistry, type Tokens } from './images/registry.ts';
import { Turns } from './images/turns.ts';
import { Workers } from './images/workers.ts';
import type { SharedRoom } from './shared-room.ts';
import { type Artifact, type Bytes, type Image, ImageError, type ImageInRegistry, type ImageLook, type ImageStoreHost, type Layer, type PortConnection, type PullProgress, type PullWanted, type PushProgress } from './types.ts';

export type { Folder } from './images/host.ts';

const encoder = new TextEncoder();

/** How long a manifest is remembered for the pull that follows a look, in milliseconds, and how many of them. */
const REMEMBERED = 10 * 60_000;
const MANY_LOOKS = 50;

/** What a name stands for on one platform. */
interface Looked {
  manifest: Manifest;
  digest: string;
}

/** How to reach registries. */
export interface RegistryAccess {
  /**
   * An address on the page's own server that passes requests on: `/registry/` stands for
   * `/registry/registry-1.docker.io/v2/…`. Registries do not let web pages read their answers.
   */
  proxy?: string;
  /** Other addresses for registries, such as `{ 'docker.io': 'http://127.0.0.1:5001' }`. They are asked first. */
  mirrors?: Record<string, string>;
  /** Whether `localhost` also stands for the PC, if no container has published the port. As with Docker, but not in a page. */
  hasThisPc?: boolean;
}

/** The addresses of the files of an image. */
export interface OwnImage {
  config: string;
  /** Tar archives, in the order of the config. */
  layers: string[];
}

export interface ImageStoreOptions {
  /** Where to keep the stores. The same folder as the machine's. */
  folder: Folder;
  /** The same as the machine's. Without it, only the browser or the disk of this PC says when there is no room. */
  room?: SharedRoom;
  /** Without it, a web page uses `/registry/`. Extensions and Node ask registries themselves. */
  registries?: RegistryAccess;
  /** Connects to a port that a container publishes: `localhost:5000/app` is in the registry there. Null if none does. */
  published?(port: number): Promise<PortConnection | null>;
  bridge?: {
    isUp(): boolean;
    connect(host: string, port: number, signal?: AbortSignal): Promise<PortConnection>;
  };
  /** Where the files of the machine are, if a bundler has moved this code. */
  base?: string;
  /**
   * Images that come with the page, by their full names. A pull takes them from there, and never
   * from a registry, where these names can belong to anybody.
   */
  own?: Record<string, OwnImage>;
}

/** Opens the image store. Nobody else may have the same folder open. */
export async function openImageStore(options: ImageStoreOptions): Promise<ImageStore> {
  const catalog = new Catalog(options.folder);
  await catalog.open();
  const store = new ImageStore(catalog, options);
  await store.makeIndexes();
  return store;
}

export class ImageStore implements ImageStoreHost {
  readonly #catalog: Catalog;
  readonly #access: Access;
  readonly #workers: Workers;
  readonly #layers: Layers;
  readonly #uploads: Uploads;
  readonly #tokens: Tokens = new Map();
  readonly #own: Record<string, OwnImage>;
  /** For the stores of an image, by its ID. */
  readonly #turns = new Turns();
  readonly #closed = new AbortController();
  readonly #repairs = new Map<string, Promise<void>>();
  #recovering = false;
  #retry = false;
  readonly #looked = new Map<string, Looked & { time: number }>();

  /** Use `openImageStore`. */
  constructor(catalog: Catalog, { folder, room, registries = host.defaultAccess(), published, bridge, base, own = {} }: ImageStoreOptions) {
    this.#catalog = catalog;
    this.#own = own;
    this.#access = { ...registries, ...(published && { local: localFetch(published, registries.hasThisPc ? fetch : undefined) }) };
    if (bridge && needsBridge(registries.proxy)) {
      const ask = bridgeFetch(bridge.connect);
      this.#access.bridge = () => bridge.isUp() ? ask : undefined;
    }
    this.#workers = new Workers(folder, base, room);
    // A browser opens six connections to a server without HTTP/2, and other requests need some too.
    const limit = this.#access.proxy ? 4 : 6;
    this.#layers = new Layers(catalog, this.#workers, limit, room);
    this.#uploads = new Uploads(catalog, this.#workers, limit);
  }

  get canPull(): boolean {
    return !needsBridge(this.#access.proxy) || !!this.#access.bridge?.();
  }

  /** Ends the workers. */
  close(): void {
    this.#closed.abort();
    this.#workers.close();
  }

  async list(): Promise<Image[]> {
    return [...this.#catalog.images.values()].map((image) => this.#describe(image));
  }

  #describe({ id, names, digests, layers }: ImageRecord): Image {
    return {
      id,
      names: [...names],
      digests: [...digests],
      layers: layers.map((digest) => ({ digest, size: this.#catalog.layers.get(digest)!.size })),
      config: this.#catalog.configs.get(id)!,
      ...(layers.some((digest) => this.#catalog.cut.has(digest)) && { is_damaged: true as const }),
    };
  }

  #cutLayers({ layers }: ImageRecord): string[] {
    return layers.filter((digest) => this.#catalog.cut.has(digest));
  }

  // --- Pull ------------------------------------------------------------------------

  async pull(
    { name, platforms, login, owner }: PullWanted,
    progress: (news: PullProgress) => void,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<Image> {
    signal.throwIfAborted();
    const reference = parseReference(name);
    const own = this.#own[fullName(reference)];
    if (own) return this.#addOwn(fullName(reference), own);
    const wanted = platforms.map(parsePlatform);
    this.#workers.prepare();
    return this.#ask(reference, login, signal, (repository, either) => this.#pullFrom(repository, reference, wanted, progress, either, owner));
  }

  /** Tries the places that can have an image, one after the other, until one of them works. */
  async #ask<T>(
    reference: Reference,
    login: string | null,
    signal: AbortSignal,
    action: (repository: Repository, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const all = endpoints(reference, this.#access);
    for (const endpoint of all) {
      // If one thing fails, the rest of this attempt stops too.
      const attempt = new AbortController();
      const either = AbortSignal.any([signal, attempt.signal]);
      try {
        return await action(new Repository(reference, endpoint, readLogin(login), this.#tokens, either), either);
      } catch (error) {
        signal.throwIfAborted();
        // Only the last one can say that there is no such image.
        if (endpoint === all.at(-1)) throw await this.#afterFailure(error);
      } finally {
        attempt.abort(new DOMException('The pull is over', 'AbortError'));
      }
    }
    throw new Error('There is always an endpoint');
  }

  async look({ name, platforms, login }: PullWanted, signal: AbortSignal = new AbortController().signal): Promise<ImageLook> {
    signal.throwIfAborted();
    const reference = parseReference(name);
    const wanted = platforms.map(parsePlatform);
    const own = this.#own[fullName(reference)];
    if (own) return { config: new TextDecoder().decode(await platform.read(own.config)), download: 0 };
    return this.#ask(reference, login, signal, async (repository) => {
      const { manifest } = await this.#manifest(repository, reference, wanted);
      const config = await this.#config(repository, reference, manifest, wanted);
      const missing = unique(manifest.layers).filter(({ digest }) => !this.#catalog.findDownload(digest));
      return { config: new TextDecoder().decode(config), download: missing.reduce((sum, { size }) => sum + size, 0) };
    });
  }

  async artifact({ name, login }: PullWanted, signal: AbortSignal = new AbortController().signal): Promise<Artifact> {
    signal.throwIfAborted();
    return this.#ask(parseReference(name), login, signal, async (repository) => {
      const { document, digest } = await repository.document();
      const what = `${name}`;
      // An image has a file system in many layers. Whatever this is, it is one archive.
      if ('list' in document || document.layers.length !== 1) throw new ImageError('failed', `${what} is not an archive`);
      const data = await repository.blob(`the archive of ${what}`, document.layers[0]!);
      return { digest, data: (data as Uint8Array<ArrayBuffer>).toBase64() };
    });
  }

  /**
   * Finds the manifest, and remembers it: a pull often comes right after a look, and Docker Hub counts how often
   * somebody asks for one. The registry still says each time whether it is the newest, and whether we may have it.
   */
  async #manifest(repository: Repository, reference: Reference, platforms: Platform[]): Promise<Looked> {
    const now = Date.now();
    for (const [key, { time }] of this.#looked) if (now - time > REMEMBERED) this.#looked.delete(key);
    const key = [fullName(reference), ...platforms.map(platformName)].join(' ');
    const known = this.#looked.get(key);
    if (known && (await repository.currentDigest()) === known.digest) return known;
    const found = await findImage(repository, reference, platforms);
    this.#looked.delete(key);
    this.#looked.set(key, { ...found, time: now });
    if (this.#looked.size > MANY_LOOKS) this.#looked.delete(this.#looked.keys().next().value!);
    return found;
  }

  /** Keeps an image that comes with the page. */
  async #addOwn(name: string, { config, layers }: OwnImage): Promise<Image> {
    const bytes = await platform.read(config);
    const image = this.#catalog.images.get(await digestOf(bytes));
    const isWhole = image && !this.#cutLayers(image).length;
    if (isWhole && image.names.includes(name)) return this.#describe(image);
    if (!isWhole) {
      const digests = readConfig('the config', bytes).layers;
      for (const [i, layer] of layers.entries()) {
        // Images can share a layer.
        if (!this.#catalog.layers.has(digests[i]!) || this.#catalog.cut.has(digests[i]!)) await this.addLayer(new Blob([await platform.read(layer)]).stream());
      }
    }
    const { id } = await this.addImage(new TextDecoder().decode(bytes));
    return this.#name(id, [name]);
  }

  /** Makes room if there is none, because nobody else could: these layers belong to no image. */
  async #afterFailure(error: unknown): Promise<unknown> {
    if (error instanceof ImageError && error.message === NO_SPACE) await this.#layers.delete(this.#catalog.unusedLayers()).catch(() => {});
    return error;
  }

  async #pullFrom(
    repository: Repository,
    reference: Reference,
    platforms: Platform[],
    progress: (news: PullProgress) => void,
    signal: AbortSignal,
    owner?: string | null,
  ): Promise<Image> {
    const current = await this.#current(repository, reference, platforms, owner);
    if (current) return current;
    const { manifest, digest } = await this.#manifest(repository, reference, platforms);
    const wanted = unique(manifest.layers);
    for (const { digest: layer, size } of wanted) progress({ layer, step: 'found', size });
    const hold = this.#layers.newHold();
    try {
      const pulled = wanted
        // Large ones first, so that the last ones do not take long.
        .toSorted((a, b) => b.size - a.size)
        .map(async (layer) => {
          const listener = (news: object) => progress({ layer: layer.digest, ...news } as PullProgress);
          return [layer.digest, await this.#layers.pull(layer, repository, { hold, listener }, signal)] as const;
        });
      // The layers do not wait for the config, but it says what has to be in them.
      const [archives, config] = await Promise.all([Promise.all(pulled), this.#config(repository, reference, manifest, platforms)]);
      const { layers } = readConfig('the config', config);
      const byDownload = new Map(archives);
      checkLayers(layers, manifest.layers.map(({ digest }) => byDownload.get(digest)!));
      return await this.#keep(config, layers, pulledNames(reference, digest, owner));
    } finally {
      hold.release();
    }
  }

  /** The image that we have, if the registry says that it is still the newest one. */
  async #current(repository: Repository, reference: Reference, [first]: Platform[], owner?: string | null): Promise<Image | null> {
    const name = repositoryName(reference);
    const images = [...this.#catalog.images.values()].filter((image) => {
      const { id, digests } = image;
      if (this.#cutLayers(image).length > 0) return false;
      if (!digests.some((digest) => digest.startsWith(`${name}@`))) return false;
      // Another architecture of the same image could be a better one.
      const { platform } = readConfig(id, encoder.encode(this.#catalog.configs.get(id)!));
      return !first || accepts(first, platform);
    });
    if (images.length === 0) return null;
    // Also for a digest: that we have it does not say that everybody here may have it.
    const digest = await repository.currentDigest();
    const image = images.find(({ digests }) => digests.includes(`${name}@${digest}`));
    if (!image) return null;
    // Somebody may be removing it.
    return this.#turns.take(image.id, async () => (this.#catalog.images.has(image.id) ? this.#name(image.id, pulledNames(reference, digest!, owner)) : null));
  }

  /** Fetches the config, and checks that it belongs to the rest. */
  async #config(repository: Repository, reference: Reference, { config, layers }: Manifest, platforms: Platform[]): Promise<Uint8Array> {
    const bytes = await repository.config(config);
    const name = shortName(fullName(reference));
    const { platform, layers: archives } = readConfig(`the config of ${name}`, bytes);
    if (archives.length !== layers.length) throw new ImageError('failed', `${name} has another number of layers in its config than in its manifest`);
    // An image that is not in a list has only one architecture, and nobody has looked at it yet.
    if (platforms.length > 0 && !platforms.some((wanted) => accepts(wanted, platform))) {
      throw new ImageError('notFound', `image with reference ${name} was found but its platform (${platformName(platform)}) does not match the specified platform (${platforms.map(platformName).join(', ')})`);
    }
    return bytes;
  }

  /** Continue after the engine's startup deadline. A new connection can arrive while an old one is failing. */
  recoverLayers(): void {
    if (!this.#catalog.cut.size || this.#closed.signal.aborted) return;
    if (this.#recovering) {
      this.#retry = true;
      return;
    }
    this.#recovering = true;
    const pending = new Set([...this.#catalog.images.values()].flatMap(image => this.#cutLayers(image))).keys();
    const next = async () => {
      for (const digest of pending) {
        if (this.#closed.signal.aborted) return;
        if (!this.#catalog.cut.has(digest) || !this.#catalog.layers.has(digest)) continue;
        try {
          await this.#repair(digest);
        } catch (error) {
          if (!this.#closed.signal.aborted) console.warn(`Could not restore layer ${digest}. Reconnect to the internet, then reopen Cauldron or pull the image again.`, error);
        }
      }
    };
    // Leave room for foreground pulls even during a large restore.
    void Promise.all([next(), next()]).then(() => {
      this.#recovering = false;
      if (this.#retry) {
        this.#retry = false;
        this.recoverLayers();
      }
    });
  }

  /** Container starts and restores share each replacement. No reader should open a short archive mid-repair. */
  async complete(id: string, signal?: AbortSignal): Promise<void> {
    for (const digest of this.#cutLayers(this.#find(id))) {
      if (this.#catalog.cut.has(digest)) await this.#repair(digest, signal);
    }
  }

  #repair(digest: string, signal?: AbortSignal): Promise<void> {
    // A caller that can cancel must not cancel another caller's work. Layers still shares the download.
    if (signal) return this.#restore(digest, signal);
    const active = this.#repairs.get(digest);
    if (active) return active;
    const task = this.#restore(digest, this.#closed.signal).finally(() => this.#repairs.delete(digest));
    this.#repairs.set(digest, task);
    return task;
  }

  async #restore(digest: string, signal: AbortSignal): Promise<void> {
    const layer = this.#catalog.layers.get(digest);
    if (!layer) throw new ImageError('notFound', `No such layer: ${digest}`);
    const places = layer.downloads.flatMap((download) => download.repositories.map((repository) => ({ download, repository })));
    if (!places.length) return; // The registry has never had this layer.
    const hold = this.#layers.newHold();
    hold.add(digest);
    try {
      let problem: unknown;
      for (const { download, repository } of places) {
        if (!this.#catalog.cut.has(digest)) break;
        try {
          await this.#ask(parseReference(repository), null, signal, (from, either) => this.#layers.pullAgain(download, from, either));
        } catch (error) {
          signal.throwIfAborted();
          problem = error;
        }
      }
      if (this.#catalog.cut.has(digest)) throw problem ?? new ImageError('failed', `Could not restore layer ${digest}`);
      await this.#catalog.save();
    } finally {
      hold.release();
      // Removal can race a restore. Do not retain the orphan for the normal interrupted-pull grace period.
      if (this.#catalog.unusedLayers().includes(digest)) {
        layer.keepUntil = 0;
        await this.#layers.tidy([digest]);
      }
    }
  }

  /** Makes the indexes again that are damaged, before a container needs them. */
  async makeIndexes(): Promise<void> {
    for (const id of this.#catalog.withoutIndex.splice(0)) {
      const name = storeNames.imageIndex(hex(id));
      try {
        await this.#catalog.stores.delete(name);
        await this.#workers.merge(this.#catalog.images.get(id)!.layers.map(hex), name);
      } catch (error) {
        console.warn(`The index of the image ${id} is damaged and cannot be made again: ${(error as Error).message}`);
      }
    }
  }

  /** Puts an image on the list whose layers are all here, and gives it these names. */
  async #keep(config: Uint8Array, layers: string[], names: string[]): Promise<Image> {
    const id = await digestOf(config);
    return this.#turns.take(id, async () => {
      if (!this.#catalog.images.has(id)) {
        await Promise.all([
          this.#workers.merge(layers.map(hex), storeNames.imageIndex(hex(id))),
          this.#catalog.stores.write(storeNames.config(hex(id)), config),
        ]);
        this.#catalog.add(id, config, layers);
      }
      this.#layers.use(layers);
      return this.#name(id, names);
    });
  }

  async #name(id: string, names: string[]): Promise<Image> {
    for (const name of names) this.#catalog.name(id, name);
    const image = this.#describe(this.#find(id));
    await this.#catalog.save();
    return image;
  }

  // --- Push ------------------------------------------------------------------------

  async push(
    { id, name, login }: { id: string; name: string; login: string | null },
    progress: (news: PushProgress) => void,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<{ digest: string; size: number }> {
    signal.throwIfAborted();
    await this.complete(id, signal);
    const { config, layers } = this.#describe(this.#find(id));
    const reference = parseReference(name);
    if (reference.digest) throw new ImageError('failed', 'cannot push a digest reference');
    // Never to a mirror. The registry itself is the last one.
    const endpoint = endpoints(reference, this.#access).at(-1)!;
    const hold = this.#layers.newHold();
    // If one layer fails, the others stop too.
    const stop = new AbortController();
    const either = AbortSignal.any([signal, stop.signal]);
    try {
      const repository = new Repository(reference, endpoint, readLogin(login), this.#tokens, either, 'push');
      const unique = [...new Set(layers.map(({ digest }) => digest))];
      for (const layer of unique) {
        hold.add(layer);
        progress({ layer, step: 'found' });
      }
      const forms = unique.map(async (layer) => {
        const listener = (news: object) => progress({ layer, ...news } as PushProgress);
        return [layer, await this.#uploads.layer(layer, repository, listener, either)] as const;
      });
      const byLayer = new Map(
        await Promise.all(forms).catch(async (error) => {
          // Before anybody hears of it, the others have cleaned up.
          stop.abort(new DOMException('Another layer has failed', 'AbortError'));
          await Promise.allSettled(forms);
          throw error;
        }),
      );
      await repository.upload(new Blob([config]), id);
      const manifest = manifestOf(id, config, layers.map(({ digest }) => byLayer.get(digest)!));
      await repository.putManifest(manifest, MANIFEST_TYPE);
      const digest = await digestOf(manifest);
      if (this.#catalog.images.has(id)) await this.#name(id, [withDigest(reference, digest)]);
      return { digest, size: manifest.length };
    } finally {
      stop.abort(new DOMException('The push is over', 'AbortError'));
      hold.release();
      // Somebody may have removed the image meanwhile.
      await this.#layers.tidy(layers.map(({ digest }) => digest));
    }
  }

  async checkLogin({ registry, login }: { registry: string; login: string }, signal?: AbortSignal): Promise<{ identityToken: string }> {
    return { identityToken: await checkLogin(registry, login, this.#access, signal) };
  }

  search({ registry, term, limit }: { registry: string; term: string; limit: number }, signal?: AbortSignal): Promise<ImageInRegistry[]> {
    return searchRegistry(registry, term, limit, this.#access, signal);
  }

  // --- Names and removal --------------------------------------------------------------

  async tag(id: string, name: string): Promise<void> {
    this.#find(id);
    await this.#name(id, [name]);
  }

  async untag(name: string): Promise<void> {
    this.#catalog.unname(name);
    await this.#catalog.save();
  }

  async remove(id: string): Promise<string[]> {
    this.#find(id);
    return this.#turns.take(id, async () => {
      const { stores, images, configs } = this.#catalog;
      const layers = new Set(this.#find(id).layers);
      images.delete(id);
      configs.delete(id);
      const unused = this.#catalog.unusedLayers().filter((layer) => layers.has(layer));
      // This also saves the list. From then on, the image is gone, and the next start deletes the rest.
      const gone = await this.#layers.delete(unused);
      await Promise.all([stores.delete(storeNames.imageIndex(hex(id))), stores.delete(storeNames.config(hex(id)))]).catch((error) =>
        console.warn(`Something of ${id} is still there: ${error}`),
      );
      return gone;
    });
  }

  #find(id: string): ImageRecord {
    const image = this.#catalog.images.get(id);
    if (!image) throw new ImageError('notFound', `No such image: ${id}`);
    return image;
  }

  // --- For docker save, load, commit and build --------------------------------------------

  async readLayer(digest: string): Promise<Bytes> {
    if (!this.#catalog.layers.has(digest)) throw new ImageError('notFound', `No such layer: ${digest}`);
    if (this.#catalog.cut.has(digest)) await this.#repair(digest);
    return this.#catalog.stores.stream(storeNames.archive(hex(digest)));
  }

  /**
   * After the browser has deleted all files, and the machine has saved those again that containers have open. Those have
   * whole images among them, but only what the machine needs of them. All other images are gone, and can be pulled again.
   */
  async saveAgain(): Promise<void> {
    await this.#catalog.startOver();
    for (const digest of this.#catalog.layers.keys()) await this.#layers.indexAgain(digest);
    // Containers only read an index when they start, so it was not among the open files.
    await this.makeIndexes();
    await this.#catalog.save();
  }

  async addLayer(archive: Bytes): Promise<Layer> {
    return this.#layers.add(archive);
  }

  async addImage(config: string): Promise<Image> {
    const bytes = encoder.encode(config);
    const { layers } = readConfig('the config', bytes);
    const hold = this.#layers.newHold();
    try {
      for (const layer of layers) {
        if (!this.#catalog.layers.has(layer)) throw new ImageError('failed', `the layer ${layer} is missing`);
        hold.add(layer);
      }
      return await this.#keep(bytes, layers, []);
    } finally {
      hold.release();
    }
  }
}

/** An image can have the same layer twice. */
const unique = (layers: Manifest['layers']): Manifest['layers'] => [...new Map(layers.map((layer) => [layer.digest, layer])).values()];

/** The name with the digest, such as `docker.io/library/nginx@sha256:…`. */
const withDigest = (reference: Reference, digest: string): string => `${repositoryName(reference)}@${digest}`;

/** An image must not have other files than its config says. */
function checkLayers(expected: string[], actual: string[]): void {
  if (expected.length !== actual.length) throw new ImageError('failed', 'invalid manifest, layers length mismatch');
  for (const [i, digest] of expected.entries()) {
    if (actual[i] !== digest) throw new ImageError('failed', `wrong diff id calculated on extraction: ${actual[i]} instead of ${digest}`);
  }
}

/** The names that a pull gives to its image. The engine wants to know whose name it is, see image_names.rs. */
function pulledNames(reference: Reference, digest: string, owner?: string | null): string[] {
  const byDigest = withDigest(reference, digest);
  const name = fullName(reference);
  return reference.digest ? [byDigest] : [owner ? `${owner}!${name}` : name, byDigest];
}

/** Finds the manifest for the first of the platforms that the image has. `digest` is what the name stands for. */
async function findImage(repository: Repository, reference: Reference, platforms: Platform[]): Promise<{ manifest: Manifest; digest: string }> {
  const name = shortName(fullName(reference));
  let found: Found = await repository.document();
  const { digest } = found;
  // A list can contain lists, but nobody needs more than a few of them.
  for (let depth = 0; depth < 4; depth++) {
    const { document } = found;
    if (!('list' in document)) return { manifest: document, digest };
    const { list } = document;
    // Entries for `unknown` say how the image was built. They cannot run.
    const offered = list.filter(({ platform }) => platform?.os !== 'unknown');
    const matching = platforms.map((wanted) => offered.find(({ platform }) => platform && accepts(wanted, platform))).find(Boolean);
    // Without a platform in the list, the config will say what it is.
    const chosen = matching ?? (offered.length === 1 && !offered[0].platform ? offered[0] : platforms.length === 0 ? offered[0] : undefined);
    if (!chosen) {
      throw new ImageError('notFound', `no matching manifest for ${platforms.map(platformName).join(' or ')} in the manifest list entries of ${name}`);
    }
    found = await repository.document(chosen);
  }
  throw new ImageError('failed', `${name} is a list of lists of lists`);
}
