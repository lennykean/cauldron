import type { PullMessage } from './types.ts';

export interface PullProgress {
  layers: number;
  /** Layers that are completely in place. */
  finished: number;
  /** From 0 to 1, and never goes back. */
  fraction: number;
}

/** The shares of a layer that is downloaded, and of one that is also unpacked. */
const DOWNLOADED = 0.8;
const UNPACKED = 0.99;

/** What Docker says about everything that it downloads, and not only about layers. */
const DOWNLOADS = new Set(['Downloading', 'Verifying Checksum', 'Download complete']);

/** Adds up the messages of a pull. Each one is about a single layer. */
export class PullTracker {
  readonly #layers = new Map<string, number>();
  #downloading = false;
  #fraction = 0;

  add({ id, status, progressDetail }: PullMessage): PullProgress {
    // Docker also downloads the image's description, and reports that in the same words. But only
    // layers are named before their download starts.
    const isLayer = id !== undefined && (this.#layers.has(id) || !DOWNLOADS.has(status!));
    const share = isLayer ? shareOf(status, progressDetail) : undefined;
    if (isLayer && share !== undefined) this.#layers.set(id, Math.max(share, this.#layers.get(id) ?? 0));

    // Docker first names all layers, also the ones it already has. Until the first download,
    // it is not known how many layers there are.
    this.#downloading ||= share !== undefined && share > 0 && status !== 'Already exists';
    const shares = [...this.#layers.values()];
    if (this.#downloading) this.#fraction = Math.max(this.#fraction, shares.reduce((sum, share) => sum + share, 0) / shares.length);
    return { layers: shares.length, finished: shares.filter((share) => share === 1).length, fraction: this.#fraction };
  }
}

/** How much of a layer is done, or undefined when the message is not about a layer. */
function shareOf(status: string | undefined, { current = 0, total = 0 }: PullMessage['progressDetail'] = {}): number | undefined {
  const part = total > 0 ? Math.min(current / total, 1) : 0;
  switch (status) {
    case 'Pulling fs layer':
    case 'Waiting':
      return 0;
    case 'Downloading':
      return DOWNLOADED * part;
    case 'Verifying Checksum':
    case 'Download complete':
      return DOWNLOADED;
    case 'Extracting':
      return DOWNLOADED + (UNPACKED - DOWNLOADED) * part;
    case 'Pull complete':
    case 'Already exists':
      return 1;
  }
}
