// The kernel thread: the one worker of a machine that works for the kernel.
//
// The kernel cannot reach the browser. This thread gives its threads workers,
// passes terminal input and output on, and starts what the engine asks for. Other
// threads ask for its attention with the doorbell. It is not involved in ordinary
// calls, so a program never waits for it there.

import { platform } from '#platform';
import { type BuildIdentity, computeBuildIdentity } from './checkpoint-format.ts';
import { Containers, type Part } from './containers.ts';
import { Disk, type DiskCounts, type DiskOptions } from './disk.ts';
import { patiently, troubleOf } from './patience.ts';
import { awaitFarewell, type Farewell } from './farewell.ts';
import { FileService } from './file-service.ts';
import { MemoryFiles, type NewFile } from './files.ts';
import { Gate } from './gate.ts';
import { setLimits } from './limits.ts';
import { listAll, type Everything } from './list.ts';
import { Live } from './live.ts';
import {
  commonImports,
  compileKernel,
  createKernelMemory,
  createSharedMemory,
  EBUSY,
  EMULATORS,
  ENDED,
  Kernel,
  OUTPUT,
  PAUSED,
  readStart,
  START_SIZE,
  WORKERS,
} from './kernel.ts';
import { MemoryCounts } from './memory-counts.ts';
import type { SetUp, ThreadCounts, WorkerOptions } from './messages.ts';
import { Moments } from './moments.ts';
import { Network, type NetworkOptions } from './network.ts';
import { noCounts } from './jit.ts';
import { nextTurn } from './next-turn.ts';
import { Pool, type PoolOptions } from './pool.ts';
import { serve, tell } from './rpc.ts';
import { StoredFiles } from './stored-files.ts';
import { ROOM_FOR_PACKS } from './packs.ts';
import { type TranslationCounts, Translations } from './translations.ts';
import type { ContainerSpec, Limits, MachineInfo, MachineLimits, Mount, Place, Program, Space, Stored, TerminalSize } from './types.ts';

/** Everything that a machine can be started with. */
export interface MachineOptions {
  /** Where the files of the machine are, if not next to the code. */
  base?: string;
  pool?: Partial<PoolOptions>;
  strace?: boolean;
  traceJit?: boolean;
  /** `false` turns off the translated code that all containers share, to see if a problem comes from there. */
  shareCode?: boolean;
  /** Where this code stays on disk, if not where all machines have it. `false` keeps nothing. */
  packs?: string | false;
  stats?: boolean;
  /** After how many milliseconds of waiting a thread gives its worker back, if not after 10 s. See parking.rs. */
  patience?: number;
  /** Tells where programs break. */
  watchBroken?: boolean;
  /** Tells about the memory of each new process. */
  watchMemory?: boolean;
  /** For tests of moments: makes sure that nothing was forgotten in a copy, and that all of it is there after going back. */
  checkMoments?: boolean;
  /** For tests: no process that has slept gets its memory back. See asleep.ts. */
  losesSleepers?: boolean;
  /** For tests: the emulator of a process breaks when its memory has to be so many bytes large. */
  breaksAt?: number;
  network?: NetworkOptions;
  /**
   * Where the files of images, containers and volumes are. The image store has to use the same
   * folder. Without it, containers come from archives, and nothing outlives the machine.
   */
  storage?: DiskOptions;
  /** Tells when the page goes away that all of this belongs to. */
  farewell?: Farewell;
}

/** Numbers for tests and for --stats. */
export interface Statistics {
  containers: number;
  pool: ReturnType<Pool['count']>;
  counts: Required<ThreadCounts>;
  /** What was translated outside of all programs. */
  translations: TranslationCounts;
  /** From the kernel. See `Count` in host.rs. */
  kernel: Record<string, number>;
  kernelMemory: number;
  disk: DiskCounts | null;
}

const KERNEL_COUNTS = ['processes', 'busy', 'asleep', 'resting', 'stoppedInside', 'stoppedOutside', 'heap', 'locked'];

// What programs are told about the machine. The kernel has the first two of its own, in
// linux/system.rs and settings.rs.
const KERNEL_VERSION = '6.8.0';
const PROCESSORS = 4;
/**
 * Every process has at most 3 GB, and the browser does not say how much there is. Java reserves a quarter of
 * this for its heap, besides 1.3 GB for other things. With more than 4 GB, that does not fit any more.
 */
const MEMORY = 4 * 2 ** 30;
const MIB = 2 ** 20;
const DEFAULT_LIMITS: MachineLimits = { cpus: PROCESSORS, memory: MEMORY };

/** How long the statistics wait for workers that have not said yet what they did. */
const TIME_TO_REPORT = 1000;

/** After this many turns without waiting, other messages get their turn. */
const TURNS = 16;

/**
 * Methods that can wait for programs or for a lot of data. While they do, the machine can be
 * saved and go back. All others are short, and may change several things that belong together.
 */
const PATIENT = new Set(['output', 'input', 'exit', 'pause', 'connect', 'connectToPort', 'connectToRegistry', 'sync', 'info', 'list', 'statistics', 'stop', 'copyFiles', 'rescueVolume', 'rescueContainer', 'stored', 'setDiskSize']);

class KernelThread {
  readonly #kernel: Kernel;
  readonly #hasEmulator: boolean;
  readonly #pool: Pool;
  readonly #disk: Disk | null;
  /** What `docker cp` and the editor use. */
  readonly #fileService: FileService;
  readonly #memories: MemoryCounts;
  readonly #live: Live;
  readonly #containers: Containers;
  readonly #moments: Moments;
  readonly #gate = new Gate();
  readonly #parts: Part[] = [];
  readonly #counts: ThreadCounts = {
    cpuTime: 0,
    interpreted: 0,
    translated: 0,
    lookups: 0,
    jit: noCounts(),
  };
  readonly #translations: Translations;
  readonly #base: string;
  #baseBuild: Promise<BuildIdentity> | null = null;
  #holdWorkers = false;
  // Explicit limits apply even when both numbers match the machine's initial size.
  #limits: MachineLimits | null = null;
  #isStopped = false;

  static async start(options: MachineOptions): Promise<KernelThread> {
    const base = options.base ?? platform.base;
    const [kernel, emulators] = await Promise.all([
      compileKernel(platform, base),
      // Without them, only wasm programs can run.
      Promise.all(EMULATORS.map(({ file }) => platform.compile(platform.wasmFile(file, base)))).catch(() => []),
    ]);
    const memories = await patiently(() => ({ memory: createKernelMemory(), shared: createSharedMemory() }), platform.freeMemories);
    // The first workers of the pool already take this from memory, so all of them run the same version.
    platform.takeAlong(['program-worker.js'], base);
    const thread = new KernelThread(options, base, { kernel, emulators }, memories);
    await thread.#disk?.ready;
    // Now, so that nothing at the start waits for these.
    platform.takeAlong(['files-worker.js', 'bridge-client.wasm'], base);
    return thread;
  }

  private constructor(
    options: MachineOptions,
    base: string,
    modules: SetUp['modules'],
    { memory, shared }: { memory: WebAssembly.Memory; shared: WebAssembly.Memory },
  ) {
    const started = performance.timeOrigin + performance.now();
    const onLog = (text: string) => tell(platform.parent, 'log', text);
    const onPanic = (text: string) => this.#panic(text);
    // This instance uses the kernel's memory in place of a program's, and belongs to no
    // container. It keeps the stack that the linker set up, because no other one does.
    this.#kernel = new Kernel(modules.kernel, { kernel: memory, program: memory, shared }, {
      ...commonImports(memory, started, { panic: onPanic, log: onLog }),
      set_flag: (container, slot, value) => this.#pool.setFlag(container, slot, value),
    });
    this.#kernel.check(this.#kernel.host.boot(), 'boot');
    this.#kernel.host.set_memory(MEMORY / MIB);
    if (options.patience !== undefined) this.#kernel.host.set_patience(options.patience);
    this.#hasEmulator = modules.emulators.length > 0;
    this.#base = base;
    const workerOptions: WorkerOptions = {
      strace: options.strace ?? false,
      traceJit: options.traceJit ?? false,
      stats: options.stats ?? false,
      watchBroken: options.watchBroken ?? false,
      checkMoments: options.checkMoments ?? false,
      losesSleepers: options.losesSleepers ?? false,
      breaksAt: options.breaksAt ?? Infinity,
    };
    const log = (text: string) => tell(platform.parent, 'log', text);
    const { storage, shareCode = true, packs } = options;
    // Without a folder for images, no file is from one.
    const keepsPacks = storage && shareCode && packs !== false;
    this.#translations = new Translations(platform, this.#kernel, {
      base,
      packs: keepsPacks ? { images: storage.folder, place: packs, room: storage.room } : undefined,
    }, (text) => {
      if (options.traceJit) log(text);
    }, {}, this.#gate);
    this.#pool = new Pool(
      platform,
      this.#kernel,
      { base, modules, memory, started, options: workerOptions },
      {
        onMessage: (message) => {
          if (message.type === 'panic') this.#panic(message.text);
          else if (message.type === 'wanted') {
            const { container, wanted, isOver } = message;
            if (shareCode) this.#translations.want(container, wanted, isOver);
          }
          else tell(platform.parent, message.type, message.type === 'trace' ? message.event : message.text);
        },
        onNotStarted: (start, reason) => this.#containers.explain(start, `Cauldron cannot start this program: ${reason}`),
        onLost: (start, reason) => this.#containers.explain(start, `Cauldron had to end this program. It has rested, and did not get its memory back: ${reason}`),
        onFaulty: (start, reason) => this.#containers.explain(start, `Cauldron had to end this program. Cauldron itself broke, not the program: ${reason}`),
        onNoRoom: (asking, isOver) => this.#live.noteNoRoom(asking, isOver),
        onCounts: (counts) => addCounts(this.#counts, counts),
        share: (act) => this.#gate.share(act),
        newsFor: (worker) => this.#translations.newsFor(worker),
        onMemory: options.watchMemory ? (memory) => tell(platform.parent, 'memory', memory) : undefined,
      },
      options.pool,
    );
    const forWorkers = { base, module: modules.kernel, started, onPanic, onLog };
    this.#disk = options.storage ? new Disk(platform, this.#kernel, forWorkers, options.storage) : null;
    this.#fileService = new FileService(platform, this.#kernel, forWorkers);
    const files = this.#disk
      ? new StoredFiles(this.#kernel, this.#disk, this.#fileService)
      : new MemoryFiles(this.#kernel);
    const network = new Network(this.#kernel, base, options.network);
    const memories = (this.#memories = new MemoryCounts(this.#kernel, this.#pool));
    const live = (this.#live = new Live(this.#kernel, {
      gossamer: network.gossamer,
      readMemory: (process, address, length) => this.#pool.read(process, address, length),
      readFile: (container, path) => files.readFile(container, path),
      ...(this.#disk && { space: () => this.#measureSpace() }),
      waitsFor: () => this.#disk?.waitsFor() ?? null,
      waitsForBrowser: (container) => this.#pool.waitsForBrowser(container),
      room: () => this.#pool.room(),
      wantRoom: () => this.#pool.wantRoom,
      reservedOf: (container) => this.#pool.reservedOf(container),
      countMemory: () => memories.refresh(),
    }));
    this.#parts.push(network, live, memories, {
      // A moment replaces the kernel memory, but the engine's settings still apply.
      restore: () => {
        if (!this.#limits) return this.#kernel.host.clear_machine_limits();
        const { cpus, memory } = this.#limits;
        this.#kernel.check(this.#kernel.host.restore_machine_limits(cpus, memory / MIB), 'Resource limits');
        this.#memories.refreshMachine();
      },
      create: (container, { image }) => {
        this.#pool.expect(container);
        void this.#translations.prepare(container, image);
      },
      start: async (container, { limits, image }) => {
        this.#pool.expect(container);
        setLimits(this.#kernel, container, limits);
        this.#memories.setLimit(container, limits.memory ?? undefined);
        await this.#translations.prepare(container, image);
      },
      end: (container) => this.#pool.release(container),
      remove: (container) => {
        this.#pool.remove(container);
        this.#translations.removeContainer(container);
      },
      close: () => {
        this.#pool.close();
        this.#translations.close();
      },
    });
    this.#containers = new Containers(this.#kernel, files, this.#parts);
    this.#moments = new Moments(this.#kernel, this.#pool, this.#containers, this.#parts, {
      stores: files instanceof StoredFiles ? files : null,
      folder: options.storage?.folder,
      room: this.#disk?.room,
      buildIdentity: (opts) => this.#buildIdentity(opts),
      cpuTime: () => this.#cpuTime(),
      holdWorkers: (hold) => this.#setHoldWorkers(hold),
      gate: this.#gate,
      onChanged: () => this.#live.invalidateSpace(),
      onRestoredContainer: (container, image) => void this.#translations.prepare(container, image),
      check: options.checkMoments ?? false,
      onPanic,
    });
    for (const { methods } of this.#parts) Object.assign(this.methods, methods);
    if (options.farewell) void awaitFarewell(options.farewell, () => this.#wakeAll());
    this.#answerDoorbell().catch((error) => this.#panic((error as Error).stack ?? String(error)));
  }

  /** The kernel cannot go on, so neither can its containers. */
  #panic(text: string): void {
    if (this.#isStopped) return;
    this.#disk?.kill();
    this.#close();
    tell(platform.parent, 'panic', text);
  }

  async stop(): Promise<void> {
    await this.#disk?.stop();
    this.#close();
  }

  /**
   * The page goes away, and all workers with it. None of them may sleep then, see farewell.ts. For files this is
   * the same as if they had just ended: what is written stays, and no program writes anything more.
   */
  async #wakeAll(): Promise<void> {
    const { host } = this.#kernel;
    this.#disk?.stayAwake();
    host.pause(0);
    host.leave_all();
    await this.#pool.letGo();
  }

  #close(): void {
    this.#isStopped = true;
    this.#fileService.stop();
    for (const part of this.#parts) part.close?.();
  }

  async #answerDoorbell(): Promise<void> {
    const { host, memory } = this.#kernel;
    const bell = host.doorbell() / 4;
    for (let turns = 0; !this.#isStopped; ) {
      const reasons = host.answer();
      if (!this.#holdWorkers) {
        if (reasons & WORKERS) this.#manageWorkers();
        if (reasons & (OUTPUT | ENDED)) this.#containers.look();
      }
      if (reasons & PAUSED) {
        this.#containers.lookAtPauses();
        this.#moments.look();
      }
      for (const part of this.#parts) if (reasons & (part.reasons ?? 0)) part.answer!(reasons);
      this.#memories.checkLimits();
      const delay = Math.min(host.work?.() ?? Infinity, this.#memories.nextDelay());
      const wait = Atomics.waitAsync(new Int32Array(memory.buffer), bell, 0, delay);
      if (wait.async) {
        turns = 0;
        await wait.value;
      } else if (++turns % TURNS === 0) {
        // It rings all the time. Without a break, no message would ever arrive.
        await nextTurn();
      }
    }
  }

  #setHoldWorkers(hold: boolean): boolean {
    const previous = this.#holdWorkers;
    this.#holdWorkers = hold;
    // As on Timeline restore, the pool changes before the kernel memory does.
    this.#memories.watchMachine(!hold && this.#limits !== null);
    if (!hold && !this.#isStopped) {
      this.#manageWorkers();
      this.#containers.look();
      const bell = this.#kernel.host.doorbell() / 4;
      Atomics.notify(new Int32Array(this.#kernel.memory.buffer), bell);
    }
    return previous;
  }

  async #buildIdentity(options?: { engineFormatVersion?: number; engineBuild?: string }): Promise<BuildIdentity> {
    this.#baseBuild ??= computeBuildIdentity(platform, this.#base, this.#hasEmulator);
    const base = await this.#baseBuild;
    return {
      ...base,
      ...(options?.engineFormatVersion !== undefined && { engineFormatVersion: options.engineFormatVersion }),
      ...(options?.engineBuild !== undefined && { engine: options.engineBuild }),
    };
  }

  /** Total CPU time (ns) across all currently known containers. */
  #cpuTime(): number {
    let total = 0;
    for (const number of this.#containers.numbers) {
      total += this.#kernel.with(24, (address) => {
        if (this.#kernel.host.usage(number, address) < 0) return 0;
        return Number(this.#kernel.view(address, 24).getBigInt64(0, true));
      });
    }
    return total;
  }

  #manageWorkers(): void {
    const { host } = this.#kernel;
    for (let thread; (thread = host.next_stop()); ) this.#pool.stop(thread);
    this.#kernel.with(START_SIZE, (address) => {
      while (host.next_start(address)) this.#pool.start(readStart(this.#kernel, address));
    });
  }

  // --- What the machine can ask for ------------------------------------------------------

  #setMachineLimits(limits: MachineLimits | null): boolean {
    if (limits === null) {
      this.#kernel.host.clear_machine_limits();
      this.#limits = null;
      this.#memories.watchMachine(false);
      return true;
    }
    const { cpus, memory } = limits;
    if (!Number.isInteger(cpus) || cpus < 1 || cpus > PROCESSORS ||
      !Number.isSafeInteger(memory) || memory < 2 ** 30 || memory > MEMORY || memory % MIB !== 0) {
      throw new Error('Invalid CPU or memory limit.');
    }
    if (!this.#limits || memory < this.#limits.memory) this.#memories.refreshMachine();
    // On cold Resume the engine reads its journal after loading memory and before
    // releasing the workers. As on Timeline restore, keep even an exceeded budget.
    const { host } = this.#kernel;
    const result = this.#holdWorkers
      ? host.restore_machine_limits(cpus, memory / MIB)
      : host.set_machine_limits(cpus, memory / MIB);
    if (result === -EBUSY) return false;
    this.#kernel.check(result, 'Resource limits');
    this.#limits = { cpus, memory };
    this.#memories.watchMachine(!this.#holdWorkers);
    return true;
  }

  readonly methods: Record<string, (...args: any[]) => unknown> = {
    info: (): MachineInfo => ({
      platforms: this.#hasEmulator ? ['linux/arm64', 'linux/amd64'] : [],
      ...DEFAULT_LIMITS,
      kernelVersion: KERNEL_VERSION,
    }),
    machineLimits: () => this.#limits ?? DEFAULT_LIMITS,
    setMachineLimits: (limits: MachineLimits | null) => this.#setMachineLimits(limits),
    create: (spec: ContainerSpec, archive?: Uint8Array) => this.#containers.create(spec, archive),
    start: async (spec: ContainerSpec) => {
      await this.#pool.roomForContainer(spec.id).catch((error) => {
        this.#live.noteNotStarted(spec.id);
        throw error;
      });
      return this.#containers.start(spec);
    },
    exec: (container: string, program: Program) => this.#containers.exec(container, program),
    program: (run: number, pid: number) => this.#containers.attach(run, pid),
    mount: (container: string, mount: Mount) => this.#containers.mount(container, mount),
    unmount: (container: string, target: string) => this.#containers.unmount(container, target),
    remove: async (container: string) => {
      await this.#containers.remove(container);
      this.#live.invalidateSpace();
    },
    removeVolume: async (volume: string) => {
      await this.#containers.removeVolume(volume);
      this.#live.invalidateSpace();
    },
    sealVolume: (name: string, key: Uint8Array | null) => this.#containers.sealVolume(name, key),
    rescueVolume: (from: string, to: string) => this.#containers.rescueVolume(from, to),
    storedVolumes: () => this.#containers.storedVolumes(),
    stored: () => this.#stored(),
    forgetPrograms: async () => {
      await this.#translations.forget();
      this.#live.invalidateSpace();
    },
    setDiskSize: async (size: number | null): Promise<Space> => {
      const space = await this.#disk!.setSize(size);
      this.#live.setSpace(space);
      return space;
    },
    saveAgain: async (): Promise<Space> => {
      const space = await this.#disk!.saveAgain();
      this.#live.setSpace(space);
      return space;
    },
    rescueContainer: (id: string) => this.#containers.rescueContainer(id),
    copyFiles: (from: Place, to: Place) => this.#containers.copyFiles(from, to, (act) => this.#gate.share(act)),
    update: (container: string, limits: Limits) => {
      const number = this.#containers.numberOf(container);
      setLimits(this.#kernel, number, limits);
      this.#memories.setLimit(number, limits.memory ?? undefined);
      this.#memories.checkLimits();
      this.#memories.wake();
    },
    pause: (container: string) => this.#containers.pause(container),
    unpause: (container: string) => this.#containers.unpause(container),
    output: (run: number) => this.#containers.output(run),
    input: (run: number, data: Uint8Array) => this.#containers.input(run, data),
    endInput: (run: number) => this.#containers.endInput(run),
    signal: (run: number, signal: number) => this.#containers.signal(run, signal),
    resize: (run: number, size: TerminalSize) => this.#containers.resize(run, size),
    exit: (run: number) => this.#containers.exit(run),
    release: (run: number) => this.#containers.release(run),
    kill: (container: string, pid: number, signal: number) => this.#containers.kill(container, pid, signal),
    readFile: (container: string, path: string) => this.#containers.readFile(container, path),
    addFiles: (container: string, files: [string, NewFile][]) => this.#containers.addFiles(container, files),
    openView: (place: Place, isBare: boolean) => this.#containers.openView(place, isBare),
    /** Leads to the files worker, which has the methods for views. */
    connectToFiles: () => this.#fileService.connect(),
    list: (): Everything => listAll(this.#kernel, (process) => this.#pool.memoryOf(process)),
    statistics: () => this.#statistics(),
    sync: () => this.#disk?.sync(),
    stop: () => this.stop(),
  };

  /** The same for other threads. */
  serve(): void {
    const methods = Object.entries(this.methods).map(([name, act]): [string, typeof act] =>
      [name, PATIENT.has(name) ? act : (...args) => this.#gate.share(() => act(...args))]);
    serve(platform.parent, {
      ...Object.fromEntries(methods),
      saveMoment: () => this.#gate.alone(() => this.#moments.save()),
      restoreMoment: (moment: number) => this.#gate.alone(async () => {
        // During load the pool already holds the new processes while the kernel still has the old ones.
        this.#memories.watchMachine(false);
        try {
          const result = await this.#moments.restore(moment);
          this.#live.invalidateSpace();
          return result;
        } finally {
          this.#memories.watchMachine(!this.#holdWorkers && this.#limits !== null);
        }
      }),
      forgetMoment: async (moment: number) => {
        await this.#moments.forget(moment);
        this.#live.invalidateSpace();
      },
      // A prepared checkpoint still owns the gate. Commit and abort must reach it directly.
      // Restore opens the gate before returning so the engine can reattach its programs.
      beginCheckpoint: (options?: Parameters<Moments['beginCheckpoint']>[0]) =>
        this.#moments.beginCheckpoint(options),
      commitCheckpoint: (id: number, engine?: Uint8Array | null) =>
        this.#moments.commitCheckpoint(id, engine),
      abortCheckpoint: (id: number) => this.#moments.abortCheckpoint(id),
      saveCheckpoint: (options?: Parameters<Moments['saveCheckpoint']>[0]) =>
        this.#moments.saveCheckpoint(options),
      restoreCheckpoint: (options?: Parameters<Moments['restoreCheckpoint']>[0]) =>
        this.#moments.restoreCheckpoint(options),
      finishRestore: () => this.#moments.finishRestore(),
      abortRestore: () => this.#moments.abortRestore(),
      probeCheckpoint: (options?: Parameters<Moments['probeCheckpoint']>[0]) => this.#gate.share(() => this.#moments.probeCheckpoint(options)),
    });
  }

  /** On a disk that is almost full, translated programs go first: they come back on their own, and take only time. */
  async #measureSpace(): Promise<Space> {
    await this.#disk!.ready;
    const space = await this.#disk!.space();
    if (space.free < ROOM_FOR_PACKS) await this.#translations.forget();
    return space;
  }

  /** What takes the room on the disk. */
  async #stored(): Promise<Stored[] | null> {
    if (!this.#disk) return null;
    const version = this.#live.spaceVersion;
    const [{ stored, space }, programs] = await Promise.all([this.#disk.ready.then(() => this.#disk!.stored()), this.#translations.keptSize()]);
    this.#live.setSpace(space, version);
    return programs ? [...stored, { kind: 'programs', id: '', size: programs }] : stored;
  }

  /** Workers say what their threads have done a moment after the end. This waits for all of them. */
  async #statistics(): Promise<Statistics> {
    const end = performance.now() + TIME_TO_REPORT;
    for (;;) {
      const kernel = this.#countKernel();
      const pool = this.#pool.count();
      const { busy, asleep, resting } = kernel;
      if (pool.workers - pool.idleWorkers <= busy + asleep + resting || performance.now() > end) {
        return {
          containers: this.#containers.count,
          pool,
          counts: this.#counts,
          translations: this.#translations.count(),
          kernel,
          kernelMemory: this.#kernel.memory.buffer.byteLength,
          disk: this.#disk?.counts() ?? null,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  #countKernel(): Record<string, number> {
    return this.#kernel.with(4 * KERNEL_COUNTS.length, (address) => {
      this.#kernel.host.count(address);
      const numbers = new Uint32Array(this.#kernel.memory.buffer, address, KERNEL_COUNTS.length).slice();
      return Object.fromEntries(KERNEL_COUNTS.map((name, index) => [name, numbers[index]]));
    });
  }
}

function addCounts(to: ThreadCounts, { cpuTime, interpreted, translated, lookups, jit }: ThreadCounts): void {
  to.cpuTime += cpuTime;
  to.interpreted += interpreted;
  to.translated += translated;
  to.lookups += lookups;
  for (const name of Object.keys(jit) as (keyof typeof jit)[]) to.jit[name] += jit[name];
}

// The first message has the options. After that, the other side calls methods.
platform.parent.listen(async (options: MachineOptions) => {
  try {
    const thread = await KernelThread.start(options);
    thread.serve();
    tell(platform.parent, 'ready', null);
  } catch (error) {
    tell(platform.parent, 'panic', troubleOf(error as Error));
  }
});
