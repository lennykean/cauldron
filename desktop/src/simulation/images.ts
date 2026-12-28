// The images of the stand-in. Names, digests, sizes, configs and lists of files
// are real, see fetch-catalog.ts. Nothing is downloaded: a pull only takes as long.

import { ImageError, type Image, type ImageInRegistry, type ImageLook, type ImageStoreHost, type PullProgress } from '../../../machine/src/types.ts';
import { isKnown, searchKnown } from '../model/known-images.ts';
import type { Catalog, CatalogImage, CatalogLayer } from './catalog.ts';
import type { Clock } from './clock.ts';
import { file, folder, link, type Attributes, type FileNode, type FileTreeNode, type FolderNode } from './files.ts';

/** Bytes per millisecond, for all downloads together and for unpacking. */
const DOWNLOAD_SPEED = 20_000;
const UNPACK_SPEED = 130_000;
/** As in Docker. */
const DOWNLOADS_AT_ONCE = 3;
const NEWS_INTERVAL = 100;

interface StoredImage {
  image: CatalogImage;
  id: string;
  names: Set<string>;
  digests: Set<string>;
}

export class StandInImages implements ImageStoreHost {
  readonly #catalog: Catalog;
  readonly #clock: Clock;
  readonly #stored = new Map<string, StoredImage>();
  /**
   * Image IDs of the whole catalog. The digest of a config takes a moment, so it is only calculated
   * once. Two images can have the same one: `caddy:latest` is `caddy:alpine`.
   */
  readonly #ids: Promise<Map<CatalogImage, string>>;
  readonly #roots = new Map<CatalogImage, FolderNode>();
  /** How many layers are on their way. They share the line. */
  #downloads = 0;

  constructor(catalog: Catalog, clock: Clock, stored: string[] = []) {
    this.#catalog = catalog;
    this.#clock = clock;
    this.#ids = Promise.all(catalog.images.map(async (image) => [image, await digestOf(image.config)] as const)).then((all) => {
      const ids = new Map(all);
      for (const name of stored) {
        const image = this.#known(name);
        if (image) this.#store(name, image, ids.get(image)!);
      }
      return ids;
    });
  }

  async list(): Promise<Image[]> {
    await this.#ids;
    return [...this.#stored.values()].map((stored) => this.#describe(stored));
  }

  async pull(
    { name, platforms }: { name: string; platforms: string[] },
    progress: (news: PullProgress) => void,
    signal?: AbortSignal,
  ): Promise<Image> {
    const ids = await this.#ids;
    await this.#wait(350, signal);
    const image = this.#known(name);
    if (!image) throw this.#notFound(name);
    if (platforms.length > 0 && !platforms.some((platform) => platform.startsWith('linux/arm64'))) {
      throw new ImageError('notFound', `no matching manifest for ${platforms[0]} in the manifest list entries`);
    }
    const id = ids.get(image)!;
    if (!this.#stored.has(id)) await this.#download(image, progress, signal);
    this.#store(name, image, id);
    return this.#describe(this.#stored.get(id)!);
  }

  async look({ name }: { name: string }, signal?: AbortSignal): Promise<ImageLook> {
    await this.#wait(200, signal);
    const image = this.#known(name);
    if (!image) throw this.#notFound(name);
    const here = this.#layersHere();
    const download = [...new Set(image.layers)].filter((layer) => !here.has(layer)).reduce((sum, layer) => sum + this.#catalog.layers[layer]!.compressed, 0);
    return { config: image.config, download };
  }

  async search({ registry, term, limit }: { registry: string; term: string; limit: number }, signal?: AbortSignal): Promise<ImageInRegistry[]> {
    await this.#wait(200, signal);
    if (registry !== 'docker.io') throw new ImageError('failed', `${registry} has no search`);
    return searchKnown(term).slice(0, limit).map(({ name, description, star_count, is_official }) => ({ name, description, stars: star_count, isOfficial: is_official }));
  }

  async untag(name: string): Promise<void> {
    for (const { names, digests } of this.#stored.values()) {
      names.delete(name);
      digests.delete(name);
    }
  }

  async tag(id: string, name: string): Promise<void> {
    const stored = this.#stored.get(id);
    if (!stored) throw new ImageError('notFound', `No such image: ${id}`);
    await this.untag(name);
    stored.names.add(name);
  }

  async remove(id: string): Promise<string[]> {
    const stored = this.#stored.get(id);
    if (!stored) return [];
    this.#stored.delete(id);
    const still = this.#layersHere();
    return stored.image.layers.filter((layer) => !still.has(layer)).map((layer) => this.#catalog.layers[layer]!.digest).reverse();
  }

  // --- For the rest of the machine -------------------------------------------------

  /** The files of an image. The image does not have to be stored: a container can outlive a reload. */
  async root(id: string): Promise<FolderNode> {
    const image = [...(await this.#ids)].find(([, other]) => other === id)?.[0];
    if (!image) throw new Error(`The stand-in for the machine does not have the image ${id}`);
    let root = this.#roots.get(image);
    if (!root) {
      root = image.layers.reduce((below, layer) => applyLayer(below, this.#catalog.layers[layer]!), folder());
      this.#roots.set(image, root);
    }
    return root;
  }

  /** A name as people type it, a complete one, an ID or the start of one. */
  async find(name: string): Promise<{ id: string; names: string[]; image: CatalogImage } | null> {
    await this.#ids;
    const complete = completeName(name);
    for (const [id, { image, names, digests }] of this.#stored) {
      const isId = /^(sha256:)?[0-9a-f]{4,64}$/.test(name) && id.startsWith(name.startsWith('sha256:') ? name : `sha256:${name}`);
      if (names.has(complete) || digests.has(complete) || isId) return { id, names: [...names], image };
    }
    return null;
  }

  #known(name: string): CatalogImage | undefined {
    const complete = completeName(name);
    return this.#catalog.images.find(({ names, digest }) => names.includes(complete) || `${withoutTag(names[0]!)}@${digest}` === complete);
  }

  #store(name: string, image: CatalogImage, id: string): void {
    const complete = completeName(name);
    for (const { names } of this.#stored.values()) names.delete(complete);
    const stored = this.#stored.get(id) ?? { image, id, names: new Set(), digests: new Set() };
    if (!complete.includes('@')) stored.names.add(complete);
    stored.digests.add(`${withoutTag(complete)}@${image.digest}`);
    this.#stored.set(id, stored);
  }

  #describe({ id, image, names, digests }: StoredImage): Image {
    return {
      id,
      names: [...names],
      digests: [...digests],
      layers: image.layers.map((layer) => {
        const { digest, size } = this.#catalog.layers[layer]!;
        return { digest, size };
      }),
      config: image.config,
    };
  }

  /** What the layers take on the disk, each one once. */
  stored(): { kind: 'layer'; id: string; size: number }[] {
    return [...this.#layersHere()].map((layer) => {
      const { digest, size } = this.#catalog.layers[layer]!;
      return { kind: 'layer', id: digest, size };
    });
  }

  #layersHere(): Set<string> {
    return new Set([...this.#stored.values()].flatMap(({ image }) => image.layers));
  }

  async #download(image: CatalogImage, progress: (news: PullProgress) => void, signal?: AbortSignal): Promise<void> {
    const here = this.#layersHere();
    // An empty layer can be in an image twice.
    const layers = [...new Set(image.layers)];
    for (const layer of layers) progress(here.has(layer) ? { layer, step: 'exists' } : { layer, step: 'found', size: this.#catalog.layers[layer]!.compressed });
    const wanted = layers.filter((layer) => !here.has(layer));
    const ready = new Map(wanted.map((layer) => [layer, Promise.withResolvers<void>()]));
    const queue = [...wanted];
    const downloading = Array.from({ length: DOWNLOADS_AT_ONCE }, async () => {
      for (let layer = queue.shift(); layer; layer = queue.shift()) {
        const total = this.#catalog.layers[layer]!.compressed;
        this.#downloads++;
        try {
          await this.#wait(120, signal);
          for (let done = 0; done < total; ) {
            await this.#wait(NEWS_INTERVAL, signal);
            done = Math.min(total, done + (DOWNLOAD_SPEED * NEWS_INTERVAL) / this.#downloads);
            progress({ layer, step: 'downloading', done: Math.round(done), total });
          }
        } finally {
          this.#downloads--;
        }
        progress({ layer, step: 'downloaded' });
        ready.get(layer)!.resolve();
      }
    });
    // Layers are unpacked one after the other, the lowest first.
    const unpacking = (async () => {
      for (const layer of wanted) {
        await ready.get(layer)!.promise;
        const { compressed: total, size } = this.#catalog.layers[layer]!;
        const steps = Math.ceil(size / (UNPACK_SPEED * NEWS_INTERVAL));
        for (let step = 1; step <= steps; step++) {
          await this.#wait(Math.min(NEWS_INTERVAL, size / UNPACK_SPEED), signal);
          progress({ layer, step: 'unpacking', done: Math.round((total * step) / steps), total });
        }
        progress({ layer, step: 'finished' });
      }
    })();
    await Promise.all([...downloading, unpacking]);
  }

  #wait(time: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const stop = () => {
        cancel();
        reject(signal!.reason);
      };
      const cancel = this.#clock.after(time, () => {
        signal?.removeEventListener('abort', stop);
        resolve();
      });
      signal?.addEventListener('abort', stop, { once: true });
    });
  }

  #notFound(name: string): ImageError {
    const short = shortName(name);
    const [repository = '', tag = 'latest'] = short.split(/[:@](?=[^/]+$)/);
    const others = this.#catalog.images.filter(({ names }) => shortName(names[0]!).startsWith(`${repository}:`)).flatMap(({ names }) => names.map(shortName));
    const isReal = others.length > 0 || isKnown(repository);
    if (!isReal) return new ImageError('notFound', `pull access denied for ${repository}, repository does not exist or may require 'docker login'`);
    const hint = others.length > 0 ? `It has ${others.join(', ')}.` : `It has ${this.#catalog.images.map(({ names }) => shortName(names[0]!)).join(', ')}.`;
    return new ImageError('notFound', `${repository}:${tag} is not in the stand-in for the machine, which cannot download anything. ${hint}`);
  }
}

/** `nginx` becomes `docker.io/library/nginx:latest`. */
export function completeName(name: string): string {
  if (name.startsWith('sha256:')) return name;
  let complete = name;
  const first = name.split('/')[0]!;
  if (!name.includes('/')) complete = `docker.io/library/${name}`;
  else if (!/[.:]|^localhost$/.test(first)) complete = `docker.io/${name}`;
  return /[:@][^/]+$/.test(complete) ? complete : `${complete}:latest`;
}

export const shortName = (name: string) => name.replace(/^docker\.io\/(library\/)?/, '');

const withoutTag = (name: string) => name.replace(/(@[^/]+|:[^/]+)$/, '');

async function digestOf(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return `sha256:${[...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Puts a layer on top of the folders below it. `.wh.NAME` in a layer hides NAME. */
function applyLayer(below: FolderNode, layer: CatalogLayer): FolderNode {
  /** Folders that this layer changes. They are only put together at the end. */
  const open = new Map<string, { attributes: Attributes; entries: Map<string, FileTreeNode> }>();
  const usual = { mode: 0o755, uid: 0, gid: 0, modified: layer.time * 1000 };

  const openFolder = (path: string) => {
    const known = open.get(path);
    if (known) return known;
    let old: FileTreeNode | undefined = below;
    for (const part of path.split('/').filter(Boolean)) old = old?.type === 'directory' ? old.entries.get(part) : undefined;
    const isThere = old?.type === 'directory';
    const { mode, uid, gid, modified } = isThere ? old! : usual;
    const opened = { attributes: { mode, uid, gid, modified }, entries: new Map(isThere ? (old as FolderNode).entries : []) };
    open.set(path, opened);
    if (path) openFolder(path.replace(/\/?[^/]*$/, ''));
    return opened;
  };

  for (const [path, lines] of Object.entries(layer.folders)) {
    const { entries } = openFolder(path);
    for (const line of lines) {
      const [name = '', what = '', mode = '', time = '', owner = ''] = line.split('|');
      const [uid = 0, gid = 0] = owner.split(':').map(Number);
      const attributes = { mode: parseInt(mode || '777', 8), uid, gid, modified: (layer.time + Number(time)) * 1000 };
      if (name === '.wh..wh..opq') {
        entries.clear();
      } else if (name.startsWith('.wh.')) {
        entries.delete(name.slice(4));
      } else if (what === '/') {
        openFolder(path ? `${path}/${name}` : name).attributes = attributes;
      } else if (what.startsWith('>')) {
        entries.set(name, link(what.slice(1), attributes));
      } else if (what.startsWith('=')) {
        entries.set(name, link(`/${what.slice(1)}`, attributes));
      } else if (what === '!') {
        entries.set(name, { type: 'device', ...attributes });
      } else {
        const text = layer.contents?.[path ? `${path}/${name}` : name];
        const size = Number(what);
        entries.set(name, text === undefined && size > 0 ? ({ type: 'file', size, data: null, ...attributes } satisfies FileNode) : file(text ?? '', attributes));
      }
    }
  }

  // The deepest folders first, so that each one is finished when it goes into the one above it.
  for (const path of [...open.keys()].sort((a, b) => b.split('/').length - a.split('/').length || b.length - a.length)) {
    if (!path) continue;
    const { attributes, entries } = open.get(path)!;
    open.get(path.replace(/\/?[^/]*$/, ''))!.entries.set(path.slice(path.lastIndexOf('/') + 1), { type: 'directory', entries, ...attributes });
  }
  const top = open.get('');
  return top ? { type: 'directory', entries: top.entries, ...top.attributes } : below;
}
