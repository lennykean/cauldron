// Downloads layers, and deletes them. Several pulls can want the same layer at the
// same time, and only the first one downloads it.

import { type Catalog, type DownloadRecord, hex } from './catalog.ts';
import type { Descriptor } from './documents.ts';
import { storeNames } from './host.ts';
import { download as downloadHere } from './download.ts';
import type { Headers, Repository } from './registry.ts';
import { Limit, Turns } from './turns.ts';
import type { Unpacked } from './worker.ts';
import type { Source, Workers } from './workers.ts';
import { ImageError, type Layer, type PullProgress } from '../types.ts';
import { giveBack, type SharedRoom } from '../shared-room.ts';

/** News about a layer, without its digest. */
type News = PullProgress extends infer Each ? (Each extends unknown ? Omit<Each, 'layer'> : never) : never;

/** How long layers of a pull that was interrupted wait for the next attempt, in milliseconds. */
const KEEP = 24 * 60 * 60 * 1000;

/** Keeps layers from being deleted until it is released. */
export interface Hold {
  add(digest: string): void;
  /** Nothing can be added after this. */
  release(): void;
}

/** A pull that waits for a layer. */
interface Follower {
  hold: Hold;
  listener: (news: News) => void;
}

/** A layer that is being downloaded. */
interface Job {
  /** The digest of its archive. */
  done: Promise<string>;
  followers: Set<Follower>;
  last: News;
  stop: AbortController;
}

/** What to unpack, and who wants to know about it. */
interface Work {
  source: Source;
  /** Where it comes from, if that is a registry. */
  repository?: Repository;
  /** An estimate is good enough. */
  size: number;
  signal: AbortSignal;
  onProgress(done: number): void;
  /** Throws if this is not the layer that it should be. */
  check(unpacked: Unpacked): void;
  /** The layer is on the list. This is called before anybody could delete it again. */
  onListed(digest: string): void;
}

export class Layers {
  readonly #catalog: Catalog;
  readonly #workers: Workers;
  readonly #limit: Limit;
  readonly #room: SharedRoom | undefined;
  /** By the digest of the download. */
  readonly #jobs = new Map<string, Job>();
  /** How many holds a layer has. */
  readonly #held = new Map<string, number>();
  /** Layers from `add` that no image has used so far. */
  readonly #waiting = new Set<string>();
  /** For the stores of a layer, by the digest of its archive. */
  readonly #turns = new Turns();
  #nextStore = 1;

  /** `limit` is how many layers to download at once. */
  constructor(catalog: Catalog, workers: Workers, limit: number, room?: SharedRoom) {
    this.#catalog = catalog;
    this.#room = room;
    this.#workers = workers;
    this.#limit = new Limit(limit);
  }

  // --- Downloads -------------------------------------------------------------------

  /** Downloads a layer if it is not here yet, and returns the digest of its archive. */
  async pull(layer: Descriptor, repository: Repository, follower: Follower, signal: AbortSignal): Promise<string> {
    while (true) {
      const known = this.#catalog.findDownload(layer.digest);
      if (known) {
        follower.hold.add(known);
        follower.listener({ step: 'exists' });
        return known;
      }
      const other = this.#jobs.get(layer.digest);
      try {
        return await this.#follow(layer.digest, other ?? this.#start(layer, repository), follower, signal);
      } catch (error) {
        // The other pull may have failed because of its own login or its own mirror.
        if (!other || signal.aborted) throw error;
      }
    }
  }

  /** Downloads a layer again of which a part is missing. */
  async pullAgain(download: DownloadRecord, repository: Repository, signal: AbortSignal): Promise<void> {
    const hold = this.newHold();
    try {
      const layer = { digest: download.digest, size: download.size, type: '' };
      await this.pull(layer, repository, { hold, listener() {} }, signal);
    } finally {
      hold.release();
    }
  }

  /** Waits for a download. It stops when nobody waits any more. */
  async #follow(name: string, job: Job, follower: Follower, signal: AbortSignal): Promise<string> {
    if (job.last.step !== 'found') follower.listener(job.last);
    job.followers.add(follower);
    const aborted = Promise.withResolvers<never>();
    const abort = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', abort);
    if (signal.aborted) abort();
    try {
      return await Promise.race([job.done, aborted.promise]);
    } finally {
      signal.removeEventListener('abort', abort);
      job.followers.delete(follower);
      if (job.followers.size === 0) {
        this.#forget(name, job);
        job.stop.abort(new DOMException('Nobody needs this layer any more', 'AbortError'));
      }
    }
  }

  #forget(name: string, job: Job): void {
    if (this.#jobs.get(name) === job) this.#jobs.delete(name);
  }

  async #sourceOf(layer: Descriptor, repository: Repository, signal: AbortSignal): Promise<Source> {
    const download = { ...(await repository.request(layer)), size: layer.size };
    const refused = (headers: Headers, challenge: string) => repository.refused(headers, challenge);
    // Only this thread reaches the containers, so a worker cannot download it itself.
    return repository.fetch ? { pieces: downloadHere(download, refused, signal, repository.fetch) } : { download, refused };
  }

  #start(layer: Descriptor, repository: Repository): Job {
    const { digest: name, size } = layer;
    const stop = new AbortController();
    const job: Job = { followers: new Set(), stop, last: { step: 'found', size }, done: Promise.resolve('') };
    const tell = (news: News) => {
      job.last = news;
      for (const { listener } of job.followers) listener(news);
    };
    job.done = this.#limit.run(stop.signal, async () =>
      this.#unpack({
        source: await this.#sourceOf(layer, repository, stop.signal),
        repository,
        size,
        signal: stop.signal,
        onProgress(done) {
          if (job.last.step === 'downloaded') return;
          tell({ step: 'downloading', done, total: size });
          if (done === size) tell({ step: 'downloaded' });
        },
        check({ download }) {
          if (download.digest === name) return;
          throw new ImageError('failed', `filesystem layer verification failed for digest ${name}`);
        },
        onListed: (digest) => {
          // Another image may have it already. Then it stays as long as that image.
          if (this.#catalog.unusedLayers().includes(digest)) this.#catalog.layers.get(digest)!.keepUntil = Date.now() + KEEP;
          for (const { hold } of job.followers) hold.add(digest);
          // From now on, other pulls find it on the list.
          this.#forget(name, job);
          tell({ step: 'finished' });
          // The rest of the image can take long, and nobody should have to download this layer again.
          if (this.#limit.running > 1) this.#catalog.save().catch(() => {});
        },
      }),
    );
    job.done.catch(() => this.#forget(name, job));
    this.#jobs.set(name, job);
    return job;
  }

  // --- Layers from elsewhere -----------------------------------------------------------

  /** Keeps a layer that somebody has already. It can be compressed. It waits for the image that will use it. */
  async add(pieces: AsyncIterable<Uint8Array>): Promise<Layer> {
    const digest = await this.#unpack({
      source: { pieces },
      size: 1 << 20, // Nobody knows.
      signal: new AbortController().signal,
      onProgress() {},
      check() {},
      onListed: (digest) => this.#waiting.add(digest),
    });
    return { digest, size: this.#catalog.layers.get(digest)!.size };
  }

  /** Makes the index of a layer again from its archive. */
  async indexAgain(digest: string): Promise<void> {
    const { stores, layers } = this.#catalog;
    const store = `layer-new-${Date.now().toString(36)}-${this.#nextStore++}`;
    try {
      const pieces = await stores.stream(storeNames.archive(hex(digest)));
      await this.#workers.unpack(store, { pieces }, layers.get(digest)!.size, () => {}, new AbortController().signal);
      await stores.rename(`${store}.index`, storeNames.layerIndex(hex(digest)));
    } finally {
      await this.#deleteStores(`${store}.tar`, `${store}.index`);
    }
  }

  /** Deletes those of the layers that no image has used, and that are not left from a pull. */
  async tidy(digests: Iterable<string>): Promise<void> {
    const unused = new Set(this.#catalog.unusedLayers());
    const rest = [...new Set(digests)].filter((digest) => unused.has(digest) && this.#catalog.layers.get(digest)!.keepUntil === 0);
    if (rest.length > 0) await this.delete(rest);
  }

  /** An image has these layers now. So they go when nobody needs that image any more. */
  use(digests: string[]): void {
    for (const digest of digests) {
      this.#waiting.delete(digest);
      this.#catalog.layers.get(digest)!.keepUntil = 0;
    }
  }

  /** Unpacks a layer, and gives its stores their final names. Returns the digest of its archive. */
  async #unpack({ source, repository, size, signal, onProgress, check, onListed }: Work): Promise<string> {
    const { stores, layers } = this.#catalog;
    // The number at the end keeps those apart that were stopped but are not gone yet.
    const store = `layer-new-${Date.now().toString(36)}-${this.#nextStore++}`;
    let isRenamed = false;
    try {
      const unpacked = await this.#workers.unpack(store, source, size, onProgress, signal);
      check(unpacked);
      const digest = `sha256:${unpacked.digest}`;
      await this.#turns.take(digest, async () => {
        // The same archive can come another way too, for example with another compression.
        const isCut = this.#catalog.cut.has(digest);
        if (!layers.has(digest) || isCut) {
          await stores.rename(`${store}.tar`, storeNames.archive(unpacked.digest));
          await stores.rename(`${store}.index`, storeNames.layerIndex(unpacked.digest));
          isRenamed = true;
          if (!isCut) layers.set(digest, { size: unpacked.size, downloads: [], keepUntil: 0 });
          this.#catalog.cut.delete(digest);
        }
        const record = this.#catalog.addDownload(digest, unpacked.download, repository?.name);
        if (repository) record.anonymousSource = repository.usesLogin ? null : repository.name;
        onListed(digest);
      });
      return digest;
    } finally {
      if (!isRenamed) await this.#deleteStores(`${store}.tar`, `${store}.index`);
    }
  }

  // --- Removal -------------------------------------------------------------------------

  newHold(): Hold {
    const digests: string[] = [];
    let isOver = false;
    return {
      add: (digest) => {
        if (isOver) return;
        digests.push(digest);
        this.#held.set(digest, (this.#held.get(digest) ?? 0) + 1);
      },
      release: () => {
        isOver = true;
        for (const digest of digests.splice(0)) {
          const left = this.#held.get(digest)! - 1;
          if (left > 0) this.#held.set(digest, left);
          else this.#held.delete(digest);
        }
      },
    };
  }

  /**
   * Takes layers off the list, except those that somebody needs right now, and saves the list. Then
   * it deletes their stores. Returns the digests of the layers that are gone.
   */
  async delete(digests: string[]): Promise<string[]> {
    const free = digests.filter((digest) => !this.#held.has(digest) && !this.#waiting.has(digest));
    const sizes = new Map(free.map((digest) => [digest, this.#catalog.layers.get(digest)?.size ?? 0]));
    for (const digest of free) {
      this.#catalog.layers.delete(digest);
      this.#catalog.cut.delete(digest);
    }
    // The list must not mention a layer whose stores are gone.
    const saved = this.#catalog.save();
    const deleting = free.map((digest) =>
      this.#turns.take(digest, async () => {
        await saved;
        await this.#deleteStores(storeNames.archive(hex(digest)), storeNames.layerIndex(hex(digest)));
        if (this.#room) giveBack(this.#room, sizes.get(digest)!);
      }),
    );
    await Promise.all([saved, ...deleting]);
    return free;
  }

  async #deleteStores(...names: string[]): Promise<void> {
    const results = await Promise.allSettled(names.map((name) => this.#catalog.stores.delete(name)));
    // This is not worth an error. The next start tries again.
    for (const result of results) if (result.status === 'rejected') console.warn(`Something is still there: ${result.reason}`);
  }
}
