// Moments: copies of the whole machine that it can go back to. docs/saving.md has the design.
//
// A copy is made while every thread rests in the kernel. Then everything about a program is
// in its memory, and everything else is in the kernel's memory, in what containers share, in
// their files on the disk, and in what this thread knows about them.

import { host as imageHost } from '#images-host';
import { type BuildIdentity, CheckpointError, type CheckpointData } from './checkpoint-format.ts';
import { discardStagedDisk, loadCheckpoint, nextCheckpointGeneration, probeCheckpointStores, writeCheckpoint } from './checkpoint-store.ts';
import type { Containers, Part, SavedContainers } from './containers.ts';
import { Gate } from './gate.ts';
import type { Folder, Stores } from './images/host.ts';
import type { Kernel } from './kernel.ts';
import { type Everything, listAll } from './list.ts';
import { loadParts, MAX_RANGES, type Ranges, readRanges, saveParts, spoilRest } from './memory.ts';
import type { MemoryImage } from './messages.ts';
import type { Pool, SavedProcess, SavedShared } from './pool.ts';
import type { SharedRoom } from './shared-room.ts';
import type { StoreMoments } from './stored-files.ts';
import type {
  BeginCheckpointOptions,
  CheckpointProbe,
  PreparedCheckpoint,
  ProbeCheckpointOptions,
  RestoreCheckpointOptions,
  RestoredCheckpoint,
  SaveCheckpointOptions,
  SavedCheckpoint,
} from './types.ts';

/**
 * How long to wait for all threads to rest, in milliseconds. Usually that takes one or two. But it
 * can be in the middle of a call that writes a lot, or the PC can be busy.
 */
const PATIENCE = 10_000;

interface Moment {
  /** When it was, in milliseconds since 1970. */
  time: number;
  kernel: MemoryImage;
  processes: SavedProcess[];
  shared: SavedShared[];
  /** The disk's number for this moment, if there is a disk. */
  files: number | undefined;
  /** What this thread knew. */
  containers: SavedContainers;
  parts: unknown[];
}

/** What `Machine.save` returns. */
export interface MomentInfo {
  id: number;
  time: number;
  /** How many bytes of memory it uses. */
  size: number;
  /** For how many milliseconds the programs stopped. */
  pause: number;
}

interface MomentOptions {
  /** The files on the disk. Without them, all files are in the kernel's memory. */
  stores: StoreMoments | null;
  /** Storage folder for durable checkpoints. */
  folder?: Folder;
  room?: SharedRoom;
  /** Optional custom `Stores` opener (defaults to `imageHost.openStores`). */
  openStores?: (folder: Folder) => Stores;
  /** Computes the current build/ABI identity (kernel, emulators, optional engine version). */
  buildIdentity?: (options?: { engineFormatVersion?: number; engineBuild?: string }) => Promise<BuildIdentity>;
  /** Total CPU time (ns) used by active containers so far. */
  cpuTime?: () => number;
  /** Holds or releases worker dispatch in the kernel-thread doorbell loop. Returns the previous state. */
  holdWorkers?: (hold: boolean) => boolean;
  /** Shared with operations that can touch the disk, including reads by the translator. */
  gate?: Gate;
  /** Invalidates cached disk-space snapshots after a checkpoint commit or restore. */
  onChanged?: () => void;
  /** Called for each restored container so translation packs can warm. */
  onRestoredContainer?: (container: number, image: string) => void;
  /** See `MachineOptions.checkMoments`. */
  check: boolean;
  onPanic(text: string): void;
}

interface PendingSave {
  id: number;
  inputVersion: number;
  generation: number;
  freeze: boolean;
  since: number;
  cpuTime: number;
  stores: Stores;
  data: Omit<CheckpointData, 'engine'>;
  releaseGate: () => void;
  releaseTransaction: () => void;
}

interface PendingRestore {
  generation: number;
  releaseTransaction: () => void;
}

export class Moments {
  readonly #kernel: Kernel;
  readonly #gate: Gate;
  readonly #pool: Pool;
  readonly #containers: Containers;
  readonly #parts: Part[];
  readonly #all = new Map<number, Moment>();
  readonly #options: MomentOptions;
  #next = 1;
  #nextPrepared = 1;
  #savedInputVersion = 0;
  /** Serializes multi-step checkpoint/restore transactions inside this single Machine owner (outer lock). */
  #transaction: Promise<void> = Promise.resolve();
  #pendingSave: PendingSave | null = null;
  #pendingRestore: PendingRestore | null = null;
  /** Set once `abortRestore()` leaves restored kernel state frozen; refuses subsequent saves on this instance. */
  #restoreAborted = false;
  /** Set once a manual Suspend (`freeze: true`) commits durably; rejects queued/later saves so guests never thaw. */
  #frozen = false;
  /** Called when a thread has come to rest. */
  #onRest = () => {};

  constructor(kernel: Kernel, pool: Pool, containers: Containers, parts: Part[], options: MomentOptions) {
    this.#kernel = kernel;
    this.#gate = options.gate ?? new Gate();
    this.#pool = pool;
    this.#containers = containers;
    this.#parts = parts;
    this.#options = options;
  }

  /** The doorbell has rung because of a pause. */
  look(): void {
    this.#onRest();
  }

  /** Nobody may create, start or remove anything meanwhile. */
  async save(): Promise<MomentInfo> {
    const { host } = this.#kernel;
    const { stores } = this.#options;
    const since = performance.now();
    let files: number | undefined;
    try {
      let copy;
      host.pause(0);
      try {
        // Programs that wait for the disk only come to rest while it works.
        await this.#atRest(() => {});
        await this.#pool.allAwake();
        files = await stores?.beginMoment();
        copy = await this.#atRest(() => this.#copy());
      } finally {
        if (files !== undefined) stores?.goOn();
        host.go_on(0);
      }
      const pause = performance.now() - since;
      const { count, ...rest } = copy;
      const moment: Moment = { ...rest, files, processes: await this.#pool.takeSaved(count) };
      const id = this.#next++;
      this.#all.set(id, moment);
      return { id, time: moment.time, size: sizeOf(moment), pause };
    } catch (error) {
      if (files !== undefined) await stores?.forgetMoment(files);
      throw error;
    }
  }

  /** Everything is as it was then, and goes on. As with `save`, nobody else may act. */
  async restore(id: number): Promise<{ pause: number }> {
    const moment = this.#all.get(id);
    if (!moment) throw new Error(`There is no moment ${id}`);
    const { host } = this.#kernel;
    const { stores, holdWorkers, onPanic } = this.#options;
    const since = performance.now();
    host.pause(0);
    try {
      await this.#atRest(() => {});
      await this.#pool.allAwake();
      // If the disk had no room to keep these files, it says so before anything has changed.
      if (moment.files !== undefined) await stores?.setBack(moment.files);
    } catch (error) {
      host.go_on(0);
      throw error;
    }
    try {
      await this.#atRest(() => host.leave_all());
      await this.#pool.leave();
      for (const number of this.#containers.numbersWithout(moment.containers)) this.#pool.forget(number);
      await this.#pool.load(moment.processes, moment.shared);
      // restart rings the doorbell. Keep guests off the saved disk budget until the
      // disk worker has reopened the stores and installed today's limit.
      const alreadyHeld = stores && holdWorkers?.(true);
      this.#putBackState(moment, true);
      if (stores) {
        await stores.goOnAndReopen();
        if (!alreadyHeld) holdWorkers?.(false);
      }
    } catch (error) {
      // It is neither here nor there.
      onPanic(`The machine could not go back. ${(error as Error).stack ?? error}`);
      throw error;
    }
    return { pause: performance.now() - since };
  }

  async forget(id: number): Promise<void> {
    const files = this.#all.get(id)?.files;
    this.#all.delete(id);
    if (files !== undefined) await this.#options.stores?.forgetMoment(files);
  }

  /** Probes the latest committed durable checkpoint against this machine's build and disk state. */
  async probeCheckpoint(options: ProbeCheckpointOptions = {}): Promise<CheckpointProbe> {
    const { stores, folder, buildIdentity } = this.#options;
    if (!stores || !folder || !buildIdentity) return { status: 'none' };
    const build = await buildIdentity(options);
    return probeCheckpointStores(imageHost.openStores(folder), {
      build,
      verifyDisk: (expected) => stores.verifyStamp(expected),
      verifyPayload: options.verifyPayload,
    });
  }

  /**
   * Phase 1 of durable checkpoint capture: pauses guests, flushes disk + captures a durable
   * `DiskStamp`, drops clean cache pages, copies kernel/process/shared memory, and reserves the
   * next strictly-monotonic generation while keeping guests and disk writers held until
   * `commitCheckpoint(id, engine)` or `abortCheckpoint(id)`.
   */
  async beginCheckpoint(options: BeginCheckpointOptions = {}): Promise<PreparedCheckpoint | null> {
    const release = await this.#acquireTransaction();
    let keepTransaction = false;
    const { stores, folder, buildIdentity, openStores = imageHost.openStores } = this.#options;
    try {
      if (this.#frozen) throw new Error('Machine is frozen after manual suspend');
      if (this.#restoreAborted) throw new Error('Cannot save checkpoint after restore was aborted');
      if (!stores || !folder || !buildIdentity) throw new Error('Durable checkpoints require disk storage');
      const freeze = options.freeze ?? false;
      const build = await buildIdentity(options);
      const checkpointStores = openStores(folder);
      const generation = await nextCheckpointGeneration(checkpointStores);

      return await this.#gate.alone(async () => {
        const cpuTimeBefore = this.#options.cpuTime?.() ?? 0;
        if (!freeze && options.unlessStill !== undefined && cpuTimeBefore <= options.unlessStill &&
            this.#containers.inputVersion === this.#savedInputVersion) {
          return null;
        }
        const { host } = this.#kernel;
        const since = performance.now();
        let paused = false;
        let standing = false;
        try {
          host.pause(0);
          paused = true;
          // A program started by another program has no run of its own. Check the whole
          // process table before copying the disk, then again at the exact capture boundary.
          await this.#atRest(() => checkpointProcesses(this.#kernel));
          await this.#pool.allAwake();
          const disk = await stores.beginCheckpoint(generation);
          standing = true;
          host.drop_clean_pages();
          const { frozen, inputVersion, copy } = await this.#atRest(async () => {
            const frozen = checkpointProcesses(this.#kernel);
            return { frozen, inputVersion: this.#containers.inputVersion, copy: await this.#copy(frozen) };
          });
          const processes = await this.#pool.takeSaved(copy.count);
          if (copy.lost.length || processes.length !== copy.count) throw new Error('Incomplete checkpoint process state');
          const identities = checkpointIdentities(frozen, copy.containers, processes, copy.shared);
          const cpuTime = this.#options.cpuTime?.() ?? cpuTimeBefore;

          const id = this.#nextPrepared++;
          this.#pendingSave = {
            id,
            inputVersion,
            generation,
            freeze,
            since,
            cpuTime,
            stores: checkpointStores,
            data: {
              savedAt: copy.time,
              build,
              disk,
              cpuTime,
              lost: copy.lost,
              kernel: copy.kernel,
              processes,
              shared: copy.shared,
              containers: copy.containers,
              parts: copy.parts,
            },
            // A synchronous read would block the very thread that has to restart the disk.
            releaseGate: this.#gate.keepAlone(),
            releaseTransaction: release,
          };
          keepTransaction = true;
          return { id, generation, cpuTime, ...identities };
        } catch (error) {
          try {
            if (standing) stores.goOn();
          } finally {
            if (paused) host.go_on(0);
          }
          if (standing) {
            try {
              await discardStagedDisk(checkpointStores, generation, this.#options.room);
            } catch (cleanup) {
              throw new AggregateError([error, cleanup], 'Checkpoint capture and cleanup failed');
            }
          }
          throw error;
        }
      });
    } finally {
      if (!keepTransaction) release();
    }
  }

  /**
   * Phase 2 of durable checkpoint capture: attaches opaque engine bytes and publishes the
   * reserved generation. Only the writer can confirm a durable commit.
   */
  async commitCheckpoint(id: number, engine?: Uint8Array | null): Promise<SavedCheckpoint> {
    const pending = this.#pendingSave;
    if (!pending || pending.id !== id) throw new Error(`No pending checkpoint ${id}`);
    this.#pendingSave = null;

    const { onChanged } = this.#options;
    const data: CheckpointData = { ...pending.data, engine: engine ?? null };
    const save = async () => {
      const written = await writeCheckpoint(pending.stores, data, { generation: pending.generation, room: this.#options.room });
      // A later write may already be waiting. Only acknowledge the input in this copy.
      this.#savedInputVersion = pending.inputVersion;
      return written;
    };

    try {
      if (!pending.freeze) {
        this.#releaseDisk(pending);
        const pause = performance.now() - pending.since;
        const written = await save();
        onChanged?.();
        return { ...written, pause, cpuTime: pending.cpuTime };
      }

      // Manual Suspend holds guests and disk writers through durable publication.
      try {
        const written = await save();
        const pause = performance.now() - pending.since;
        this.#frozen = true;
        onChanged?.();
        return { ...written, pause, cpuTime: pending.cpuTime };
      } finally {
        this.#releaseDisk(pending);
      }
    } finally {
      pending.releaseTransaction();
    }
  }

  /** Aborts a pending checkpoint from `beginCheckpoint`, releasing guests and disk cleanly. */
  async abortCheckpoint(id: number): Promise<void> {
    const pending = this.#pendingSave;
    if (!pending || pending.id !== id) return;
    this.#pendingSave = null;
    try {
      this.#releaseDisk(pending);
      await discardStagedDisk(pending.stores, pending.generation, this.#options.room);
    } finally {
      pending.releaseTransaction();
    }
  }

  /** Convenience 1-phase wrapper over `beginCheckpoint` -> `commitCheckpoint` / `abortCheckpoint`. */
  async saveCheckpoint(options: SaveCheckpointOptions = {}): Promise<SavedCheckpoint | null> {
    const prepared = await this.beginCheckpoint(options);
    if (!prepared) return null;
    try {
      return await this.commitCheckpoint(prepared.id, options.engine ?? null);
    } catch (error) {
      await this.abortCheckpoint(prepared.id);
      throw error;
    }
  }

  /**
   * Phase 1 of durable checkpoint restore: verifies the checkpoint, loads kernel/process memory,
   * and awaits `stores.goOnAndReopen()` while keeping guest workers FROZEN (`holdWorkers(true)`).
   * Callers validate engine bytes, reattach runs via `program(run, pid)`, then call
   * `finishRestore()` to unfreeze guests or `abortRestore()` to leave zero guest progress.
   */
  async restoreCheckpoint(options: RestoreCheckpointOptions = {}): Promise<RestoredCheckpoint> {
    const release = await this.#acquireTransaction();
    let keepTransaction = false;
    const { stores, folder, buildIdentity, holdWorkers, onChanged } = this.#options;
    try {
      if (!stores || !folder || !buildIdentity) {
        throw new CheckpointError('none', 'Durable checkpoints require disk storage');
      }
      const build = await buildIdentity(options);
      const checkpointStores = imageHost.openStores(folder);
      const loaded = await loadCheckpoint(checkpointStores, {
        build,
        verifyDisk: (expected) => stores.verifyStamp(expected),
        expectedGeneration: options.expectedGeneration,
      });

      const result = await this.#gate.alone(async () => {
        const { host } = this.#kernel;
        const since = performance.now();
        host.pause(0);
        try {
          await this.#atRest(() => {});
          await this.#pool.allAwake();
          await stores.prepareRestore(loaded.disk);
        } catch (error) {
          host.go_on(0);
          throw asCheckpointDiskError(error);
        }

        holdWorkers?.(true);
        let reopened = false;
        try {
          await this.#atRest(() => host.leave_all());
          await this.#pool.leave();
          for (const number of this.#containers.numbersWithout(loaded.containers)) this.#pool.forget(number);
          await this.#pool.load(loaded.processes, loaded.shared);
          this.#putBackState(loaded, false);
          reopened = true;
          await stores.goOnAndReopen();
        } catch (error) {
          if (!reopened) await stores.goOnAndReopen().catch(() => {});
          throw error;
        }
        onChanged?.();
        return {
          generation: loaded.generation,
          savedAt: loaded.savedAt,
          pause: performance.now() - since,
          containers: this.#containers.ids,
          runs: this.#containers.activeRuns(),
          lost: loaded.lost,
          engine: loaded.engine,
        } satisfies RestoredCheckpoint;
      });

      this.#restoreAborted = false;
      this.#frozen = false;
      this.#pendingRestore = { generation: loaded.generation, releaseTransaction: release };
      keepTransaction = true;
      if (options.keepFrozen === false) await this.finishRestore();
      return result;
    } finally {
      if (!keepTransaction) release();
    }
  }

  /** Phase 2 of restore: releases guest workers and warms translation packs after engine adoption. */
  async finishRestore(): Promise<void> {
    const pending = this.#pendingRestore;
    if (!pending) return;
    this.#pendingRestore = null;
    try {
      await this.#gate.alone(async () => {
        this.#options.holdWorkers?.(false);
        for (const { number, image } of this.#containers.specs) {
          this.#options.onRestoredContainer?.(number, image);
        }
      });
    } finally {
      pending.releaseTransaction();
    }
  }

  /** Aborts a pending restore before `finishRestore`, keeping guest workers frozen with zero progress. */
  async abortRestore(): Promise<void> {
    const pending = this.#pendingRestore;
    if (!pending) return;
    this.#pendingRestore = null;
    this.#restoreAborted = true;
    try {
      await this.#gate.alone(async () => {
        this.#options.holdWorkers?.(true);
      });
    } finally {
      pending.releaseTransaction();
    }
  }

  #releaseDisk(pending: PendingSave): void {
    try {
      this.#options.stores!.goOn();
    } finally {
      pending.releaseGate();
      if (!this.#frozen) this.#kernel.host.go_on(0);
    }
  }

  async #acquireTransaction(): Promise<() => void> {
    const previous = this.#transaction;
    const next = Promise.withResolvers<void>();
    this.#transaction = previous.then(() => next.promise);
    await previous;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      next.resolve();
    };
  }

  /** Calls `act` as soon as all threads rest. */
  async #atRest<T>(act: () => T | Promise<T>): Promise<T> {
    const end = performance.now() + PATIENCE;
    // Whoever rests can be woken again before this gets its turn. So only a look right before `act` counts.
    while (!this.#kernel.host.is_paused(0)) {
      const left = end - performance.now();
      if (left <= 0) throw new Error('Some programs do not stop for this');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.#onRest = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    return act();
  }

  /** Copies everything. The workers of all processes do that at the same time, and send the result later. */
  async #copy(
    { processes } = listAll(this.#kernel, () => undefined),
  ): Promise<Omit<Moment, 'processes' | 'files'> & { lost: number[]; count: number }> {
    const { host, memory } = this.#kernel;
    const lost = this.#containers.runsOf(processes.filter(({ machine, state }) => !machine && state === 'running'));
    const used = this.#usedParts();
    const containers = this.#containers.save();
    const parts = this.#parts.map((part) => part.save?.());
    const count = host.save_memories();
    let kernel, shared;
    try {
      kernel = saveParts(memory, used);
      shared = this.#pool.saveShared();
    } catch (error) {
      // Replies have no generation number. Drain them before the next capture can begin.
      host.wait_for_memories();
      await this.#pool.takeSaved(count);
      throw error;
    }
    host.wait_for_memories();
    return { time: Date.now(), kernel, shared, containers, parts, lost, count };
  }

  /** The parts of the kernel's memory that are in use, or all of it if there are too many. */
  #usedParts(): Ranges {
    const { host, memory } = this.#kernel;
    for (let limit = 1024; limit <= MAX_RANGES; ) {
      const parts = this.#kernel.with(8 * limit, (address) => {
        const count = host.memory_parts(address, limit);
        return count > limit ? count : readRanges(memory, address, count);
      });
      if (typeof parts === 'object') return parts;
      limit = parts + 16;
    }
    return Uint32Array.of(0, memory.buffer.byteLength);
  }

  /** Replaces what no process has. All of this happens at once, so that nobody sees half of it. */
  #putBackState({ kernel, shared, containers, parts }: Pick<Moment, 'kernel' | 'shared' | 'containers' | 'parts'>, keepsHandles: boolean): void {
    const { host, memory } = this.#kernel;
    const lastPass = host.last_pass();
    loadParts(memory, kernel);
    if (this.#options.check) spoilRest(memory, kernel);
    // The kernel sets flags in there when it wakes threads.
    this.#pool.loadShared(shared);
    host.restart(lastPass);
    this.#pool.setThreads(countThreads(listAll(this.#kernel, () => undefined)));
    this.#containers.restore(containers, keepsHandles);
    this.#parts.forEach((part, index) => part.restore?.(parts[index]));
  }
}

/** Native WebAssembly keeps its stack in the browser. Only Timeline may lose it on rewind. */
function checkpointProcesses(kernel: Kernel): Everything {
  const frozen = listAll(kernel, () => undefined);
  if (frozen.processes.some(({ state, machine }) => state !== 'ended' && !machine)) {
    throw new Error('A running WebAssembly program cannot be checkpointed');
  }
  return frozen;
}

/** Compare the worker copies and engine handles with the same frozen kernel table. */
function checkpointIdentities(
  frozen: Everything,
  saved: SavedContainers,
  processes: SavedProcess[],
  shared: SavedShared[],
): Pick<PreparedCheckpoint, 'containers' | 'runs'> {
  const containers = new Map(saved.containers.map((entry) => [entry.number, entry]));
  const remaining = new Map(frozen.containers.map(({ number, processes }) => [number, processes]));
  const sharedBy = new Set(shared.map(({ container }) => container));
  if (containers.size !== frozen.containers.length || containers.size !== saved.containers.length ||
      sharedBy.size !== shared.length || shared.some(({ container }) => !containers.has(container))) {
    throw new Error('Incomplete checkpoint container list');
  }
  for (const { number, state } of frozen.containers) {
    const savedContainer = containers.get(number);
    const running = state === 'running';
    if (!savedContainer || (savedContainer.state === 'running') !== running || sharedBy.has(number) !== running) {
      throw new Error('Incomplete checkpoint container state');
    }
  }

  // A vfork child shares its parent's memory. Zombies only need their kernel record.
  const memories = new Map(processes.map(({ memory, container }) => [memory, container]));
  const live = new Set<string>();
  const used = new Set<number>();
  for (const { container, pid, memory, state } of frozen.processes) {
    const left = remaining.get(container);
    if (!left) throw new Error('Inconsistent checkpoint process list');
    remaining.set(container, left - 1);
    if (state === 'ended') continue;
    if (memories.get(memory) !== container || !sharedBy.has(container)) {
      throw new Error('Incomplete checkpoint process memory');
    }
    used.add(memory);
    live.add(`${container}/${pid}`);
  }
  if (used.size !== processes.length) throw new Error('Unexpected checkpoint process memory');
  if ([...remaining.values()].some((left) => left !== 0)) throw new Error('Incomplete checkpoint process list');
  if (frozen.containers.some(({ number, state }) => state === 'running' && !live.has(`${number}/1`))) {
    throw new Error('Missing checkpoint container process');
  }

  // A finished run can still be draining output. Every other run needs its original process.
  const runs = new Map(frozen.runs.map((entry) => [entry.number, entry]));
  for (const { number, container, pid } of saved.runs) {
    const run = runs.get(number);
    if (!run || containers.get(run.container)?.id !== container || run.pid !== pid ||
        (run.status < 0 && !live.has(`${run.container}/${pid}`))) {
      throw new Error('Incomplete checkpoint program state');
    }
    runs.delete(number);
  }
  if (runs.size) throw new Error('Missing checkpoint program');
  return {
    containers: saved.containers.map(({ id }) => id),
    runs: saved.runs.map(({ id, container, pid }) => ({ run: id, container, pid })),
  };
}

/** How many threads use each memory, by the kernel's numbers. */
function countThreads({ processes, threads }: Everything): Map<number, number> {
  const memories = new Map(processes.map(({ number, memory }) => [number, memory]));
  const counts = new Map<number, number>();
  for (const { process } of threads) {
    const memory = memories.get(process)!;
    counts.set(memory, (counts.get(memory) ?? 0) + 1);
  }
  return counts;
}

function sizeOf({ kernel, processes, shared }: Pick<Moment, 'kernel' | 'processes' | 'shared'>): number {
  const images = [kernel, ...processes.map(({ image }) => image), ...shared.map(({ image }) => image)];
  return images.reduce((sum, { contents }) => sum + contents.byteLength, 0);
}

function asCheckpointDiskError(error: unknown): unknown {
  if (error instanceof CheckpointError) return error;
  if (error instanceof Error) {
    if (error.message === 'disk-newer' || error.message === 'disk-mismatch') {
      return new CheckpointError('disk-newer', `Checkpoint disk check failed: ${error.message}`);
    }
    if (error.message === 'epoch-missing' || error.message === 'epoch-damaged') {
      return new CheckpointError('damaged', `Checkpoint disk check failed: ${error.message}`);
    }
  }
  return error;
}
