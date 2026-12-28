import type { EditorLink, RunOptions } from '../../../../cli/tools/editor-link.ts';
import type { Program } from '../../api.ts';

export interface RunningLink {
  link: EditorLink;
  ended: Program['ended'];
}

/** The editor keeps its handlers and project state across periodic checkpoints. Only
 * the idle guest goes away. A timeout can release the view before its guest replies. */
export class ProjectLink {
  readonly #open: () => Promise<RunningLink>;
  readonly #attach: (link: EditorLink) => void;
  readonly #busy: () => boolean;
  #current?: RunningLink;
  #held?: { id: string; release: PromiseWithResolvers<void> };
  #turn = Promise.resolve();
  #disposed = false;

  constructor(current: RunningLink, open: () => Promise<RunningLink>, attach: (link: EditorLink) => void, busy: () => boolean) {
    this.#current = current;
    this.#open = open;
    this.#attach = attach;
    this.#busy = busy;
  }

  async run(command: readonly string[], options?: RunOptions) {
    while (this.#held) await this.#held.release.promise;
    if (!this.#current || this.#disposed) throw new Error('Editor connection unavailable.');
    return this.#current.link.run(command, options);
  }

  get parked() {
    return !this.#current;
  }

  async capture(id: string, hold: boolean): Promise<void> {
    const previous = this.#turn;
    const next = Promise.withResolvers<void>();
    this.#turn = next.promise;
    await previous;
    try {
      if (this.#disposed) return;
      if (hold) await this.#hold(id);
      else if (this.#held?.id === id) await this.#resume();
    } finally {
      next.resolve();
    }
  }

  async #hold(id: string): Promise<void> {
    if (this.#held) {
      this.#held.id = id;
    } else {
      if (this.#busy()) throw new Error('Editor connection busy.');
      const current = this.#current;
      this.#held = { id, release: Promise.withResolvers<void>() };
      // A failed rebind left no helper. Retry the same socket on release.
      if (!current) return;
      try {
        if (!await current.link.closeIfIdle()) throw new Error('Editor connection busy.');
      } catch (error) {
        this.#release();
        throw error;
      }
      this.#current = undefined;
      const { code } = await current.ended;
      if (code !== 0) throw new Error(`Editor connection ended with ${code}.`);
    }
    // A client may have reached the separate HTTP port during the guest handshake.
    if (this.#busy()) throw new Error('Editor connection busy.');
  }

  async #resume(): Promise<void> {
    try {
      const current = await this.#open();
      if (this.#disposed) return current.link.close();
      this.#current = current;
      this.#attach(current.link);
    } finally {
      this.#release();
    }
  }

  #release(): void {
    this.#held?.release.resolve();
    this.#held = undefined;
  }

  dispose(): void {
    this.#disposed = true;
    this.#release();
    this.#current?.link.close();
  }
}
