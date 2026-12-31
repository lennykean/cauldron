// Uploads images: `docker push`. The store keeps layers without their compression, so
// one that the registry does not have yet is compressed again. A registry knows a
// layer by the digest of its compressed form. If one of the forms in which a layer
// came here is known there, nothing has to be uploaded.

import { type Catalog, type Compressed, type Compression, type DownloadRecord, hex } from './catalog.ts';
import { storeNames } from './host.ts';
import type { Repository } from './registry.ts';
import { Limit } from './turns.ts';
import type { Workers } from './workers.ts';
import type { PushProgress } from '../types.ts';

/** News about a layer, without its digest. */
type News = PushProgress extends infer Each ? (Each extends unknown ? Omit<Each, 'layer'> : never) : never;

const LAYER_TYPES: Record<Compression, string> = {
  none: 'application/vnd.oci.image.layer.v1.tar',
  gzip: 'application/vnd.oci.image.layer.v1.tar+gzip',
  zstd: 'application/vnd.oci.image.layer.v1.tar+zstd',
};
export const MANIFEST_TYPE = 'application/vnd.oci.image.manifest.v1+json';
const CONFIG_TYPE = 'application/vnd.oci.image.config.v1+json';

const encoder = new TextEncoder();

export class Uploads {
  readonly #catalog: Catalog;
  readonly #workers: Workers;
  readonly #limit: Limit;
  #nextStore = 1;

  /** `limit` is how many layers to upload at once. */
  constructor(catalog: Catalog, workers: Workers, limit: number) {
    this.#catalog = catalog;
    this.#workers = workers;
    this.#limit = new Limit(limit);
  }

  /** Makes sure that the registry has a layer, and returns the form in which it has it. */
  async layer(layer: string, repository: Repository, listener: (news: News) => void, signal: AbortSignal): Promise<DownloadRecord> {
    const form = await this.#limit.run(signal, async () => {
      const { downloads } = this.#catalog.layers.get(layer)!;
      for (const known of downloads) {
        if (!(await repository.has(known.digest))) continue;
        listener({ step: 'exists' });
        return known;
      }
      for (const known of downloads) {
        for (const from of known.repositories) {
          if (!(await repository.mount(known.digest, from))) continue;
          listener({ step: 'mounted', from });
          return known;
        }
      }
      return this.#upload(layer, repository, listener, signal);
    });
    // The next push does not have to compress it again to know its digest.
    const known = this.#catalog.addDownload(layer, form, repository.name);
    // An upload alone does not prove that a future restore can read it anonymously.
    known.anonymousSource ??= null;
    return known;
  }

  async #upload(layer: string, repository: Repository, listener: (news: News) => void, signal: AbortSignal): Promise<Compressed> {
    const { stores } = this.#catalog;
    // Like all layers that are not on the list, it is deleted at the next start.
    const store = `layer-push-${Date.now().toString(36)}-${this.#nextStore++}`;
    try {
      const compressed = await this.#workers.compress(storeNames.archive(hex(layer)), store, signal);
      const { digest, size } = compressed;
      listener({ step: 'uploading', done: 0, total: size });
      await repository.upload(await stores.blob(store), digest, (done) => listener({ step: 'uploading', done, total: size }));
      listener({ step: 'finished' });
      return compressed;
    } finally {
      await stores.delete(store).catch(() => {});
    }
  }
}

/** Makes the manifest of an image whose layers have these forms. */
export function manifestOf(id: string, config: string, layers: Compressed[]): Uint8Array<ArrayBuffer> {
  const manifest = {
    schemaVersion: 2,
    mediaType: MANIFEST_TYPE,
    config: { mediaType: CONFIG_TYPE, digest: id, size: encoder.encode(config).length },
    layers: layers.map(({ digest, size, compression }) => ({ mediaType: LAYER_TYPES[compression], digest, size })),
  };
  return encoder.encode(JSON.stringify(manifest));
}
