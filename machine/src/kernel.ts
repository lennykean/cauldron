// The kernel, as JavaScript sees it. docs/machine.md describes the interface,
// under "Host interface". The names here are the ones of the exports, without
// `host.` in front.

import { platform } from '#platform';
import type { Platform, WasmFile } from './platform.ts';

/** Reasons to ring the doorbell. */
export const OUTPUT = 1;
export const WORKERS = 2;
export const ENDED = 4;
export const NETWORK = 8;
export const DISK = 16;
export const PAUSED = 32;
/** `work` has something to do earlier than it said. */
export const TIME = 64;
/** Somebody wants to know how much memory processes use, see `next_count`. */
export const MEMORY = 128;

/** What a worker does after its program stopped, as `stopped` returns it. */
export const FREE = 0;
export const LEAVE = 1;
export const REPORT = 2;
export const PROGRAM = 3;
export const HELD = 4;

/** What the kernel exports for JavaScript. All numbers are 32 bits, except times. */
export interface Host {
  boot(): number;
  doorbell(): number;
  answer(): number;
  work(): number;
  /** How much memory programs are told that there is. */
  set_memory(megabytes: number): void;
  set_machine_limits(cpus: number, megabytes: number): number;
  clear_machine_limits(): void;
  restore_machine_limits(cpus: number, megabytes: number): number;
  begin_machine_memory_refresh(): void;
  refresh_machine_memory(): void;
  allocate(size: number): number;
  release(address: number, size: number): void;

  create_container(): number;
  set_names(container: number, text: number, hostLength: number, domainLength: number): number;
  mount_memory(
    container: number, path: number, length: number, permissions: number, owner: number, group: number,
    flags?: number, size?: number,
  ): number;
  mount_devices(container: number, sharedSize: number): number;
  set_setting(container: number, text: number, pathLength: number, valueLength: number): number;
  protect(container: number): number;
  set_read_only(container: number, isReadOnly: number): number;
  set_limit(container: number, which: number, value: number): number;
  check_memory_limit(container: number): number;
  has_memory_limit(container: number): number;
  note_fork_memory(own: number): void;
  note_memory_growth(container: number, bytes: number): void;
  take_growth_check(): number;
  container_oom_killed(container: number): number;
  next_count(): number;
  counted(process: number, numbers: number): void;
  shared_ranges(container: number, to: number, limit: number, kind: number): number;
  counted_shared(container: number, bytes: number, files: number, memoryFiles: number): number;
  create_file(
    container: number, text: number, pathLength: number, targetLength: number, kind: number,
    permissions: number, owner: number, group: number, time: number,
  ): number;
  append_file(file: number, address: number, length: number): number;
  finish_file(file: number, permissions: number, owner: number, group: number, time: number): number;
  open_file(container: number, path: number, length: number): number;
  read_file(file: number, position: number, address: number, length: number): number;
  close_file(file: number): void;
  /** Fills in four 64-bit numbers that say which file this is, and which version of it. */
  identify_file(file: number, to: number): number;
  container_status(container: number): number;
  remove_container(container: number): number;

  start(options: number, size: number): number;
  run_pid(run: number): number;
  run_status(run: number): number;
  write_input(run: number, address: number, length: number): number;
  end_input(run: number): number;
  read_output(run: number, stream: number, address: number, length: number): number;
  resize(run: number, rows: number, columns: number): number;
  signal(run: number, signal: number): number;
  kill(container: number, pid: number, signal: number): number;
  close_run(run: number): number;

  next_start(to: number): number;
  next_stop(): number;
  start_failed(thread: number, pass: number): void;
  is_ending(thread: number, pass: number): number;
  set_patience(milliseconds: number): void;
  ask_to_leave(thread: number, pass: number, milliseconds: number): void;
  attach(thread: number, pass: number, stack: number): void;
  fork_copied(isComplete: number): number;
  run(): void;
  stopped(signal: number): number;
  is_inside(): number;
  take_start(to: number): number;
  hand_over(): void;
  stack_pointer(): number;
  set_stack_pointer(address: number): void;
  set_page_table(address: number): void;

  pause(container: number): number;
  is_paused(container: number): number;
  go_on(container: number): number;
  list(what: number, to: number, limit: number): number;

  // What runs. See processes.ts.
  processes(container: number, to: number, limit: number, news: number): number;
  arguments(container: number, pid: number, to: number, limit: number): number;
  usage(container: number, to: number): number;
  watch_processes(isOn: number): void;

  // Saving and setting back. moments.ts uses these.
  save_memories(): number;
  wait_for_memories(): void;
  memory_parts(to: number, limit: number): number;
  leave_all(): void;
  last_pass(): number;
  restart(lastPass: number): void;

  // Gossamer. Its numbers stand for ends of connections that belong to JavaScript.
  gossamer_details(): number;
  gossamer_next(): number;
  gossamer_answer(number: number, error: number): number;
  gossamer_peek(number: number): number;
  gossamer_take(number: number, length: number): void;
  gossamer_room(number: number): number;
  gossamer_packet(length: number): number;
  gossamer_send(number: number): void;
  gossamer_end(number: number): void;
  gossamer_close(number: number, abort: number): void;
  gossamer_deliver(container: number, isPing: number): number;
  gossamer_through(number: number, carrier: number): void;
  gossamer_packets_through(container: number, carrier: number): void;
  gossamer_missed(): number;
  gossamer_fail(container: number, error: number): void;
  gossamer_connect(container: number, port: number, loopback: number): number;
  gossamer_listen(
    container: number, path: number, length: number, permissions: number, owner: number, group: number,
  ): number;
  gossamer_listen_on(container: number, port: number): number;
  gossamer_remove_file(container: number, path: number, length: number): number;
  gossamer_join(
    container: number, network: number, address: number, prefixLength: number, gateway: number,
    macStart: number, macEnd: number,
  ): number;
  gossamer_leave(container: number, network: number): number;
  gossamer_share(container: number, other: number): number;
  gossamer_ports(container: number, to: number, limit: number): number;
  gossamer_share_loopback(container: number, isOn: number): number;
  gossamer_traffic(container: number, network: number): number;
  gossamer_watch(isOn: number): void;
  gossamer_connections(to: number, limit: number): number;
  gossamer_restored(): void;

  // The disk.
  prepare_disk(size: number, unwritten: number, to: number): number;
  expect_files(): void;
  mount_files(
    container: number, files: number, text: number, pathLength: number, partLength: number, originLength: number,
    flags: number,
  ): number;
  release_files(files: number): number;
  mount_file(container: number, text: number, pathLength: number, originLength: number, length: number): number;
  unmount(container: number, path: number, length: number): number;
  unmount_all(container: number): number;
  prepare_layer(container: number): number;
  find_files(container: number, path: number, length: number, to: number): number;
  find_part(files: number, path: number, length: number, to: number): number;
  create_directory(container: number, path: number, length: number): number;
  drop_clean_pages(): void;
  count_disk(to: number): void;
  prepare_files(to: number): number;

  /** Numbers for tests. */
  count(to: number): void;
}

/** What it exports for the disk worker, with `disk.` in front. */
export interface DiskExports {
  serve(received: number): void;
  /** Ends `serve`, although no message has arrived. */
  come_back(): void;
  work(): number;
  open_container(ids: number, idLength: number, imageLength: number, inMemory: number): number;
  open_volume(name: number, length: number, stays: number): number;
  open_image(id: number, length: number): number;
  write_out(): number;
  rescue(text: number, nameLength: number, imageLength: number, report: number, names: number, room: number): number;
  fill(to: number, toNode: bigint, from: number, fromNode: bigint): number;
  forget(name: number, length: number, defer: number): number;
  sync(): number;
  sync_staying(): number;
  /** In blocks of 4 KB: the size of the disk, what is on it besides open files, and what the browser would still take. */
  set_space(limit: number, others: number, room: number): void;
  /** For what somebody else has written or, if it is negative, deleted. */
  add_others(blocks: number): void;
  used_space(): number;
  /** By the number of a data store. -1 if it is not one of an open container or volume. */
  used_blocks(store: number): number;
  open_again(): number;
}

/** What it exports for the files worker, with `files.` in front. */
export interface FileExports {
  open(files: number): number;
  close(view: number): void;
  close_all(): void;
  mount(view: number, files: number, text: number, pathLength: number, partLength: number, flags: number): number;
  mount_file(view: number, text: number, pathLength: number, length: number): number;
  explain(view: number, to: number, length: number): number;
  next(view: number, to: number, length: number): number;
  take(view: number, from: number, length: number): number;
  finish(view: number): number;
  stat(view: number, path: number, length: number): number;
  list(view: number, path: number, length: number): number;
  read(view: number, text: number, pathLength: number, nameLength: number): number;
  changes(view: number): number;
  follow(view: number): number;
  changed(view: number): number;
  follow_entries(view: number): number;
  changed_entries(view: number): number;
  read_layer(view: number): number;
  size(view: number): number;
  unpack(view: number, path: number, length: number, keepKind: number, rollback: number): number;
  replace(view: number, path: number, length: number, owner: number, group: number): number;
  includes_mount(view: number, path: number, length: number): number;
  compare(view: number, target: number, text: number, fromLength: number, toLength: number, moving: number): number;
  rename(view: number, text: number, fromLength: number, toLength: number, how: number): number;
  remove(view: number, path: number, length: number): number;
}

/** What the kernel needs from JavaScript. */
export interface HostImports {
  now(clock: number): number;
  random(address: number, length: number): void;
  panic(address: number, length: number): void;
  run_handler(...details: number[]): void;
  /** Copies the memory of the program that this worker runs, see docs/saving.md. */
  save_memory(): void;
  /** Only called on the kernel thread. Sets a check-in flag in the shared memory of a container. */
  set_flag(container: number, slot: number, value: number): void;
  /** Only called on the disk worker. Uses a store. Returns a number of bytes, or minus an error. */
  disk(what: number, store: number, position: number, address: number, length: number): number;
  /** For looking into the kernel. See "Finding mistakes" in kernel/README.md. */
  print(address: number, length: number): void;
}

/** The memories that an instance of the kernel uses. */
export interface Memories {
  kernel: WebAssembly.Memory;
  program: WebAssembly.Memory;
  /** The one of the program's container. The kernel thread passes an empty memory. */
  shared: WebAssembly.Memory;
}

/** The sizes that the modules ask for, in pages of 64 KB. */
export const PAGE = 65536;
const KERNEL_PAGES = 64;
/** Everything below the shared window. The most that a program in wasm can have. */
export const MAX_PROCESS_PAGES = 49_152;
/**
 * The memory of an emulated program is only larger than that if it goes on behind the shared window, see docs/machine.md.
 * The last 64 KB never exist, so that there is an address that always traps.
 */
const MAX_EMULATED_PAGES = 65_535;
/**
 * The same emulator for different places in the memory of a process. Programs are below it, and end before `most`,
 * so that there is room for the heap and the libraries. A process gets the first one that is right, and its memory
 * begins with everything up to there. Chromium on Linux gives a page 16 GB for all of them. The last two are for
 * programs that cannot be moved and reach far up. See "A process's memory" in docs/machine.md, and PLACES in
 * cpu/build.mjs.
 */
export const EMULATORS: readonly { file: WasmFile; base: number; most?: number }[] = [
  { file: 'emulator-96m', base: 0x0600_0000, most: 0x0300_0000 },
  { file: 'emulator', base: 0x0e00_0000 },
  { file: 'emulator-1g', base: 0x3e00_0000 },
  { file: 'emulator-3g', base: 0xbe00_0000 },
];
/** The emulator for a new program, by where that ends. If it reaches up into all of them, the last one says so. */
export function emulatorFor(programEnd: number): number {
  const index = EMULATORS.findIndex(({ base, most = base }) => programEnd <= most);
  return index < 0 ? EMULATORS.length - 1 : index;
}
/** So much from its beginning on belongs to an emulator, with the stack of the main thread. */
const EMULATOR_SIZE = 0x0200_0000;
/** The memory that a process has at first, in bytes, if it runs in this emulator. */
export const sizeFor = (emulator: number): number => EMULATORS[emulator].base + EMULATOR_SIZE;
/** The same in pages, for small programs. */
const EMULATED_PAGES = sizeFor(0) / PAGE;
/** Where programs in the emulator see the memory of their container. */
export const SHARED_START = 0xc000_0000;
/** The processor of a program, as in its file. */
export const X86_64 = 62;

const createMemory = (initial: number, maximum: number): WebAssembly.Memory =>
  new WebAssembly.Memory({ initial, maximum, shared: true });

export const createKernelMemory = (): WebAssembly.Memory => createMemory(KERNEL_PAGES, 65_536);
/** Every container has one. No program ever gets that of another container. */
export const createSharedMemory = (): WebAssembly.Memory => createMemory(1, 16_384);
/** `isEmulated` says what kind of program is going to run there. */
export const createProcessMemory = (isEmulated: boolean): WebAssembly.Memory =>
  isEmulated ? createMemory(EMULATED_PAGES, MAX_EMULATED_PAGES) : createMemory(1, MAX_PROCESS_PAGES);
/** Does the program have memory of its own behind the shared window? */
export const hasMemoryBehind = (memory: WebAssembly.Memory): boolean => memory.buffer.byteLength > SHARED_START;

/** An error that the kernel returned, with Linux's number for it. */
export class KernelError extends Error {
  readonly number: number;

  constructor(number: number, what: string) {
    super(`${what}: ${ERRORS[number] ?? `error ${number}`}`);
    this.name = 'KernelError';
    this.number = number;
  }
}

/** The errors that the host meets when it creates files or starts programs. */
const ERRORS: Record<number, string> = {
  1: 'operation not permitted',
  2: 'no such file or directory',
  7: 'argument list too long',
  8: 'exec format error',
  11: 'resource temporarily unavailable',
  12: 'out of memory',
  13: 'permission denied',
  16: 'device or resource busy',
  17: 'file exists',
  18: 'invalid cross-device link',
  20: 'not a directory',
  21: 'is a directory',
  22: 'invalid argument',
  23: 'too many open files in system',
  28: 'no space left on device',
  30: 'read-only file system',
  36: 'file name too long',
  38: 'function not implemented',
  40: 'too many levels of symbolic links',
  116: 'stale file handle',
  117: 'structure needs cleaning',
};

export const ENOENT = 2;
export const EAGAIN = 11;
export const EACCES = 13;
export const EBUSY = 16;
export const EEXIST = 17;
export const EXDEV = 18;
export const ENOTDIR = 20;
export const EROFS = 30;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One instance of the kernel. */
export class Kernel {
  readonly memory: WebAssembly.Memory;
  readonly host: Host;
  /** Only for the disk worker. */
  readonly disk: DiskExports;
  /** Only for the files worker. */
  readonly files: FileExports;
  /** All exports by their full names, such as `linux_1.call`. */
  readonly exports: WebAssembly.Exports;

  constructor(module: WebAssembly.Module, { kernel, program, shared }: Memories, imports: HostImports) {
    this.memory = kernel;
    // In Node, a thread never hears of it when a memory grows just while the thread receives it. See
    // "A memory that has just grown" in docs/machine.md. In a browser, this would cost a lot for each program.
    if (platform.name === 'node') for (const memory of [kernel, program, shared]) memory.grow(0);
    const instance = new WebAssembly.Instance(module, {
      env: { memory: kernel },
      program: { memory: program },
      shared: { memory: shared },
      host: { ...imports },
    });
    this.exports = instance.exports;
    this.host = this.imports('host') as unknown as Host;
    this.disk = this.imports('disk') as unknown as DiskExports;
    this.files = this.imports('files') as unknown as FileExports;
  }

  /** The exports that begin with `name.`, for example as the imports of a program. */
  imports(name: string): Record<string, WebAssembly.ExportValue> {
    const found: Record<string, WebAssembly.ExportValue> = {};
    for (const [key, value] of Object.entries(this.exports)) {
      if (key.startsWith(`${name}.`)) found[key.slice(name.length + 1)] = value;
    }
    return found;
  }

  /**
   * A view of the kernel's memory. Do not keep it: when the memory grows, older
   * views do not see the new part.
   */
  bytes(address: number, length: number): Uint8Array {
    return new Uint8Array(this.memory.buffer, address >>> 0, length);
  }

  view(address: number, length: number): DataView {
    return new DataView(this.memory.buffer, address >>> 0, length);
  }

  /** Browsers do not decode text in shared memory, so this copies it first. */
  text(address: number, length: number): string {
    return decoder.decode(this.bytes(address, length).slice());
  }

  /** Memory in the kernel for as long as `use` runs. */
  with<T>(size: number, use: (address: number) => T): T {
    // Wasm hands out signed numbers, so addresses above 2 GB would be negative.
    const address = this.host.allocate(size || 1) >>> 0;
    if (!address) throw new KernelError(12, 'The kernel');
    try {
      return use(address);
    } finally {
      this.host.release(address, size || 1);
    }
  }

  /** Puts bytes in the kernel's memory for as long as `use` runs. */
  withBytes<T>(bytes: Uint8Array | string, use: (address: number, length: number) => T): T {
    const data = typeof bytes === 'string' ? encoder.encode(bytes) : bytes;
    return this.with(data.length, (address) => {
      this.bytes(address, data.length).set(data);
      return use(address, data.length);
    });
  }

  /**
   * Turns the number of an error into an exception. `what` says what did not work.
   * As in Linux, only -4095 to -1 are errors: an address above 2 GB is negative too.
   */
  check(result: number, what: string): number {
    if (result < 0 && result >= -4095) throw new KernelError(-result, what);
    return result >>> 0;
  }
}

/** The imports that are the same for all instances on this thread. */
export function commonImports(
  memory: WebAssembly.Memory,
  started: number,
  events: { panic(text: string): void; log(text: string): void },
): HostImports {
  const bytes = (address: number, length: number) => new Uint8Array(memory.buffer, address >>> 0, length);
  const text = (address: number, length: number) => decoder.decode(bytes(address, length).slice());
  return {
    // The beginning of the time of a thread is a moment on the same clock for all
    // threads of a page, so all of them agree on what time it is.
    now: (clock) => (clock === 0 ? Date.now() : performance.timeOrigin + performance.now() - started),
    // A browser gives at most 64 KB at a time, and not into shared memory.
    random: (address, length) => {
      for (let at = 0; at < length; at += 65_536) {
        const part = new Uint8Array(Math.min(65_536, length - at));
        bytes(address + at, part.length).set(crypto.getRandomValues(part));
      }
    },
    panic: (address, length) => events.panic(`${text(address, length)}\n${new Error().stack}`),
    print: (address, length) => events.log(text(address, length)),
    run_handler: () => {
      throw new Error('This instance runs no programs');
    },
    save_memory: () => {
      throw new Error('This instance runs no programs');
    },
    set_flag: () => {
      throw new Error('Only the kernel thread reaches other containers');
    },
    disk: () => {
      throw new Error('Only the disk worker opens stores');
    },
  };
}

/** Compiles the kernel. */
export const compileKernel = (platform: Platform, base?: string): Promise<WebAssembly.Module> =>
  platform.compile(platform.wasmFile('babayaga', base));

/** What `next_start` and `take_start` fill in. */
export const START_SIZE = 104;

export type StartKind = 'program' | 'fork' | 'thread' | 'saved';
const KINDS: StartKind[] = ['program', 'fork', 'thread', 'saved'];

/** A thread that needs a worker. */
export interface Start {
  kind: StartKind;
  /** For `attach`. */
  thread: number;
  pass: number;
  stack: number;
  process: number;
  /** The kernel's number for the memory of the process. */
  memory: number;
  container: number;
  pid: number;
  tid: number;
  /** Where the emulator keeps the state of the thread, for all but new programs. */
  cpu: number;
  /** For a fork: the parent's memory, and the list of ranges in it. */
  parent: number;
  ranges: number;
  count: number;
  /** `e_machine` of the program file, or 0 for wasm. */
  machine: number;
  /** For `read_file`, if it is a wasm program. */
  file: number;
  slot: number;
  /** For a new program: where it ends, or 0 for wasm. */
  programEnd: number;
  /** Names the contents of the program file. */
  identity: string;
}

/** In the first number of a file's identity: it is still as its image has it, so it is the same in all containers. */
export const FROM_IMAGE = 1n << 63n;

export const isFromImage = ({ buffer }: WebAssembly.Memory, address: number): boolean =>
  (new BigUint64Array(buffer, address, 1)[0] & FROM_IMAGE) !== 0n;

/** The four numbers that name a file and its contents, as one text. */
export const readIdentity = ({ buffer }: WebAssembly.Memory, address: number): string =>
  new BigUint64Array(buffer, address, 4).join();

export function readStart({ memory }: Kernel, address: number): Start {
  const words = new Int32Array(memory.buffer, address, 17);
  return {
    kind: KINDS[words[0] - 1],
    thread: words[1],
    pass: words[2],
    stack: words[3],
    process: words[4],
    memory: words[5],
    container: words[6],
    pid: words[7],
    tid: words[8],
    cpu: words[9],
    parent: words[10],
    ranges: words[11] >>> 0,
    count: words[12],
    machine: words[13],
    file: words[14],
    slot: words[15],
    programEnd: words[16] >>> 0,
    identity: readIdentity(memory, address + 72),
  };
}
