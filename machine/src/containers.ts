// Containers and the programs that the engine started in them, on the kernel
// thread. Turns what the engine asks for into calls of the kernel.

import type { NewFile } from './files.ts';
import { EACCES, EAGAIN, ENOENT, type Kernel, KernelError } from './kernel.ts';
import { encodeUlimits } from './limits.ts';
import type { ProcessState } from './list.ts';
import { exitCode } from './processes.ts';
import { findUser } from './users.ts';
import type {
  ContainerSpec,
  Exit,
  Mount,
  Output,
  Place,
  Program,
  Rescued,
  RestoredRun,
  RuntimeError,
  TerminalSize,
} from './types.ts';

/**
 * Where the files of containers come from. There is one implementation for files
 * in memory, and storage has the one for images and volumes.
 */
export interface Files {
  /** Prepares the files of a new container, whose number in the kernel is `number`. */
  create(number: number, spec: ContainerSpec, archive?: Uint8Array): void | Promise<void>;
  /** Finds the files of a container that was created in an earlier life of the machine. */
  open(number: number, spec: ContainerSpec): void | Promise<void>;
  /** Whether `open` will find the files of a container again, once the kernel has forgotten it. */
  canOpen(id: string): boolean;
  /** Mounts what a container needs while it runs, before each start. */
  start(number: number, spec: ContainerSpec): void | Promise<void>;
  /** Mounts something more. `number` is null if nothing runs in the container. Then `start` will do it. */
  addMount(id: string, mount: Mount, number: number | null): Promise<void>;
  /** Takes away what is mounted at a place, and returns it. */
  removeMount(id: string, target: string, number: number | null): Promise<Mount>;
  /** Nothing runs in the container any more. */
  end(number: number, spec: ContainerSpec): void;
  /** Resolves when everything that programs have written so far survives the end of the page. */
  writeOut(): Promise<void>;
  /** The kernel has forgotten the container. Its files stay. */
  close(id: string): void;
  /** Deletes the files of a container that the kernel has forgotten, or never knew. */
  remove(id: string): void | Promise<void>;
  /** Deletes a volume. If it does not exist, that is fine. */
  removeVolume(name: string): void | Promise<void>;
  /**
   * Gives a container or volume the files that another one has now. The kernel must not know `to`.
   * With `replaces`, it can have files of its own, which are deleted.
   */
  copyFiles(from: Place, to: Place, replaces: boolean): Promise<void>;
  /** Makes a new volume of what can still be read of a damaged one. */
  rescueVolume(from: string, to: string): Promise<Rescued>;
  sealVolume(name: string, key: Uint8Array | null): Promise<void>;
  storedVolumes(): Promise<string[]>;
  /** The same for a container that does not run. This changes it. */
  rescueContainer(id: string): Promise<Rescued>;
  /**
   * Opens a view for the files worker, whether or not the kernel knows the container. Returns its
   * number. `isBare` leaves out everything that is mounted.
   */
  openView(place: Place, isBare: boolean): Promise<number>;
  /** Reads a file, or returns null if it does not exist. */
  readFile(number: number, path: string): Uint8Array | null;
  /** Creates or replaces a file, or a directory or symlink. Also those directories above it that are missing. */
  createFile(number: number, path: string, file: NewFile): void;
  /** Creates a directory if it does not exist, and those above it. */
  createDirectory(number: number, path: string): void;
  /** For moments of the machine, as in `Part`. */
  save?(): unknown;
  restore?(saved: unknown): void;
}

/**
 * A part of the machine that works on the kernel thread, such as the network. It
 * learns about containers, and answers the doorbell. kernel-thread.ts has the list.
 */
export interface Part {
  /** The reasons to ring the doorbell that `answer` is for. */
  readonly reasons?: number;
  answer?(reasons: number): void;
  /** There is a new container, whose number in the kernel is `number`. */
  create?(number: number, spec: ContainerSpec): void | Promise<void>;
  /**
   * Before the main program of a container starts. This happens again when the same
   * container starts again, with settings that can be different.
   */
  start?(number: number, spec: ContainerSpec): void | Promise<void>;
  /** Something more is mounted while the container runs, or not any more. */
  mount?(id: string, mount: Mount): void | Promise<void>;
  unmount?(id: string, mount: Mount): void;
  /** Changes a program that starts in the container with this ID, such as its variables. */
  prepare?(program: Program, id: string): Program;
  /** The main program has ended or could not start, and nothing else runs. It can start again. */
  end?(number: number, id: string): void;
  /** The container is gone. Its number can belong to another one from now on. */
  remove?(number: number, id: string): void;
  /**
   * What this part knows besides what is in the kernel, for a moment of the machine: plain data and
   * bytes. This has to be done at once, because nothing may happen meanwhile. See docs/saving.md.
   */
  save?(): unknown;
  /**
   * The kernel has everything from the moment of `save` again, maybe in another page. All ends of
   * connections and everything else that JavaScript had in the kernel are gone.
   */
  restore?(saved: any): void;
  /** The machine ends. */
  close?(): void;
  /**
   * What `Machine` can ask for, by name. Containers have the engine's IDs there, and
   * `numberOf` finds their numbers. Results can be promises, and bytes and streams
   * move to the other thread.
   */
  readonly methods?: Record<string, (...args: any[]) => unknown>;
}

interface Container {
  id: string;
  /** Its number in the kernel. */
  number: number;
  spec: ContainerSpec;
  /** Whether its main program is about to start, or was started and has not ended yet. */
  state: 'idle' | 'starting' | 'running';
  runs: Set<Run>;
  /** While somebody waits until none of its threads runs any more. */
  pause: PromiseWithResolvers<void> | null;
}

/** A program that the engine started, until it has ended and all of its output was read. */
interface Run {
  id: number;
  /** Its number in the kernel. */
  number: number;
  container: Container;
  pid: number;
  exit: PromiseWithResolvers<Exit>;
  /** Null while it runs. */
  result: Exit | null;
  /** Which stream to look at first, so that both get their turn. */
  nextStream: number;
  streams: { number: number; name: Output['stream']; isOpen: boolean }[];
  /** How many bytes of output were passed on. */
  passed: number;
  /** The last output chunk passed on, replayed once after a fresh-machine restore. */
  last: Output | null;
  replayLast?: boolean;
  readers: PromiseWithResolvers<Output | null>[];
  /** Input that the program had no room for yet. */
  writers: { data: Uint8Array; at: number; done: PromiseWithResolvers<void> }[];
  /** The input ends after what waits in `writers`. */
  endsInput: boolean;
  /** Why it could not start. */
  trouble?: string;
}

/** A program in a moment of the machine. */
interface SavedRun {
  id: number;
  number: number;
  container: string;
  pid: number;
  nextStream: number;
  streams: Run['streams'];
  passed: number;
  last?: Output | null;
  /** Input that it had no room for. */
  input: Uint8Array[];
  endsInput: boolean;
}

export interface SavedContainers {
  containers: Pick<Container, 'id' | 'number' | 'spec' | 'state'>[];
  runs: SavedRun[];
  results: [run: number, result: Exit][];
  nextRun: number;
  buffer: number;
  files: unknown;
}

/** What `start` and `exec` return. */
export interface Started {
  run: number;
  pid: number;
}

const OPTIONS_SIZE = 72;
const TERMINAL = 1;
const INPUT = 2;
const INIT = 4;
const NO_NEW_PRIVILEGES = 8;

/** What Docker gives every container, as `CapBnd` in `/proc/self/status` shows it. */
const USUAL_CAPABILITIES = 0xa80425fb;

/** How much output to pass on at once. */
const BUFFER_SIZE = 65_536;
/** How long the end of a program waits for the disk, in milliseconds. It can be far behind, or full. */
const PATIENCE_WITH_DISK = 2000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class Containers {
  readonly #kernel: Kernel;
  readonly #files: Files;
  readonly #parts: Part[];
  readonly #containers = new Map<string, Container>();
  readonly #runs = new Map<number, Run>();
  /** Those that are over. Somebody can still ask how they ended. */
  readonly #results = new Map<number, Exit>();
  /** Where the kernel leaves output. */
  #buffer: number;
  #nextRun = 1;
  #inputVersion = 0;

  constructor(kernel: Kernel, files: Files, parts: Part[]) {
    this.#kernel = kernel;
    this.#files = files;
    this.#parts = parts;
    this.#buffer = kernel.host.allocate(BUFFER_SIZE);
  }

  get count(): number {
    return this.#containers.size;
  }

  /** Input and EOF can reach a paused program without spending any guest CPU time. */
  get inputVersion(): number {
    return this.#inputVersion;
  }

  get ids(): string[] {
    return [...this.#containers.keys()];
  }

  get numbers(): number[] {
    return [...this.#containers.values()].map(({ number }) => number);
  }

  get specs(): { number: number; image: string }[] {
    return [...this.#containers.values()].map(({ number, spec: { image } }) => ({ number, image }));
  }

  activeRuns(): RestoredRun[] {
    return [...this.#runs.values()].map(({ id, container, pid }) => ({ run: id, container: container.id, pid }));
  }

  /** The runs that began with one of these processes. */
  runsOf(processes: ProcessState[]): number[] {
    const isOf = (run: Run) => processes.some(({ container, pid }) => container === run.container.number && pid === run.pid);
    return [...this.#runs.values()].filter(isOf).map(({ id }) => id);
  }

  /** Verifies a restored run exists (active or already exited) for `Machine.program(run, pid)`. */
  attach(id: number, pid: number): Started {
    const run = this.#runs.get(id);
    if (run) {
      if (run.pid !== pid) throw failure('failed', `Run ${id} belongs to pid ${run.pid}, not ${pid}`);
      return { run: id, pid };
    }
    if (this.#results.has(id)) return { run: id, pid };
    throw failure('failed', `There is no restored program ${id}`);
  }

  /** The kernel's number for a container. */
  numberOf(id: string): number {
    return this.#find(id).number;
  }

  #find(id: string): Container {
    const container = this.#containers.get(id);
    if (!container) throw failure('failed', `There is no container ${id}`);
    return container;
  }

  // --- Containers ---------------------------------------------------------------------

  async create(spec: ContainerSpec, archive?: Uint8Array): Promise<void> {
    try {
      await this.#add(spec, 'idle', (number) => this.#files.create(number, spec, archive));
    } catch (error) {
      await this.#files.remove(spec.id);
      throw error;
    }
  }

  async #add(
    spec: ContainerSpec,
    state: Container['state'],
    prepareFiles: (number: number) => void | Promise<void>,
  ): Promise<Container> {
    const number = this.#newNumber();
    try {
      for (const part of this.#parts) await part.create?.(number, spec);
      await prepareFiles(number);
    } catch (error) {
      this.#forgetContainer(number, spec.id);
      throw error;
    }
    const container: Container = { id: spec.id, number, spec, state, runs: new Set(), pause: null };
    this.#containers.set(spec.id, container);
    return container;
  }

  /**
   * The kernel has room for 64 containers. If that is not enough, it forgets one that does not run,
   * and `start` opens it again, as after a restart of the machine.
   */
  #newNumber(): number {
    const { host } = this.#kernel;
    let number = host.create_container();
    if (number === -EAGAIN) {
      const isIdle = ({ id, state, runs }: Container) => state === 'idle' && !runs.size && this.#files.canOpen(id);
      const idle = this.#containers.values().find(isIdle);
      if (!idle) throw failure('failed', `No more than ${this.#containers.size} containers can run at the same time`);
      this.#forgetContainer(idle.number, idle.id);
      number = host.create_container();
    }
    return this.#kernel.check(number, 'A new container');
  }

  #forgetContainer(number: number, id: string): void {
    for (const part of this.#parts) part.remove?.(number, id);
    this.#kernel.check(this.#kernel.host.remove_container(number), `Container ${id}`);
    this.#containers.delete(id);
    this.#files.close(id);
  }

  async start(spec: ContainerSpec): Promise<Started> {
    // After a restart, only the engine and the disk still know the containers from before.
    const container =
      this.#containers.get(spec.id) ?? (await this.#add(spec, 'starting', (number) => this.#files.open(number, spec)));
    const { host } = this.#kernel;
    container.spec = spec;
    container.state = 'starting';
    const domain = encoder.encode(spec.domainname).length;
    this.#kernel.withBytes(spec.hostname + spec.domainname, (address, length) =>
      this.#kernel.check(host.set_names(container.number, address, length - domain, domain), 'The host name'));
    try {
      await this.#files.start(container.number, spec);
      for (const part of this.#parts) await part.start?.(container.number, spec);
      this.#kernel.check(host.set_read_only(container.number, spec.readOnly ? 1 : 0), 'The files of the container');
      const started = this.#run(container, spec.program);
      container.state = 'running';
      return started;
    } catch (error) {
      this.#end(container);
      throw error;
    }
  }

  /** Mounts something more. Programs that run see it from now on. The next `start` says itself what to mount. */
  async mount(id: string, mount: Mount): Promise<void> {
    const number = this.#runningNumber(id);
    await this.#files.addMount(id, mount, number);
    if (number !== null) for (const part of this.#parts) await part.mount?.(id, mount);
  }

  /** Takes away what is mounted at a place. Files that are open there stay usable. */
  async unmount(id: string, target: string): Promise<void> {
    const number = this.#runningNumber(id);
    const mount = await this.#files.removeMount(id, target, number);
    if (number !== null) for (const part of this.#parts) part.unmount?.(id, mount);
  }

  /** The kernel's number for a container, or null if nothing runs in it. */
  #runningNumber(id: string): number | null {
    const container = this.#containers.get(id);
    return !container || container.state === 'idle' ? null : container.number;
  }

  /** Nothing runs in a container any more. */
  #end(container: Container): void {
    container.state = 'idle';
    for (const part of this.#parts) part.end?.(container.number, container.id);
    this.#files.end(container.number, container.spec);
  }

  async exec(id: string, program: Program): Promise<Started> {
    return this.#run(this.#find(id), program);
  }

  async remove(id: string): Promise<void> {
    const container = this.#containers.get(id);
    if (container) {
      for (const run of container.runs) {
        this.#lookAt(run);
        this.#close(run);
      }
      this.#forgetContainer(container.number, id);
    }
    // Even if the machine does not know it any more, it can have files.
    await this.#files.remove(id);
  }

  /** Resolves when none of its threads runs any more. */
  pause(id: string): Promise<void> {
    const container = this.#find(id);
    container.pause ??= Promise.withResolvers();
    const { promise } = container.pause;
    this.#kernel.host.pause(container.number);
    this.lookAtPauses();
    return promise;
  }

  unpause(id: string): void {
    const container = this.#find(id);
    this.#kernel.host.go_on(container.number);
    container.pause?.resolve();
    container.pause = null;
  }

  lookAtPauses(): void {
    for (const container of this.#containers.values()) {
      if (!container.pause || !this.#kernel.host.is_paused(container.number)) continue;
      container.pause.resolve();
      container.pause = null;
    }
  }

  /**
   * Gives a volume that does not exist yet, or a container that has not run yet, the files that
   * another one has now. This can take some time, so the machine can be saved and go back in
   * between. `together` is for what has to happen without that.
   */
  async copyFiles(from: Place, to: Place, together: <T>(act: () => T | Promise<T>) => T | Promise<T>): Promise<void> {
    const container = 'container' in to ? this.#containers.get(to.container) : undefined;
    if (container) {
      const isUsed = container.state !== 'idle' || container.runs.size > 0;
      if (isUsed) throw failure('failed', `Something runs in the container ${container.id}`);
      await together(() => this.#forgetContainer(container.number, container.id));
    }
    await this.#files.copyFiles(from, to, container !== undefined);
    if (container) {
      const { spec } = container;
      await together(() => this.#add(spec, 'idle', (number) => this.#files.open(number, spec)));
    }
  }

  sealVolume(name: string, key: Uint8Array | null): Promise<void> {
    return this.#files.sealVolume(name, key);
  }

  rescueVolume(from: string, to: string): Promise<Rescued> {
    return this.#files.rescueVolume(from, to);
  }

  storedVolumes(): Promise<string[]> {
    return this.#files.storedVolumes();
  }

  async rescueContainer(id: string): Promise<Rescued> {
    if (this.#containers.has(id)) throw failure('failed', `The files of the container ${id} are in use, so they are not damaged`);
    return this.#files.rescueContainer(id);
  }

  async removeVolume(name: string): Promise<void> {
    await this.#files.removeVolume(name);
  }

  openView(place: Place, isBare: boolean): Promise<number> {
    return this.#files.openView(place, isBare);
  }

  readFile(id: string, path: string): Uint8Array | null {
    return this.#files.readFile(this.#find(id).number, path);
  }

  addFiles(id: string, files: [path: string, file: NewFile][]): void {
    const { number } = this.#find(id);
    for (const [path, file] of files) this.#files.createFile(number, path, file);
  }

  // --- Moments of the machine ------------------------------------------------------------

  save(): SavedContainers {
    return {
      containers: [...this.#containers.values()].map(({ id, number, spec, state }) => ({ id, number, spec, state })),
      runs: [...this.#runs.values()].map(({ id, number, container, pid, nextStream, streams, passed, last, writers, endsInput }) => ({
        id,
        number,
        container: container.id,
        pid,
        nextStream,
        streams: streams.map((stream) => ({ ...stream })),
        passed,
        last: last ? { ...last, data: last.data.slice() } : null,
        input: writers.map(({ data, at }) => data.slice(at)),
        endsInput,
      })),
      results: [...this.#results],
      nextRun: this.#nextRun,
      buffer: this.#buffer,
      files: this.#files.save?.(),
    };
  }

  /** The numbers in the kernel that stood for another container then, or for none. */
  numbersWithout({ containers }: SavedContainers): number[] {
    const then = new Map(containers.map(({ number, id }) => [number, id]));
    return [...this.#containers.values()].filter(({ number, id }) => then.get(number) !== id).map(({ number }) => number);
  }

  restore({ containers, runs, results, nextRun, buffer, files }: SavedContainers, keepsHandles = true): void {
    this.#files.restore?.(files);
    this.#buffer = buffer;
    for (const { pause } of this.#containers.values()) pause?.resolve();
    this.#containers.clear();
    for (const saved of containers) this.#containers.set(saved.id, { ...saved, runs: new Set(), pause: null });
    this.#results.clear();
    for (const [id, result] of results) this.#results.set(id, result);
    const before = new Map(this.#runs);
    this.#runs.clear();
    for (const { container: name, input, streams, last = null, ...saved } of runs) {
      const container = this.#containers.get(name)!;
      const old = keepsHandles ? before.get(saved.id) : undefined;
      if (old) before.delete(saved.id);
      for (const { done } of old?.writers ?? []) done.resolve();
      const run: Run = {
        ...saved,
        container,
        streams: streams.map((stream) => ({ ...stream })),
        // Whoever waits for the end of the program goes on waiting.
        exit: old && !old.result ? old.exit : Promise.withResolvers(),
        result: null,
        last: last ? { ...last, data: last.data.slice() } : null,
        replayLast: !keepsHandles && last !== null,
        readers: old?.readers ?? [],
        writers: input.map((data) => ({ data, at: 0, done: Promise.withResolvers() })),
      };
      this.#runs.set(run.id, run);
      container.runs.add(run);
    }
    for (const run of before.values()) {
      const result = this.#results.get(run.id);
      if (result) run.exit.resolve(result);
      else run.exit.reject(failure('failed', 'The machine went back to a moment before this program started'));
      run.exit.promise.catch(() => {}); // Maybe nobody waits for it.
      stopWaiting(run);
    }
    this.#nextRun = Math.max(this.#nextRun, nextRun);
  }

  // --- Starting programs -----------------------------------------------------------------

  #run(container: Container, asked: Program): Started {
    const { host } = this.#kernel;
    const program = this.#parts.reduce((program, part) => part.prepare?.(program, container.id) ?? program, asked);
    const read = (path: string) => decoder.decode(this.#files.readFile(container.number, path) ?? new Uint8Array());
    let user;
    try {
      user = findUser(program.user, read('/etc/passwd'), read('/etc/group'), program.groups);
    } catch (error) {
      throw failure('failed', (error as Error).message);
    }
    const env = program.env.some((entry) => entry.startsWith('HOME=')) ? program.env : [...program.env, `HOME=${user.home}`];
    const directory = program.workingDir || '/';
    this.#files.createDirectory(container.number, directory);
    const { terminal, input } = program;
    const block = new Block(OPTIONS_SIZE);
    block.set32(0, container.number);
    const { init, noNewPrivileges, capabilities = USUAL_CAPABILITIES } = container.spec;
    let flags = 0;
    if (terminal) flags |= TERMINAL;
    if (input) flags |= INPUT;
    if (init) flags |= INIT; // Only counts for the main program.
    if (noNewPrivileges) flags |= NO_NEW_PRIVILEGES;
    block.set32(4, flags);
    block.setTexts(8, program.args);
    block.setTexts(16, env);
    block.setText(24, directory);
    block.set32(32, user.uid);
    block.set32(36, user.gid);
    block.setNumbers(40, user.groups);
    block.set16(48, terminal?.height ?? 0);
    block.set16(50, terminal?.width ?? 0);
    const ulimits = container.spec.ulimits ?? [];
    block.setBytes(52, encodeUlimits(ulimits), ulimits.length);
    block.set32(60, container.spec.lastPid ?? 0); // Only counts for the main program.
    block.set64(64, capabilities);
    const number = this.#kernel.with(block.size, (address) => {
      this.#kernel.bytes(address, block.size).set(block.build(address));
      return host.start(address, OPTIONS_SIZE);
    });
    if (number < 0) throw startError(program.args[0], new KernelError(-number, 'start'));
    const pid = host.run_pid(number);
    const run: Run = {
      // The kernel uses its numbers again, and somebody may still ask for this one.
      id: this.#nextRun++,
      number,
      container,
      pid,
      exit: Promise.withResolvers(),
      result: null,
      nextStream: 0,
      streams: [
        { number: 1, name: 'stdout', isOpen: true },
        ...(terminal ? [] : [{ number: 2, name: 'stderr' as const, isOpen: true }]),
      ],
      passed: 0,
      last: null,
      readers: [],
      writers: [],
      endsInput: false,
    };
    container.runs.add(run);
    this.#runs.set(run.id, run);
    return { run: run.id, pid };
  }

  // --- Programs that run ------------------------------------------------------------------

  /** Something has changed: output, room for input, or a program that has ended. */
  look(): void {
    for (const container of this.#containers.values()) {
      for (const run of container.runs) this.#lookAt(run);
      if (container.state === 'running' && this.#kernel.host.container_status(container.number) >= 0) this.#end(container);
    }
  }

  #lookAt(run: Run): void {
    if (run.writers.length) this.#passInput(run);
    while (run.readers.length) {
      const output = this.#read(run);
      if (output === undefined) break;
      // At the end of the output, all of them have their answer already.
      run.readers.shift()?.resolve(output);
    }
    if (run.result) return;
    const status = this.#kernel.host.run_status(run.number);
    if (status < 0) return;
    const memoryLimit = run.pid === 1 && this.#kernel.host.container_oom_killed(run.container.number) > 0;
    run.result = { code: exitCode(status), outOfMemory: memoryLimit, memoryLimit };
    run.exit.resolve(run.result);
    for (const { done } of run.writers.splice(0)) done.resolve();
    this.#closeIfOver(run);
  }

  /** Why a program has ended before it could do anything. It could not say so itself, so this is the end of its output. */
  explain({ container: number, pid }: { container: number; pid: number }, trouble: string): void {
    for (const container of this.#containers.values()) {
      if (container.number !== number) continue;
      for (const run of container.runs) if (run.pid === pid) run.trouble = trouble;
    }
  }

  /** The next piece of output, null if there will be none, or undefined if there is none now. */
  #read(run: Run): Output | null | undefined {
    const { length } = run.streams;
    for (let index = 0; index < length; index++) {
      const stream = run.streams[(run.nextStream + index) % length];
      if (!stream.isOpen) continue;
      const count = this.#kernel.host.read_output(run.number, stream.number, this.#buffer, BUFFER_SIZE);
      if (count > 0) {
        run.nextStream = (run.nextStream + index + 1) % length;
        const at = run.passed;
        run.passed += count;
        const chunk: Output = { stream: stream.name, data: this.#kernel.bytes(this.#buffer, count).slice(), at };
        run.last = { stream: stream.name, data: chunk.data.slice(), at };
        return chunk;
      }
      if (count < 0) stream.isOpen = false;
    }
    if (run.streams.some(({ isOpen }) => isOpen)) return undefined;
    if (run.trouble !== undefined) {
      const { name } = run.streams.at(-1)!;
      const hasTerminal = run.streams.length === 1;
      const data = new TextEncoder().encode(`${run.trouble}${hasTerminal ? '\r\n' : '\n'}`);
      run.trouble = undefined;
      const at = run.passed;
      run.passed += data.length;
      const chunk: Output = { stream: name, data, at };
      run.last = { stream: name, data: data.slice(), at };
      return chunk;
    }
    this.#closeIfOver(run);
    return null;
  }

  output(id: number): Promise<Output | null> | Output | null {
    const run = this.#runs.get(id);
    if (!run) return null;
    if (run.replayLast && run.last) {
      run.replayLast = false;
      return { ...run.last, data: run.last.data.slice() };
    }
    if (!run.readers.length) {
      const output = this.#read(run);
      if (output !== undefined) return output;
    }
    const reader = Promise.withResolvers<Output | null>();
    run.readers.push(reader);
    return reader.promise;
  }

  input(id: number, data: Uint8Array): Promise<void> | void {
    const run = this.#runs.get(id);
    if (!run || run.result || run.endsInput || !data.length) return;
    const done = Promise.withResolvers<void>();
    this.#inputVersion++;
    run.writers.push({ data, at: 0, done });
    this.#passInput(run);
    return run.writers.length ? done.promise : undefined;
  }

  #passInput(run: Run): void {
    const { host } = this.#kernel;
    while (run.writers.length) {
      const writer = run.writers[0];
      const part = writer.data.subarray(writer.at, writer.at + BUFFER_SIZE);
      this.#kernel.bytes(this.#buffer, part.length).set(part);
      const count = host.write_input(run.number, this.#buffer, part.length);
      if (count === 0) return; // The doorbell rings when there is room.
      writer.at += count;
      // An error means that nobody reads any more. Then the rest is thrown away.
      if (count < 0 || writer.at === writer.data.length) {
        run.writers.shift();
        writer.done.resolve();
      }
    }
    if (run.endsInput) host.end_input(run.number);
  }

  endInput(id: number): void {
    const run = this.#runs.get(id);
    if (!run || run.result || run.endsInput) return;
    this.#inputVersion++;
    run.endsInput = true;
    this.#passInput(run);
  }

  signal(id: number, signal: number): void {
    const run = this.#runs.get(id);
    if (run && !run.result) this.#kernel.host.signal(run.number, signal);
  }

  kill(id: string, pid: number, signal: number): boolean {
    return this.#kernel.host.kill(this.#find(id).number, pid, signal) !== 0;
  }

  resize(id: number, { width, height }: TerminalSize): void {
    const run = this.#runs.get(id);
    if (run && !run.result) this.#kernel.host.resize(run.number, height, width);
  }

  /** Whoever hears that a program has ended may close the page. So its files are with the browser by then. */
  async exit(id: number): Promise<Exit> {
    const exit = this.#results.get(id) ?? this.#runs.get(id)?.exit.promise;
    if (!exit) throw failure('failed', 'This program is gone');
    const result = await exit;
    const { promise: isLate, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, PATIENCE_WITH_DISK);
    // An error of the disk comes back when a program calls `fsync`.
    await Promise.race([this.#files.writeOut().catch(() => {}), isLate]);
    clearTimeout(timer);
    return result;
  }

  /** The engine has stopped reading, even if a child still has the pipe open. */
  release(id: number): void {
    const run = this.#runs.get(id);
    if (run?.result) this.#close(run);
  }

  /** The kernel can forget a run once it has ended and all output was read. */
  #closeIfOver(run: Run): void {
    if (!run.result || run.streams.some(({ isOpen }) => isOpen)) return;
    this.#close(run);
  }

  #close(run: Run): void {
    // Reading its last output can close it while somebody else is looking at it.
    if (!this.#runs.delete(run.id)) return;
    this.#kernel.host.close_run(run.number);
    if (run.result) this.#results.set(run.id, run.result);
    run.container.runs.delete(run);
    stopWaiting(run);
  }
}

/** For those who wait to read or write. */
function stopWaiting(run: Run): void {
  for (const reader of run.readers.splice(0)) reader.resolve(null);
  for (const { done } of run.writers.splice(0)) done.resolve();
}

/** The engine knows these errors by their `kind`. */
export function failure(kind: RuntimeError['kind'], message: string): Error {
  return Object.assign(new Error(message), { name: 'RuntimeError', kind });
}

/**
 * Says why a program did not start, in the words of Docker. If the program is there, and cannot run
 * for another reason, the kernel lets it start and say so itself.
 */
function startError(program: string, error: KernelError): Error {
  const name = JSON.stringify(program);
  switch (error.number) {
    case ENOENT:
      return failure('programNotFound', program.includes('/')
        ? `exec: ${name}: stat ${program}: no such file or directory`
        : `exec: ${name}: executable file not found in $PATH`);
    case EACCES:
      return failure('cannotRun', `exec: ${name}: permission denied`);
    default:
      return failure('failed', `exec: ${name}: ${error.message.replace(/^start: /, '')}`);
  }
}

/** Builds a structure with texts and lists behind it, for one place in memory. */
class Block {
  readonly #parts: Uint8Array[] = [];
  /** Where an address has to be, and where in the block it points. */
  readonly #addresses: { at: number; to: number }[] = [];
  size: number;

  constructor(size: number) {
    this.size = 0;
    this.#add(new Uint8Array(size));
  }

  #add(bytes: Uint8Array): number {
    const at = this.size;
    // Everything begins at a multiple of 8.
    const padded = new Uint8Array(Math.ceil(bytes.length / 8) * 8);
    padded.set(bytes);
    this.#parts.push(padded);
    this.size += padded.length;
    return at;
  }

  get #view(): DataView {
    return new DataView(this.#parts[0].buffer);
  }

  set16(at: number, value: number): void {
    this.#view.setUint16(at, value, true);
  }

  set32(at: number, value: number): void {
    this.#view.setUint32(at, value, true);
  }

  set64(at: number, value: number): void {
    this.#view.setBigUint64(at, BigInt(value), true);
  }

  setText(at: number, text: string): void {
    const bytes = encoder.encode(text);
    this.#addresses.push({ at, to: this.#add(bytes) });
    this.set32(at + 4, bytes.length);
  }

  setTexts(at: number, texts: string[]): void {
    const encoded = texts.map((text) => encoder.encode(text));
    const list = this.#add(new Uint8Array(8 * texts.length));
    this.#addresses.push({ at, to: list });
    this.set32(at + 4, texts.length);
    const view = new DataView(this.#parts.at(-1)!.buffer);
    encoded.forEach((bytes, index) => {
      view.setUint32(8 * index + 4, bytes.length, true);
      this.#addresses.push({ at: list + 8 * index, to: this.#add(bytes) });
    });
  }

  setNumbers(at: number, numbers: number[]): void {
    this.setBytes(at, new Uint8Array(Uint32Array.from(numbers).buffer), numbers.length);
  }

  /** The bytes of a list with `count` entries. */
  setBytes(at: number, bytes: Uint8Array, count: number): void {
    this.#addresses.push({ at, to: this.#add(bytes) });
    this.set32(at + 4, count);
  }

  /** The bytes, if they are going to be at this address. */
  build(address: number): Uint8Array {
    const bytes = new Uint8Array(this.size);
    let at = 0;
    for (const part of this.#parts) {
      bytes.set(part, at);
      at += part.length;
    }
    const view = new DataView(bytes.buffer);
    for (const { at, to } of this.#addresses) view.setUint32(at, address + to, true);
    return bytes;
  }
}
