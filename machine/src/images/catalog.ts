// What is in the image store: which images there are, their names, and their layers.
//
// The list is one JSON document. It is written to two stores in turn, with its
// digest, so that one of them is always complete, whenever the browser or the PC
// stops. What the list does not mention does not exist: an image counts from the
// moment when the list with it is written.
//
// So whoever cannot read the list must not go on as if there were no images. That
// would delete them all.

import { host } from '#images-host';
import { type Folder, storeNames, type Stores } from './host.ts';
import { digestOf } from './registry.ts';

export interface ImageRecord {
  /** `sha256:` and the digest of the config. */
  id: string;
  /** With a tag. */
  names: string[];
  /** Names with the digest of what was pulled. */
  digests: string[];
  /** The digests of the layers' archives, with `sha256:`. The lowest one comes first. */
  layers: string[];
}

export type Compression = 'none' | 'gzip' | 'zstd';

/** A layer as registries have it. */
export interface Compressed {
  digest: string;
  /** In bytes. */
  size: number;
  compression: Compression;
}

export interface DownloadRecord extends Compressed {
  /** The repository from which this blob was downloaded without a user login.
   * Null for an authenticated download or an upload alone. Older catalogs omit the field. */
  anonymousSource?: string | null;
  /** Where registries have it, for example `docker.io/library/alpine`. */
  repositories: string[];
}

export interface LayerRecord {
  /** The size of the archive in bytes. */
  size: number;
  /** All forms in which this layer came here. A registry knows it by the digest of one of them. */
  downloads: DownloadRecord[];
  /**
   * Until when to keep the layer if no image needs it, in milliseconds since 1970. The next
   * attempt can use the layers of a pull that was interrupted.
   */
  keepUntil: number;
}

/** Changes when an older version could not read the list any more. */
const FORMAT = 2;

interface List {
  format: number;
  /** Counts how often the list was written. The higher one is valid. */
  version: number;
  images: ImageRecord[];
  layers: Record<string, LayerRecord>;
}

const encoder = new TextEncoder();
/** Does not drop anything, so that a config stays exactly as it is. */
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** Without `sha256:`, for the names of stores. */
export const hex = (digest: string): string => digest.slice('sha256:'.length);

/** Whether an index is as long as its header says. See `Tree::open` in images/crates/wci-files/src/tree.rs. */
async function isWholeIndex(index: Blob): Promise<boolean> {
  const [HEADER, LAYER, RECORD, ENTRY] = [32, 32, 64, 12];
  if (index.size < HEADER) return false;
  const header = new DataView(await index.slice(0, HEADER).arrayBuffer());
  const [layers, nodes, entries, bytes] = [12, 16, 20, 24].map((at) => header.getUint32(at, true));
  return index.size === HEADER + layers * LAYER + nodes * RECORD + entries * ENTRY + bytes;
}

export class Catalog {
  readonly stores: Stores;
  readonly images = new Map<string, ImageRecord>();
  /** By the digest of the archive. */
  readonly layers = new Map<string, LayerRecord>();
  /** The configs of all images, by ID. */
  readonly configs = new Map<string, string>();
  /** The layers and images whose files have names that survive a power cut. */
  #safe = new Set<string>();
  /** Layers whose archive is shorter than it should be. The next pull downloads them again. */
  readonly cut = new Set<string>();
  /** IDs of images whose index is not complete. It can be made again from those of their layers. */
  readonly withoutIndex: string[] = [];
  #version = 0;
  #saving: Promise<void> = Promise.resolve();
  #next: Promise<void> | null = null;

  constructor(folder: Folder) {
    this.stores = host.openStores(folder);
  }

  /** Reads the list, and deletes everything that is not in it. */
  async open(): Promise<void> {
    const names = new Set(await this.stores.names());
    const newest = await latestList(this.stores.read);
    // The first list of all is alone, and may not have been complete.
    const isDamaged = !newest && names.has(storeNames.list(0)) && names.has(storeNames.list(1));
    const list = isDamaged ? await this.#rebuildList(names) : newest;
    if (list) this.#version = list.version;
    const isThere = (layer: string) =>
      names.has(storeNames.archive(hex(layer))) && names.has(storeNames.layerIndex(hex(layer)));
    await Promise.all(
      Object.entries(list?.layers ?? {}).map(async ([digest, layer]) => {
        if (!isThere(digest)) return;
        this.layers.set(digest, layer);
        if ((await this.stores.blob(storeNames.archive(hex(digest)))).size !== layer.size) this.cut.add(digest);
      }),
    );
    for (const digest of this.cut) console.warn(`A part of the layer ${digest} is missing`);
    await Promise.all(
      (list?.images ?? []).map(async (image) => {
        const config = await this.stores.read(storeNames.config(hex(image.id)));
        const isComplete = config && image.layers.every((layer) => this.layers.has(layer));
        if (!isComplete) return console.warn(`The image ${image.id} is not complete any more, so it is gone`);
        const index = storeNames.imageIndex(hex(image.id));
        if (!names.has(index) || !(await isWholeIndex(await this.stores.blob(index)))) this.withoutIndex.push(image.id);
        this.configs.set(image.id, decoder.decode(config));
        this.images.set(image.id, image);
      }),
    );
    // Reading them all took different times.
    const order = new Map(list?.images.map(({ id }, i) => [id, i]));
    const sorted = [...this.images].sort(([a], [b]) => order.get(a)! - order.get(b)!);
    this.images.clear();
    for (const [id, image] of sorted) this.images.set(id, image);
    this.#safe = new Set([...this.layers.keys(), ...this.images.keys()]);
    await this.#sweep(names);
  }

  /** Images have everything but their names in stores of their own, and containers only need that. */
  async #rebuildList(names: Set<string>): Promise<List> {
    console.warn('The list of images was damaged. They are all still there, but without their names');
    const list: List = { format: FORMAT, version: 0, images: [], layers: {} };
    for (const name of names) {
      const id = /^image-([0-9a-f]{64})\.json$/.exec(name)?.[1];
      const config = id && (await this.stores.read(name));
      if (!config || (await digestOf(config)) !== `sha256:${id}`) continue;
      const layers: string[] = JSON.parse(decoder.decode(config)).rootfs?.diff_ids ?? [];
      list.images.push({ id: `sha256:${id}`, names: [], digests: [], layers });
      for (const digest of layers.map(hex).filter((digest) => names.has(storeNames.archive(digest)))) {
        const { size } = await this.stores.blob(storeNames.archive(digest));
        list.layers[`sha256:${digest}`] = { size, downloads: [], keepUntil: 0 };
      }
    }
    return list;
  }

  async #sweep(names: Set<string>): Promise<void> {
    for (const digest of this.unusedLayers()) {
      if (this.layers.get(digest)!.keepUntil < Date.now()) this.layers.delete(digest);
    }
    const needed = new Set([
      ...[...this.layers.keys()].flatMap((digest) => [storeNames.archive(hex(digest)), storeNames.layerIndex(hex(digest))]),
      ...[...this.images.keys()].flatMap((id) => [storeNames.imageIndex(hex(id)), storeNames.config(hex(id))]),
    ]);
    const rest = [...names].filter((name) => storeNames.isDeletable(name) && !needed.has(name));
    await Promise.all(rest.map((name) => this.stores.delete(name)));
  }

  /** The layers that no image needs. */
  unusedLayers(): string[] {
    const used = new Set([...this.images.values()].flatMap(({ layers }) => layers));
    return [...this.layers.keys()].filter((digest) => !used.has(digest));
  }

  /** The digest of the archive in a layer that a registry has under this digest. */
  findDownload(digest: string): string | null {
    for (const [archive, { downloads }] of this.layers) if (!this.cut.has(archive) && downloads.some((download) => download.digest === digest)) return archive;
    return null;
  }

  /** Notes in which form a layer came here, or went to a registry, and which repository has it. */
  addDownload(layer: string, { digest, size, compression }: Compressed, repository?: string): DownloadRecord {
    const { downloads } = this.layers.get(layer)!;
    let known = downloads.find((download) => download.digest === digest);
    if (!known) downloads.push((known = { digest, size, compression, repositories: [] }));
    if (repository && !known.repositories.includes(repository)) known.repositories.push(repository);
    return known;
  }

  /** Gives a name with a tag or a digest to one image, and takes it away from all others. */
  name(id: string, name: string): void {
    this.unname(name);
    const image = this.images.get(id)!;
    (name.includes('@') ? image.digests : image.names).push(name);
  }

  unname(name: string): void {
    for (const image of this.images.values()) {
      image.names = image.names.filter((other) => other !== name);
      image.digests = image.digests.filter((other) => other !== name);
    }
  }

  /** All files were deleted, except for those that are there again. Keeps what is whole, and writes it down. */
  async startOver(): Promise<void> {
    const names = new Set(await this.stores.names());
    for (const digest of [...this.layers.keys()]) if (!names.has(storeNames.archive(hex(digest)))) this.layers.delete(digest);
    for (const [id, { layers }] of [...this.images]) {
      if (layers.every((layer) => this.layers.has(layer))) {
        await this.stores.write(storeNames.config(hex(id)), encoder.encode(this.configs.get(id)!));
        if (!names.has(storeNames.imageIndex(hex(id)))) this.withoutIndex.push(id);
      } else {
        this.images.delete(id);
        this.configs.delete(id);
      }
    }
    this.#safe.clear();
  }

  /** Puts a new image on the list, without any names. */
  add(id: string, config: Uint8Array, layers: string[]): void {
    this.configs.set(id, decoder.decode(config));
    this.images.set(id, { id, names: [], digests: [], layers });
  }

  /** Writes the list. Resolves when everything that changed until now is safe. */
  save(): Promise<void> {
    // One that has not begun yet will contain this change too.
    this.#next ??= this.#saving.catch(() => {}).then(() => {
      this.#next = null;
      return this.#write();
    });
    return (this.#saving = this.#next);
  }

  async #write(): Promise<void> {
    const list: List = {
      format: FORMAT,
      version: this.#version + 1,
      images: [...this.images.values()],
      layers: Object.fromEntries(this.layers),
    };
    const text = JSON.stringify(list);
    const digest = await digestOf(encoder.encode(text));
    await this.stores.write(storeNames.list(list.version), encoder.encode(`${digest}\n${text}`));
    // Not before that. If there was no room for it, the next one has to go to the same store, because the other
    // one has the last list that is complete.
    this.#version = list.version;
    // Only layers and images are new files. Without room for this, a power cut can still take the new ones among them.
    const files = [...this.layers.keys(), ...this.images.keys()];
    if (files.every((file) => this.#safe.has(file))) return;
    await this.stores.settle?.().then(() => (this.#safe = new Set(files)), (error) => console.warn(`The names of new images are not safe yet: ${error.message}`));
  }
}

/** Read either copy without opening the store. A backup must never sweep or repair the source. */
export async function latestList(read: Stores['read']): Promise<List | undefined> {
  const lists = await Promise.all([readList(read, 0), readList(read, 1)]);
  return lists.filter((list) => list !== null).sort((a, b) => b.version - a.version)[0];
}

async function readList(read: Stores['read'], version: number): Promise<List | null> {
  const bytes = await read(storeNames.list(version));
  if (!bytes) return null;
  const [digest, ...rest] = decoder.decode(bytes).split('\n');
  const text = rest.join('\n');
  if (digest !== (await digestOf(encoder.encode(text)))) return null;
  const list = JSON.parse(text) as List;
  if (list.format !== FORMAT) throw new Error('A newer version of Cauldron has stored the images, and this one cannot read their list. Nothing was changed');
  return list;
}
