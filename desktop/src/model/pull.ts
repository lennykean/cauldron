// A pull, layer by layer, from the messages that Docker's API sends.

import type { DockerClient, PullMessage } from '@cauldron/api-client';

/** `there` is a layer that another image has brought already. */
export type LayerState = 'waiting' | 'downloading' | 'downloaded' | 'extracting' | 'done' | 'there';

export interface PullLayer {
  /** The first 12 letters of its digest. */
  id: string;
  state: LayerState;
  /** Compressed, in bytes. A real Docker does not say it before the download starts. */
  size: number | undefined;
  /** How much of the current step is done, from 0 to 1. */
  progress: number;
}

export interface PullPicture {
  /** The lowest first. */
  layers: PullLayer[];
  /** Bytes that have arrived, and all that are known to come. */
  received: number;
  total: number;
  /** From 0 to 1. Never goes back. */
  progress: number;
}

/** What Docker says about everything that it downloads, and not only about layers. */
const DOWNLOADS = new Set(['Downloading', 'Verifying Checksum', 'Download complete']);

/** Unpacking is faster than the download, but it takes time too. */
const DOWNLOAD_SHARE = 0.8;
/** For a layer whose size is not known yet. */
const TYPICAL_SIZE = 5e6;

/** What a message makes of a layer. Undefined if it is not about one. */
export function nextLayer(before: PullLayer | undefined, { id, status, progressDetail }: PullMessage): PullLayer | undefined {
  if (!id || !status) return before;
  // The image's description comes in the same words. But only layers are named before their download starts.
  if (!before && DOWNLOADS.has(status)) return undefined;
  const { current = 0, total = 0, size: known = before?.size } = progressDetail ?? {};
  const part = total > 0 ? Math.min(1, current / total) : 0;
  switch (status) {
    case 'Pulling fs layer':
    case 'Waiting':
      return { id, state: 'waiting', progress: 0, size: known };
    case 'Downloading':
      return { id, state: 'downloading', progress: part, size: total || known };
    case 'Verifying Checksum':
    case 'Download complete':
      return { id, state: 'downloaded', progress: 1, size: known };
    case 'Extracting':
      return { id, state: 'extracting', progress: part, size: known };
    case 'Pull complete':
      return { id, state: 'done', progress: 1, size: known };
    case 'Already exists':
      return { id, state: 'there', progress: 1, size: known };
    default:
      return before;
  }
}

/** How far all of these layers are together. */
export function measure(layers: Iterable<PullLayer>): Omit<PullPicture, 'layers'> {
  let [received, total, weights, done] = [0, 0, 0, 0];
  for (const { state, size, progress } of layers) {
    if (state === 'there') continue;
    if (size) {
      total += size;
      received += state === 'waiting' ? 0 : state === 'downloading' ? size * progress : size;
    }
    const weight = size ?? TYPICAL_SIZE;
    weights += weight;
    done += weight * { waiting: 0, downloading: DOWNLOAD_SHARE * progress, downloaded: DOWNLOAD_SHARE, extracting: DOWNLOAD_SHARE + (1 - DOWNLOAD_SHARE) * progress, done: 1 }[state];
  }
  return { received, total, progress: weights ? done / weights : 0 };
}

export class PullLayers {
  readonly #layers = new Map<string, PullLayer>();
  #progress = 0;

  add(message: PullMessage): void {
    const layer = nextLayer(this.#layers.get(message.id ?? ''), message);
    if (layer) this.#layers.set(layer.id, layer);
  }

  get picture(): PullPicture {
    const layers = [...this.#layers.values()];
    const { progress, ...bytes } = measure(layers);
    // Sizes that become known later make the rest bigger. That must not look like a step back.
    this.#progress = Math.max(this.#progress, progress);
    return { layers, ...bytes, progress: this.#progress };
  }
}

/** Runs a pull. Calls back at most once per frame, and once at the end. */
export async function runPull(docker: DockerClient, image: string, options: { platform?: string; signal: AbortSignal }, onChange: (picture: PullPicture) => void): Promise<void> {
  const layers = new PullLayers();
  let waiting = false;
  const tell = () => {
    waiting = false;
    onChange(layers.picture);
  };
  for await (const message of await docker.images.pull(image, options)) {
    layers.add(message);
    if (!waiting) {
      waiting = true;
      requestAnimationFrame(tell);
    }
  }
  tell();
}

/** The speed over the last seconds, for `12.3 MB/s` and the time that is left. */
export class Speed {
  #samples: { time: number; bytes: number }[] = [];

  add(time: number, bytes: number): void {
    this.#samples.push({ time, bytes });
    while (this.#samples.length > 2 && this.#samples[1]!.time <= time - 3000) this.#samples.shift();
  }

  /** Bytes per second. */
  get value(): number {
    const [first, last] = [this.#samples[0], this.#samples.at(-1)];
    return first && last && last.time - first.time > 300 ? ((last.bytes - first.bytes) / (last.time - first.time)) * 1000 : 0;
  }
}

/** `nginx` means `nginx:latest`, and Docker says it that way too. */
export const withTag = (image: string): string => (/(@|:[^/]+$)/.test(image) ? image : `${image}:latest`);
