// Tells the kernel how much memory processes use, for `ps`, `free` and `docker stats`. The counting itself is in
// count-memory.ts, and docs/machine.md has the kernel's half: "How much memory programs use".
import type { Part } from './containers.ts';
import type { MemoryUse } from './count-memory.ts';
import { type Kernel, MEMORY } from './kernel.ts';

/** In the order of `Memory` in kernel/babayaga/src/process/memory.rs. */
const NUMBERS = ['size', 'resident', 'files', 'shared', 'code', 'libraries', 'data', 'stack'] as const;
/** How old a number can be for the lists, in milliseconds. A program that asks gets a new one. */
const OLDEST = 2000;
/** How long the kernel thread counts at once for the lists. The rest comes the next time, the oldest first. */
const LONGEST = 10;
/** More parts of a container's shared memory than this count as one. */
const MOST_RANGES = 4096;

/** Adaptive intervals (ms) for containers with a memory limit: seldom far from limit, faster near it. */
const LIMIT_FAR = 1000;
const LIMIT_MID = 300;
const LIMIT_NEAR = 100;
/** Shortest gap between growth-triggered limit checks, in milliseconds. */
const LIMIT_GROWTH_MIN = 25;
/** Time between counts for a configured machine-wide limit, in milliseconds. */
const MACHINE_INTERVAL = 500;

/** What this needs from the pool. */
export interface Memories {
  /** Counts what a process uses. Undefined if there is no such process. */
  measure(process: number): MemoryUse | undefined;
  /** The processes that may use another amount than at the last count, if that is older than so many ms. The oldest first. */
  outdated(age: number): number[];
  /** All processes, including sleepers, or just the changed processes of a container. */
  processesOf(container?: number): number[];
  containerOf(process: number): number | undefined;
  /** Counts what is used in these parts of the memory that a container shares. */
  measureShared(container: number, ranges: Uint32Array): number;
}

export class MemoryCounts implements Part {
  readonly reasons = MEMORY;
  readonly #kernel: Kernel;
  readonly #memories: Memories;
  /** Only containers with a finite memory limit are tracked; others cost nothing. */
  readonly #limits = new Map<number, { limit: number; nextCheck: number; lastCheck: number }>();
  #nextMachineCheck = Infinity;

  constructor(kernel: Kernel, memories: Memories) {
    this.#kernel = kernel;
    this.#memories = memories;
    // From now on, programs wait for the answers.
    this.answer();
  }

  setLimit(container: number, limit: number | undefined): void {
    if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
      this.#limits.set(container, { limit, nextCheck: 0, lastCheck: 0 });
    } else {
      this.#limits.delete(container);
    }
  }

  watchMachine(enabled: boolean): void {
    if (!enabled) this.#nextMachineCheck = Infinity;
    else if (this.#nextMachineCheck === Infinity) {
      this.#nextMachineCheck = performance.now() + MACHINE_INTERVAL;
      this.wake();
    }
  }

  /** A machine with no previous limit may be waiting indefinitely on its doorbell. */
  wake(): void {
    const bell = this.#kernel.host.doorbell() / 4;
    const words = new Int32Array(this.#kernel.memory.buffer);
    Atomics.or(words, bell, MEMORY);
    Atomics.notify(words, bell);
  }

  /** Bracket the count so new allocations during it keep their reservations. */
  refreshMachine(all = true): void {
    const { host } = this.#kernel;
    host.begin_machine_memory_refresh();
    try {
      const containers = new Set<number>();
      const processes = all ? this.#memories.processesOf() : this.#memories.outdated(0);
      for (const process of processes) this.#count(process, containers);
      this.#countShared(containers);
    } finally {
      host.refresh_machine_memory();
    }
  }

  end(container: number): void {
    this.#limits.delete(container);
  }

  remove(container: number): void {
    this.#limits.delete(container);
  }

  save(): [number, number][] {
    return [...this.#limits].map(([container, { limit }]) => [container, limit]);
  }

  restore(saved: [number, number][] | undefined): void {
    this.#limits.clear();
    for (const [container, limit] of saved ?? []) this.#limits.set(container, { limit, nextCheck: 0, lastCheck: 0 });
  }

  /** Milliseconds until the next memory limit check, or Infinity when there is no limit. */
  nextDelay(now = performance.now()): number {
    let soonest = Math.max(0, this.#nextMachineCheck - now);
    for (const { nextCheck } of this.#limits.values()) soonest = Math.min(soonest, Math.max(0, nextCheck - now));
    return soonest;
  }

  /** Counts and enforces memory limits for due containers. */
  checkLimits(now = performance.now()): void {
    if (now >= this.#nextMachineCheck) {
      this.refreshMachine(false);
      this.#nextMachineCheck = performance.now() + MACHINE_INTERVAL;
    }
    if (this.#limits.size === 0) return;
    for (const [container, state] of [...this.#limits]) {
      if (now < state.nextCheck) continue;
      const started = performance.now();
      const containers = new Set<number>();
      for (const process of this.#memories.processesOf(container)) this.#count(process, containers);
      this.#countShared([container]);
      const used = this.#kernel.host.check_memory_limit(container);
      if (used < 0) {
        this.#limits.delete(container);
        continue;
      }
      const ratio = used / state.limit;
      const base = ratio >= 0.8 ? LIMIT_NEAR : ratio >= 0.5 ? LIMIT_MID : LIMIT_FAR;
      // Keep periodic limit counting at or below 1% of one CPU even with many active processes.
      const finished = performance.now();
      const elapsed = finished - started;
      state.lastCheck = finished;
      state.nextCheck = finished + Math.max(base, elapsed * 100);
    }
  }

  /** Programs want to know about these processes, and wait for that. */
  answer(): void {
    const containers = new Set<number>();
    for (let process; (process = this.#kernel.host.next_count()); ) this.#count(process, containers);
    this.#countShared(containers);
    if (this.#limits.size > 0 && this.#kernel.host.take_growth_check()) {
      for (const state of this.#limits.values()) {
        state.nextCheck = Math.min(state.nextCheck, state.lastCheck + LIMIT_GROWTH_MIN);
      }
    }
  }

  /** For the lists, which ask all the time. */
  refresh(): void {
    const end = performance.now() + LONGEST;
    const containers = new Set<number>();
    for (const process of this.#memories.outdated(OLDEST)) {
      this.#count(process, containers);
      if (performance.now() > end) break;
    }
    this.#countShared(containers);
  }

  #count(process: number, containers: Set<number>): void {
    const use = this.#memories.measure(process);
    if (!use) return;
    const { host, memory } = this.#kernel;
    this.#kernel.with(4 * NUMBERS.length, (address) => {
      new Uint32Array(memory.buffer, address, NUMBERS.length).set(NUMBERS.map((name) => Math.min(use[name], 2 ** 32 - 1)));
      host.counted(process, address);
    });
    containers.add(this.#memories.containerOf(process)!);
  }

  #countShared(containers: Iterable<number>): void {
    const { host } = this.#kernel;
    const measure = (container: number, kind: number) => {
      const ranges = this.#kernel.with(8 * MOST_RANGES, (address) => {
        const count = Math.min(Math.max(host.shared_ranges(container, address, MOST_RANGES, kind), 0), MOST_RANGES);
        return new Uint32Array(this.#kernel.memory.buffer, address, 2 * count).slice();
      });
      return ranges.length ? this.#memories.measureShared(container, ranges) : 0;
    };
    for (const container of containers) {
      host.counted_shared(container, measure(container, 0), measure(container, 1), measure(container, 2));
    }
  }
}
