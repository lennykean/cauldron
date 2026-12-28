// What several containers write, as one list in the order of time.

import type { DockerClient } from '@cauldron/api-client';
import { followLogs, LineList, LogLines, markStates, type LogLine, type LogSource } from './logs.ts';

interface Part {
  source: LogSource;
  logs: LogLines;
  /** Resolves when everything is here that it has written before somebody looked. */
  past: Promise<void>;
  isFollowed: boolean;
  /** Somebody has said so since its output was asked for the last time. */
  runs: boolean;
}

/** In milliseconds. Containers that talk to each other write almost at the same time, and their lines take different ways here. */
const WAIT = 80;
/** A container that is slow holds up the others at most so long. */
const PATIENCE = 3000;

export class JoinedLogs extends LineList {
  readonly #docker: DockerClient;
  /** For each container, how many lines to begin with. Without it, all of them. */
  readonly #tail: number | undefined;
  readonly #signal: AbortSignal;
  readonly #parts = new Map<string, Part>();
  /** Set while new lines wait for older ones from other containers. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Resolves when the first containers are read. Before that, nothing is shown, because older lines can still come. */
  #first: Promise<unknown> | undefined;
  #isLoaded = false;

  constructor(docker: DockerClient, tail: number | undefined, signal: AbortSignal) {
    super();
    this.#docker = docker;
    this.#tail = tail;
    this.#signal = signal;
    signal.addEventListener('abort', () => clearTimeout(this.#timer));
  }

  get unfinished(): LogLine[] {
    const open = [...this.#parts.values()].flatMap(({ source, logs }) => logs.unfinished.map((line) => ({ ...line, source })));
    return open.map((line, i) => ({ ...line, number: this.next + i }));
  }

  /**
   * Call it again whenever something about the containers changes. Those that are gone keep their
   * lines. Resolves when there is something to show.
   */
  async follow(containers: (LogSource & { runs: boolean })[]): Promise<void> {
    for (const { runs, ...source } of containers) {
      const part = this.#parts.get(source.id) ?? this.#add(source);
      if (runs) void this.#read(part);
    }
    this.#first ??= Promise.race([Promise.all([...this.#parts.values()].map(({ past }) => past)), new Promise((resolve) => setTimeout(resolve, PATIENCE))]);
    await this.#first;
    if (this.#isLoaded || this.#signal.aborted) return;
    this.#isLoaded = true;
    this.#join();
  }

  #add(source: LogSource): Part {
    const logs = new LogLines();
    logs.subscribe(() => {
      if (this.#isLoaded) this.#timer ??= setTimeout(() => this.#join(), WAIT);
    });
    const part = { source, logs, past: this.#readPast(source, logs), isFollowed: false, runs: false };
    this.#parts.set(source.id, part);
    return part;
  }

  async #readPast({ id }: LogSource, logs: LogLines): Promise<void> {
    try {
      await followLogs(this.#docker, id, logs, this.#tail, this.#signal, false);
      await this.#mark(id, logs);
    } catch {
      // Somebody has just removed it, or nobody looks any more.
    }
  }

  /** Until it has ended for good. */
  async #read(part: Part): Promise<void> {
    part.runs = true;
    if (part.isFollowed) return;
    part.isFollowed = true;
    const { logs, source: { id } } = part;
    await part.past;
    try {
      while (part.runs) {
        part.runs = false;
        await this.#mark(id, logs);
        await followLogs(this.#docker, id, logs, this.#tail, this.#signal);
        part.runs ||= await this.#mark(id, logs);
      }
    } catch {
      // As above.
    }
    part.isFollowed = false;
  }

  /** Adds when it has started and ended. Returns whether it runs. */
  async #mark(id: string, logs: LogLines): Promise<boolean> {
    const details = await this.#docker.containers.inspect(id, { signal: this.#signal });
    markStates(logs, details);
    return details.State.Running;
  }

  /** Takes the new lines of all containers. */
  #join(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const added = [...this.#parts.values()].flatMap(({ source, logs }) => {
      let time = -Infinity;
      // A line without a time belongs to the one before.
      return logs.take().map((line) => ({ line: { ...line, source }, time: (time = line.time ?? time) }));
    });
    for (const { line } of added.sort((a, b) => a.time - b.time)) this.push(line);
    this.changed();
  }
}
