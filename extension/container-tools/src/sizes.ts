// How much room images and volumes take, for the lists in the side bar.

import * as vscode from 'vscode';
import type { CauldronClient, Kept, KeptThing } from '@cauldron/api-client';
import type { DockerStore } from '@cauldron/shared';
import { imageBytes, type ImageNode } from './image-items.ts';

/** Something has changed, and often more follows. */
const SETTLED_AFTER = 1000;
/** Programs write into volumes, and nothing says so. */
const LOOK_EVERY = 30_000;

export class Sizes implements vscode.Disposable {
  readonly #cauldron: CauldronClient;
  readonly #changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.#changed.event;
  readonly #unsubscribe: () => void;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #scheduled = 0;
  #reported = 0;
  #volumes = new Map<string, number>();
  #volumeSum = 0;
  #images = new Map<string, KeptThing>();
  #layers = new Map<string, number>();
  #isClosed = false;

  constructor(cauldron: CauldronClient, store: DockerStore) {
    this.#cauldron = cauldron;
    this.#unsubscribe = store.subscribe(() => this.#lookIn(SETTLED_AFTER));
    this.#lookIn(SETTLED_AFTER);
  }

  dispose(): void {
    this.#isClosed = true;
    clearTimeout(this.#timer);
    this.#unsubscribe();
    this.#changed.dispose();
  }

  /** Undefined if nobody has counted it yet, or if nobody can. */
  ofVolume(name: string): string | undefined {
    const size = this.#volumes.get(name);
    return size === undefined ? undefined : sizeWords(size);
  }

  sumOfVolumes(): string | undefined {
    return this.#volumeSum ? sizeWords(this.#volumeSum) : undefined;
  }

  sumOfImages(nodes: readonly ImageNode[]): string | undefined {
    const sum = imageBytes(nodes, this.#images, this.#layers);
    return sum ? sizeWords(sum) : undefined;
  }

  #lookIn(time: number): void {
    if (this.#isClosed) return;
    clearTimeout(this.#timer);
    const order = ++this.#scheduled;
    this.#timer = setTimeout(() => void this.#look(order), time);
  }

  async #look(order: number): Promise<void> {
    // A real Docker does not know it, and neither does an engine that is just starting.
    const kept = vscode.window.state.focused || this.#volumes.size === 0 ? await this.#cauldron.kept().catch(() => undefined) : undefined;
    if (this.#isClosed) return;
    // A change during the count can schedule another. Use this answer until a newer one arrives.
    if (kept && order > this.#reported) {
      this.#reported = order;
      this.#take(kept);
    }
    if (order === this.#scheduled) this.#lookIn(LOOK_EVERY);
  }

  #take({ things, layers }: Kept): void {
    const volumes = things.filter(({ kind }) => kind === 'volume');
    this.#volumes = new Map(volumes.flatMap(({ id, size }) => (size === null ? [] : [[id, size] as const])));
    this.#volumeSum = volumes.reduce((sum, { size }) => sum + (size ?? 0), 0);
    this.#images = new Map(things.filter(({ kind }) => kind === 'image').map((image) => [image.id, image]));
    this.#layers = new Map(layers.map(({ digest, size }) => [digest, size]));
    this.#changed.fire();
  }
}

/** `48 KB`, `9.1 MB` */
export function sizeWords(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = -1;
  while (value >= 1000 && index < units.length - 1) {
    value /= 1000;
    index++;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}
