import type { ContainerSummary, DockerClient, ImageSummary, Network, Volume } from '@cauldron/api-client';

/** What a store can follow, in the words of Docker's events. */
export type Kind = 'container' | 'image' | 'network' | 'volume';

export interface Snapshot {
  status: 'connecting' | 'connected' | 'failed';
  /** Why the connection failed. */
  error?: unknown;
  /** The lists that have arrived. Until then a list is empty, and that means nothing. */
  known: ReadonlySet<Kind>;
  /** In Docker's order: the newest first. */
  containers: ContainerSummary[];
  images: ImageSummary[];
  networks: Network[];
  volumes: Volume[];
  /**
   * How often each container has started since the store exists. When the whole machine goes back to
   * an earlier moment, all of them count as started again, because everything about them can be different.
   */
  starts: ReadonlyMap<string, number>;
  /** How often `docker update` has changed each container. The lists say nothing about that. */
  updates: ReadonlyMap<string, number>;
}

const EMPTY = { known: new Set<Kind>(), containers: [], images: [], networks: [], volumes: [] };

const RETRY_AFTER = 1000;
const NO_ANSWER_AFTER = 10_000;

/**
 * Docker sends some events a moment before the change is in the list. After "start", it can
 * take 100 ms until the published ports are there, and no other event follows. So the store
 * looks again after these times.
 */
const LOOK_AGAIN_AFTER = [100, 500, 2000];

/** These happen often, for example with every health check, and do not change a list. */
const IRRELEVANT = /^(exec_|attach|detach|resize|top|copy|archive-path|extract-to-dir|export|commit|connect|disconnect|mount|unmount)/;

/**
 * Keeps the lists of containers, images, networks and volumes correct, whoever changes them.
 *
 * It follows Docker's events, and asks for a whole list again after each one. The events
 * come first, and then the lists, so that no change can fall in between.
 */
export class DockerStore {
  readonly #docker: DockerClient;
  readonly #lists: Map<string, List>;
  readonly #listeners = new Set<() => void>();
  readonly #stopped = new AbortController();
  #attempt = new AbortController();
  #snapshot: Snapshot = { status: 'connecting', ...EMPTY, starts: new Map(), updates: new Map() };

  /** The lists of the other kinds stay empty. */
  constructor(docker: DockerClient, kinds: Kind[]) {
    this.#docker = docker;
    const failed = (error: unknown) => this.#attempt.abort(error);
    this.#lists = new Map(kinds.map((kind) => [kind, new List(() => this.#load(kind), failed)]));
    void this.#follow();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly getSnapshot = (): Snapshot => this.#snapshot;

  close(): void {
    this.#stopped.abort();
  }

  /** Resolves when the list contains everything that has happened until now. */
  async refresh(kind: Kind): Promise<void> {
    await this.#lists.get(kind)?.refresh();
  }

  async #load(kind: Kind): Promise<void> {
    const signal = AbortSignal.any([AbortSignal.timeout(NO_ANSWER_AFTER), this.#stopped.signal]);
    switch (kind) {
      case 'container':
        return this.#arrived(kind, { containers: await this.#docker.containers.list({ all: true, signal }) });
      case 'image':
        return this.#arrived(kind, { images: await this.#docker.images.list({ signal }) });
      case 'network':
        return this.#arrived(kind, { networks: await this.#docker.networks.list({ signal }) });
      case 'volume':
        return this.#arrived(kind, { volumes: await this.#docker.volumes.list({ signal }) });
    }
  }

  #arrived(kind: Kind, list: Partial<Snapshot>): void {
    this.#update({ ...list, known: new Set(this.#snapshot.known).add(kind) });
  }

  async #follow(): Promise<void> {
    while (!this.#stopped.signal.aborted) {
      const begin = Date.now();
      let connected = false;
      const attempt = (this.#attempt = new AbortController());
      const tooLate = setTimeout(() => attempt.abort(new DOMException('Docker does not answer', 'TimeoutError')), NO_ANSWER_AFTER);
      try {
        const events = await this.#docker.events({ filters: { type: [...this.#lists.keys(), 'daemon', 'cauldron'] }, signal: AbortSignal.any([attempt.signal, this.#stopped.signal]) });
        clearTimeout(tooLate);
        await Promise.all([...this.#lists.values()].map((list) => list.refresh()));
        connected = true;
        this.#update({ status: 'connected', error: undefined });
        for await (const { Type, Action, Actor } of events) {
          // A container's networks are in the list of containers.
          if (Type === 'network' && /connect$/.test(Action)) this.#lists.get('container')?.changed();
          if (IRRELEVANT.test(Action)) continue;
          if (Type === 'container' && Action === 'start') this.#started([Actor.ID]);
          if (Type === 'container' && Action === 'update') this.#update({ updates: counted(this.#snapshot.updates, [Actor.ID]) });
          if (Type === 'daemon' && Action === 'reload') await this.#reloaded();
          // Something has begun with a container. A real Docker does not say that.
          this.#lists.get(Type === 'cauldron' ? 'container' : Type)?.changed();
        }
      } catch (error) {
        if (!connected && !this.#stopped.signal.aborted) this.#update({ status: 'failed', error });
      }
      for (const list of this.#lists.values()) list.rest();
      clearTimeout(tooLate);
      // The events can still be open when it was a list that failed.
      attempt.abort();
      // From now on the lists may be wrong. This tries once more before it shows an error.
      if (connected) this.#update({ status: 'connecting', ...EMPTY });
      if (Date.now() - begin < RETRY_AFTER) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
    }
  }

  #started(ids: string[]): void {
    this.#update({ starts: counted(this.#snapshot.starts, ids) });
  }

  /** The machine went back to an earlier moment. */
  async #reloaded(): Promise<void> {
    await Promise.all([...this.#lists.values()].map((list) => list.refresh()));
    this.#started(this.#snapshot.containers.map(({ Id }) => Id));
  }

  #update(change: Partial<Snapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) listener();
  }
}

function counted(counts: ReadonlyMap<string, number>, ids: string[]): ReadonlyMap<string, number> {
  const next = new Map(counts);
  for (const id of ids) next.set(id, (next.get(id) ?? 0) + 1);
  return next;
}

/** Decides when to ask for one of the lists. */
class List {
  readonly #load: () => Promise<void>;
  readonly #failed: (error: unknown) => void;
  #loading: Promise<void> | undefined;
  #loadingNext: Promise<void> | undefined;
  #timers: ReturnType<typeof setTimeout>[] = [];

  constructor(load: () => Promise<void>, failed: (error: unknown) => void) {
    this.#load = load;
    this.#failed = failed;
  }

  refresh(): Promise<void> {
    if (!this.#loading) return (this.#loading = this.#load().finally(() => (this.#loading = undefined)));
    // A list that is already on its way can be too old. However many ask, one more is enough.
    this.#loadingNext ??= this.#loading
      .catch(() => {})
      .then(() => {
        this.#loadingNext = undefined;
        return this.refresh();
      });
    return this.#loadingNext;
  }

  /** There was an event. */
  changed(): void {
    const refresh = () => this.refresh().catch(this.#failed);
    void refresh();
    this.rest();
    this.#timers = LOOK_AGAIN_AFTER.map((time) => setTimeout(refresh, time));
  }

  /** Does not look again on its own any more. */
  rest(): void {
    this.#timers.forEach(clearTimeout);
  }
}
