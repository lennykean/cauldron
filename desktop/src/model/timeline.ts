// The moments that the machine has saved, what has happened since the last one, and the way back.

import { isUnsupported, type CauldronClient, type DockerClient, type Moment, type MomentDetails, type MomentEvent, type Restored } from '@cauldron/api-client';
import { Cell } from './cell.ts';
import { MomentEvents } from './moment-events.ts';

export interface TimelineState {
  /** False until the engine has told what there is. */
  known: boolean;
  /** False if the engine cannot save the machine. */
  supported: boolean;
  /** The moment that the present goes on from. */
  current: string | null;
  /** The oldest first. */
  moments: readonly Moment[];
  size: number;
  limit: number;
  automatic: boolean;
}

/** The machine went back. */
export interface Return extends Restored {
  to: Moment;
}

const RETRY_AFTER = 1500;

export class Timeline {
  readonly state = new Cell<TimelineState>({ known: false, supported: true, current: null, moments: [], size: 0, limit: 0, automatic: false });
  /** What has happened since the last moment was saved. */
  readonly since = new Cell<readonly MomentEvent[]>([]);
  /** Set while the machine is being set back. */
  readonly restoring = new Cell<Moment | undefined>(undefined);
  /** The last time that somebody went back here, until they do not want to hear of it any more. */
  readonly returned = new Cell<Return | undefined>(undefined);
  readonly #cauldron: CauldronClient;
  readonly #docker: DockerClient;
  readonly #details = new Map<string, Promise<MomentDetails>>();

  constructor(cauldron: CauldronClient, docker: DockerClient) {
    this.#cauldron = cauldron;
    this.#docker = docker;
  }

  async follow(signal: AbortSignal): Promise<void> {
    let isFirst = true;
    const begin = () => {
      if (isFirst) void this.#followEvents(signal);
      isFirst = false;
    };
    await again(signal, async () => {
      const known = new Map<string, Moment>();
      for await (const news of await this.#cauldron.state.follow({ signal })) {
        for (const moment of news.moments) known.set(moment.id, moment);
        for (const id of news.removed) {
          known.delete(id);
          this.#details.delete(id);
        }
        const { current, size, limit, automatic } = news;
        this.state.set({ known: true, supported: true, current, size, limit, automatic, moments: [...known.values()].sort((a, b) => a.time - b.time) });
        this.#forget();
        begin();
      }
    }).catch(() => this.state.update((state) => ({ ...state, known: true, supported: false })));
  }

  /** What there was at a moment. That never changes, so it is only asked for once. */
  details(id: string): Promise<MomentDetails> {
    let details = this.#details.get(id);
    if (!details) {
      this.#details.set(id, (details = this.#cauldron.state.inspect(id)));
      details.catch(() => this.#details.delete(id));
    }
    return details;
  }

  /** The present is saved first, unless `save` is false. */
  async restore(to: Moment, options: { save?: boolean } = {}): Promise<void> {
    if (this.restoring.get()) return;
    this.restoring.set(to);
    try {
      this.returned.set({ to, ...(await this.#cauldron.state.restore(to.id, options)) });
      this.#details.clear();
    } finally {
      this.restoring.set(undefined);
    }
  }

  #followEvents(signal: AbortSignal): Promise<void> {
    return again(signal, async () => {
      const events = new MomentEvents(this.#docker);
      for await (const event of await this.#docker.events({ since: this.#lastSaved() / 1000, signal })) {
        // The machine went back, so whatever no moment knows has not happened.
        if (event.Type === 'daemon') this.since.set([]);
        const told = await events.read(event);
        if (told) this.since.update((events) => [...events, told]);
      }
    }).catch(() => {});
  }

  /** Whatever a moment knows does not have to be remembered here too. */
  #forget(): void {
    const saved = this.#lastSaved();
    this.since.update((events) => (events.some(({ time }) => time <= saved) ? events.filter(({ time }) => time > saved) : events));
  }

  /** Also right after going back, when `current` is an old one. A moment from a file knows nothing about this machine. */
  #lastSaved(): number {
    return this.state.get().moments.findLast(({ cause }) => cause !== 'file')?.time ?? 0;
  }
}

/** Does something until the signal comes, and waits a little in between. An engine that cannot do it will not learn it. */
async function again(signal: AbortSignal, action: () => Promise<void>): Promise<void> {
  while (!signal.aborted) {
    await action().catch((error) => {
      if (isUnsupported(error)) throw error;
    });
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
  }
}
