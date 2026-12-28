// A small Linux in JavaScript, to test the emulator in Node without the rest of the machine:
// files in memory, pipes, processes, threads, signals and futexes. The kernel is this thread,
// and each emulated thread is a worker (mock-worker.mjs) that sends it messages.
//
//   node cpu/test/mock-kernel.mjs [--strace] [--root NAME.tar] PROGRAM [ARGUMENTS...]
//
// With `--move 50`, it stops all threads every 50 ms, copies all memories to new ones, and
// goes on there in new workers. That is what saving and loading will do: docs/saving.md.
// `--emulator emulator-1g` takes that one for all programs. Usually it follows from their addresses.
//
// It is only as good as the tests of the emulator need it. The real one is in kernel/.
import { randomFillSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { CodeLibrary } from '../../machine/src/code.ts';
import { emulatorFor, EMULATORS, sizeFor } from '../../machine/src/kernel.ts';
import { Entry, kinds, readTar } from './mock-files.mjs';

const E = { PERM: 1, NOENT: 2, SRCH: 3, INTR: 4, NOEXEC: 8, BADF: 9, CHILD: 10, AGAIN: 11, ACCES: 13, FAULT: 14, EXIST: 17, NODEV: 19,
  NOTDIR: 20, ISDIR: 21, INVAL: 22, NOTTY: 25, SPIPE: 29, PIPE: 32, RANGE: 34, NOSYS: 38, NOTEMPTY: 39, LOOP: 40, TIMEDOUT: 110 };
class Failure extends Error {
  constructor(name) { super(name); this.number = E[name]; }
}
const fail = (name) => { throw new Failure(name); };

const SIG = { ILL: 4, KILL: 9, SEGV: 11, PIPE: 13, ALRM: 14, CHLD: 17, CONT: 18, STOP: 19, URG: 23, WINCH: 28 };
const ignoredByDefault = new Set([SIG.CHLD, SIG.CONT, SIG.URG, SIG.WINCH]);
/** ILL, TRAP, BUS, FPE, SEGV and SYS. */
const caused = new Set([4, 5, 7, 8, 11, 31]);
const [SA_NOCLDWAIT, SA_NODEFER, SA_RESETHAND] = [2n, 0x4000_0000n, 0x8000_0000n];
const bit = (signal) => 1n << BigInt(signal - 1);
const unblockable = bit(SIG.KILL) | bit(SIG.STOP);
/** What a handler of a call returns if the answer comes later. */
const later = Symbol('later');
/** The time for `setTimeout`, which only knows 32 bits. */
const timerFor = (end) => Math.max(0, Math.min(end - performance.now(), 2 ** 31 - 1));

/** Programs see the shared memory from this address on. Its page 0 has the check-in flags. */
const SHARED = 0xc000_0000;
/** Here a process has the place where its own memory goes on behind the shared window, or 0. */
const BEHIND_AT = 20;
/** Here it has the address of its table for far addresses, or 0. See docs/machine.md. */
const TABLE_AT = 32;
const SLOT_SIZE = 2 ** 26;
const SHARED_SIZE = 0x400_0000;
const PAGE = 4096;
const pageUp = (size) => Math.ceil(size / PAGE) * PAGE;

/** The emulators that somebody has needed, by their place in `EMULATORS`. */
const emulators = [];
const loadEmulator = (place) =>
  (emulators[place] ??= new WebAssembly.Module(readFileSync(new URL(`../dist/${EMULATORS[place].file}.wasm`, import.meta.url))));

/** Where a program ends. One that can be moved is at 0x40_0000. */
function endOf(program) {
  const header = Buffer.from(program.read(0, 64));
  const table = Buffer.from(program.read(Number(header.readBigUInt64LE(32)), header.readUInt16LE(56) * 56));
  const ends = [0];
  for (let at = 0; at < table.length; at += 56) {
    if (table.readUInt32LE(at) === 1) ends.push(Number(table.readBigUInt64LE(at + 16) + table.readBigUInt64LE(at + 40)));
  }
  return Math.max(...ends) + (header.readUInt16LE(16) === 3 ? 0x40_0000 : 0);
}

/** An open file. Several descriptors can share it. */
class File {
  users = 0;
  constructor(entry, flags, path) { Object.assign(this, { entry, flags, path, position: 0 }); }
}

class Pipe {
  bytes = [];
  size = 0;
  ends = [0, 0];
  waiting = new Set();
  /** Lets all who wait for this pipe look again. */
  notify() { for (const look of [...this.waiting]) look(); }
}

export class MockKernel {
  processes = new Map();
  threads = new Map();
  futexes = new Map();
  lastNumber = 0;
  output = { 1: [], 2: [] };
  problems = [];
  flags = 0;
  /** Translated code, for all processes. */
  library = new CodeLibrary({ maxBytes: 64 << 20 });
  moves = 0;
  /** Memories that are empty again, for each emulator. */
  spares = EMULATORS.map(() => []);

  constructor({ root, strace = false, onOutput, emulator = '', moveEvery = 0 }) {
    this.root = root;
    this.strace = strace;
    this.moveEvery = moveEvery;
    this.onOutput = onOutput;
    this.emulator = emulator ? EMULATORS.findIndex(({ file }) => file === emulator) : undefined;
    this.shared = new WebAssembly.Memory({ initial: SHARED_SIZE / 65536, maximum: 16384, shared: true });
    this.freeInShared = 65536;
    const folder = (path) => path.split('/').filter(Boolean).reduce((at, name) => {
      if (!at.children.has(name)) at.children.set(name, new Entry('folder', 0o755));
      return at.children.get(name);
    }, root);
    folder('/tmp').mode = 0o1777;
    folder('/dev/shm');
    folder('/proc');
    for (const name of ['null', 'zero', 'urandom', 'random']) {
      folder('/dev').children.set(name, new Entry('character', 0o666, { device: name }));
    }
  }

  /** Runs a program until it and all of its children have ended. Resolves with its status. */
  run(args, { env = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'], input = '', cwd = '/' } = {}) {
    const process = this.newProcess(null);
    process.cwd = cwd;
    const stdin = new Entry('file', 0o600);
    stdin.write(0, Buffer.from(input));
    [new File(stdin, 0, '/dev/stdin'), ...[1, 2].map((name) => new File(new Entry('character', 0o600, { device: name }), 1, 'out'))]
      .forEach((file, fd) => this.setDescriptor(process, fd, file));
    return new Promise((resolve, reject) => {
      this.finish = resolve;
      this.reject = reject;
      this.first = process;
      const { path } = this.findProgram(process, args[0]);
      this.load(process, path, args, env);
      if (this.moveEvery) this.moveAgainAndAgain().catch(reject);
    });
  }

  async moveAgainAndAgain() {
    // Moving can take long, and the program should have most of the time.
    let pause = this.moveEvery;
    while (this.first.status === undefined) {
      await new Promise((resolve) => setTimeout(resolve, pause));
      const start = performance.now();
      await this.move();
      pause = Math.max(this.moveEvery, 4 * (performance.now() - start));
    }
  }

  /** Ends everything, wherever it is. */
  stop() {
    this.finish = () => {};
    for (const process of this.processes.values()) this.endProcess(process, 256 + SIG.KILL);
  }

  findProgram(process, name) {
    if (name.includes('/')) return { path: name };
    for (const folder of ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
      try {
        this.find(process, `${folder}/${name}`);
        return { path: `${folder}/${name}` };
      } catch {}
    }
    throw new Error(`There is no ${name}`);
  }

  newProcess(parent) {
    const pid = ++this.lastNumber;
    const process = {
      pid, parent, children: new Set(), threads: new Set(), files: new Map(), actions: new Map(), pending: [],
      cwd: '/', umask: 0o022, group: parent?.group ?? pid, session: parent?.session ?? pid, waiters: new Set(),
    };
    if (parent) {
      parent.children.add(process);
      process.cwd = parent.cwd;
      process.umask = parent.umask;
      for (const [fd, { file, closes }] of parent.files) this.setDescriptor(process, fd, file, closes);
      for (const [signal, action] of parent.actions) process.actions.set(signal, action);
      Object.assign(process, { program: parent.program, path: parent.path, args: parent.args, env: parent.env, machine: parent.machine });
    }
    this.processes.set(pid, process);
    return process;
  }

  /** Replaces the memory of a process by a new program. */
  load(process, path, args, env) {
    const program = this.find(process, path);
    if (program.kind !== 'file') fail('ACCES');
    if (!(program.mode & 0o111)) fail('ACCES');
    const start = Buffer.from(program.read(0, 256));
    if (start.toString('latin1', 0, 2) === '#!') {
      const [, interpreter, argument] = /^#![ \t]*(\S+)[ \t]*(.*?)[ \t]*$/m.exec(start.toString('latin1')) ?? fail('NOEXEC');
      return this.load(process, interpreter, [interpreter, ...(argument ? [argument] : []), path, ...args.slice(1)], env);
    }
    if (start.toString('latin1', 0, 4) !== '\x7fELF') fail('NOEXEC');
    const name = path.startsWith('/') ? path : `${process.cwd}/${path}`;
    Object.assign(process, { program, path: name, execPath: path, args, env, emulator: this.emulatorFor(program) });
    process.memory = this.newMemory(process);
    process.memoryUsers = { count: 1 };
    this.newThread(process, 'start', 0, process.pid);
  }

  /** As in program-worker.ts. The real kernel finds out where a program ends. */
  emulatorFor(program) {
    if (this.emulator !== undefined) return this.emulator;
    return emulatorFor(endOf(program));
  }

  newMemory({ emulator }) {
    return new WebAssembly.Memory({ initial: sizeFor(emulator) / 65536, maximum: 65535, shared: true });
  }

  newThread(process, entry, cpu, tid = ++this.lastNumber, more = {}) {
    const thread = { tid, process, blocked: 0n, pending: [], flag: 64 * (++this.flags % 1000 + 1), stop: null, ...more };
    this.startWorker(thread, entry, cpu);
    process.threads.add(thread);
    this.threads.set(tid, thread);
    this.setFlag(thread, 0);
    return thread;
  }

  startWorker(thread, entry, cpu) {
    const reply = new SharedArrayBuffer(16);
    const { memory, emulator } = thread.process;
    Object.assign(thread, { state: new Int32Array(reply, 0, 1), value: new BigInt64Array(reply, 8, 1), isHeld: false });
    thread.worker = new Worker(new URL('./mock-worker.mjs', import.meta.url), {
      workerData: { module: loadEmulator(emulator), memory, shared: this.shared, reply, entry, cpu, library: this.library.buffer },
      resourceLimits: { maxOldGenerationSizeMb: 200 },
    });
    thread.worker.on('message', ([name, args]) => this.receive(thread, name, args));
    thread.worker.on('error', (error) => this.crash(thread, error.stack));
  }

  crash(thread, text) {
    if (thread.isOver) return;
    this.problems.push(text);
    if (this.strace) console.error(text);
    this.endProcess(thread.process, 256 + SIG.ILL);
  }

  // Memory

  bytes(process, address, length) {
    const view = new DataView(process.memory.buffer);
    const table = view.getUint32(TABLE_AT, true);
    if (table && address >= 2 ** 32 && address < 2 ** 47) {
      const entry = view.getUint32(table + 4 * Math.floor(address / SLOT_SIZE), true);
      address = entry ? (address % SLOT_SIZE + entry - SLOT_SIZE + 2 ** 32) % 2 ** 32 : -1;
    }
    if (!(address >= 0 && address <= 0xffffffff)) fail('FAULT');
    const end = view.getUint32(BEHIND_AT, true) || 2 ** 32;
    if (address >= SHARED && address < end) {
      const place = address - SHARED;
      if (place < 65536 || place + length > SHARED_SIZE) fail('FAULT');
      return new Uint8Array(this.shared.buffer, place, length);
    }
    if (address + length > process.memory.buffer.byteLength || address < 0x10000 && length) fail('FAULT');
    return new Uint8Array(process.memory.buffer, address, length);
  }
  view(process, address, length) {
    const { buffer, byteOffset } = this.bytes(process, address, length);
    return new DataView(buffer, byteOffset, length);
  }
  string(process, address) {
    if (!(address >= 0)) fail('FAULT');
    let end = address;
    const memory = this.bytes(process, address, 0);
    const all = new Uint8Array(memory.buffer);
    end = all.indexOf(0, memory.byteOffset);
    return Buffer.from(all.slice(memory.byteOffset, end)).toString();
  }
  strings(process, address) {
    const list = [];
    for (; address; address += 8) {
      const at = Number(this.view(process, address, 8).getBigUint64(0, true));
      if (!at) break;
      list.push(this.string(process, at));
    }
    return list;
  }
  vectors(process, address, count) {
    return Array.from({ length: count }, (_, index) => {
      const view = this.view(process, address + index * 16, 16);
      return [Number(view.getBigUint64(0, true)), Number(view.getBigUint64(8, true))];
    });
  }
  time(process, address) {
    const view = this.view(process, address, 16);
    return Number(view.getBigInt64(0, true)) * 1000 + Number(view.getBigInt64(8, true)) / 1e6;
  }
  putTime(process, address, ms) {
    const view = this.view(process, address, 16);
    view.setBigInt64(0, BigInt(Math.floor(ms / 1000)), true);
    view.setBigInt64(8, BigInt(Math.floor((ms % 1000) * 1e6)), true);
  }

  // Saving

  /** Lets everything go on in copies of all memories, with new workers. */
  async move() {
    await new Promise((resolve) => {
      this.whenHeld = resolve;
      for (const thread of this.threads.values()) this.askToHold(thread);
      this.lookIfHeld();
    });
    await Promise.all([...this.threads.values()].map(({ worker }) => worker.terminate()));
    const copies = new Map();
    for (const process of this.processes.values()) {
      if (process.status !== undefined) continue;
      if (!copies.has(process.memory)) {
        // Looking at all of a memory makes it use RAM, so this only happens sometimes.
        const isChecked = process === this.first && Number.isInteger(Math.log2(this.moves + 1));
        copies.set(process.memory, this.copyOf(process, isChecked));
      }
      process.memory = copies.get(process.memory);
    }
    this.whenHeld = undefined;
    for (const thread of this.threads.values()) this.startWorker(thread, 'resume', thread.cpu);
    this.moves++;
  }

  askToHold(thread) {
    this.setFlag(thread, 1);
    if (!thread.stop) return;
    // The call is made again later, and then waits for the rest of the time.
    thread.keptEnd = thread.end;
    thread.stop();
    this.answer(thread, -E.INTR);
  }

  /** A thread waits in here until it goes on in another worker. */
  hold(thread) {
    thread.isHeld = true;
    this.lookIfHeld();
    return later;
  }

  lookIfHeld() {
    if ([...this.threads.values()].every(({ isHeld }) => isHeld)) this.whenHeld?.();
  }

  /** When a wait ends that has a limit of so many milliseconds. */
  endOfWait(thread, ms) {
    thread.end = thread.keptEnd ?? (ms === undefined ? undefined : performance.now() + ms);
    thread.keptEnd = undefined;
    return thread.end;
  }

  /**
   * Copies the parts of a memory that the emulator says are in use, and nothing else. Then it
   * clears them, so that the memory can be used again.
   */
  copyOf(process, isChecked) {
    const { memory } = process;
    const [LIST, LIMIT] = [1024, 4000];
    const imports = { env: { memory, shared: this.shared } };
    const emulator = loadEmulator(process.emulator);
    for (const { module, name, kind } of WebAssembly.Module.imports(emulator)) {
      if (kind === 'function') (imports[module] ??= {})[name] = () => fail('NOSYS');
    }
    const { exports } = new WebAssembly.Instance(emulator, imports);
    const count = exports.ranges(LIST, LIMIT);
    if (count > LIMIT) this.problems.push(`There are ${count} ranges, which is more than the limit`);
    const ranges = new Uint32Array(memory.buffer, LIST, count * 2).slice();
    new Uint8Array(memory.buffer, 0, 65536).fill(0);

    const missing = (copy) => (memory.buffer.byteLength - copy.buffer.byteLength) / 65536;
    const spares = this.spares[process.emulator];
    const copy = spares.pop() ?? this.newMemory(process);
    if (missing(copy) > 0) copy.grow(missing(copy));
    const [from, to] = [memory, copy].map(({ buffer }) => new Uint8Array(buffer));
    for (let at = 0; at < ranges.length; at += 2) {
      const part = from.subarray(ranges[at], ranges[at] + ranges[at + 1]);
      to.set(part, ranges[at]);
      part.fill(0);
    }
    if (isChecked) {
      const zeros = Buffer.alloc(65536);
      for (let at = 0; at < from.length; at += zeros.length) {
        if (zeros.equals(from.subarray(at, at + zeros.length))) continue;
        this.problems.push(`"ranges" does not have everything between 0x${at.toString(16)} and 0x${(at + zeros.length).toString(16)}`);
      }
    }
    spares.push(memory);
    return copy;
  }

  // Files

  /** The entry at a path. With `parent`, the last part does not have to exist. */
  find(process, path, { parent = false, follow = true, from } = {}) {
    let depth = 0;
    const walk = (path, from, parent = false) => {
      if (++depth > 40) fail('LOOP');
      let trail = path.startsWith('/') ? [this.root] : [...from];
      const parts = path.split('/').filter((part) => part && part !== '.');
      for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        const isLast = index === parts.length - 1;
        const at = trail.at(-1);
        if (at.kind !== 'folder') fail('NOTDIR');
        if (part === '..') {
          if (trail.length > 1) trail.pop();
          continue;
        }
        const next = at.children.get(part);
        if (isLast && parent) return [...trail, part];
        if (!next) fail('NOENT');
        if (next.kind === 'link' && (!isLast || follow || path.endsWith('/'))) trail = walk(next.target, trail);
        else trail = [...trail, next];
      }
      return trail;
    };
    if (path === '') fail('NOENT');
    if (path.startsWith('/proc/')) return this.findInProc(process, path, follow);
    const start = path.startsWith('/') ? [this.root] : walk(from ?? process.cwd, [this.root]);
    const trail = walk(path, start, parent);
    return parent ? [trail.at(-2), trail.at(-1)] : trail.at(-1);
  }

  findInProc(process, path, follow) {
    const [, fd] = /^\/proc\/(?:self|\d+)\/fd\/(\d+)$/.exec(path) ?? [];
    if (fd !== undefined) {
      const { file } = this.descriptor(process, Number(fd));
      return follow ? file.entry : new Entry('link', 0o777, { target: file.path });
    }
    if (/^\/proc\/(self|\d+)\/exe$/.test(path)) return follow ? process.program : new Entry('link', 0o777, { target: process.path });
    fail('NOENT');
  }

  descriptor(process, fd) { return process.files.get(fd) ?? fail('BADF'); }
  setDescriptor(process, fd, file, closes = false) {
    if (process.files.has(fd)) this.close(process, fd);
    file.users++;
    process.files.set(fd, { file, closes });
    return fd;
  }
  addDescriptor(process, file, closes, from = 0) {
    let fd = from;
    while (process.files.has(fd)) fd++;
    return this.setDescriptor(process, fd, file, closes);
  }
  close(process, fd) {
    const { file } = this.descriptor(process, fd);
    process.files.delete(fd);
    if (--file.users === 0 && file.pipe) {
      file.pipe.ends[file.end]--;
      file.pipe.notify();
    }
    return 0;
  }

  /** Reads as much as there is into the parts of memory. */
  read(thread, file, parts, offset) {
    const { process } = thread;
    if (file.pipe) {
      return this.wait(thread, file.pipe, file.flags & 0o4000, () => {
        if (file.pipe.size === 0) return file.pipe.ends[1] ? undefined : 0;
        let done = 0;
        for (const [address, length] of parts) {
          for (let at = 0; at < length && file.pipe.size; ) {
            const first = file.pipe.bytes[0];
            const part = first.subarray(0, length - at);
            this.bytes(process, address + at, part.length).set(part);
            at += part.length;
            done += part.length;
            file.pipe.size -= part.length;
            if (part.length === first.length) file.pipe.bytes.shift();
            else file.pipe.bytes[0] = first.subarray(part.length);
          }
        }
        queueMicrotask(() => file.pipe.notify());
        return done;
      });
    }
    const { entry } = file;
    if (entry.kind === 'folder') fail('ISDIR');
    let done = 0;
    for (const [address, length] of parts) {
      const to = this.bytes(process, address, length);
      if (entry.device === 'null') return 0;
      if (entry.device === 'zero') to.fill(0);
      else if (entry.device) to.set(randomFillSync(new Uint8Array(length)));
      else {
        const from = entry.read((offset ?? file.position) + done, length);
        to.set(from);
        done += from.length;
        if (from.length < length) break;
        continue;
      }
      done += length;
    }
    if (offset === undefined) file.position += done;
    return done;
  }

  write(thread, file, parts, offset) {
    const { process } = thread;
    const all = Buffer.concat(parts.map(([address, length]) => Buffer.from(this.bytes(process, address, length).slice())));
    if (file.pipe) {
      const { pipe } = file;
      return this.wait(thread, pipe, file.flags & 0o4000, () => {
        if (!pipe.ends[0]) {
          this.send(thread, { signal: SIG.PIPE, code: 0, pid: process.pid });
          fail('PIPE');
        }
        if (pipe.size && pipe.size + all.length > 65536) return undefined;
        pipe.bytes.push(all);
        pipe.size += all.length;
        queueMicrotask(() => pipe.notify());
        return all.length;
      });
    }
    const { entry } = file;
    if (typeof entry.device === 'number') {
      this.output[entry.device].push(all);
      this.onOutput?.(entry.device, all);
    } else if (!entry.device) {
      if (file.flags & 0o2000) file.position = entry.size;
      entry.write(offset ?? file.position, all);
      if (offset === undefined) file.position += all.length;
    }
    return all.length;
  }

  /** Answers a call when `look` returns something. Until then, the thread waits. */
  wait(thread, source, isNonBlocking, look, limit) {
    const first = look();
    const end = this.endOfWait(thread, limit?.ms);
    if (first !== undefined) return first;
    if (isNonBlocking) fail('AGAIN');
    let timer;
    const stop = () => {
      source?.waiting.delete(again);
      clearTimeout(timer);
      thread.stop = null;
    };
    const again = () => {
      let result;
      try {
        result = look();
      } catch (error) {
        if (!(error instanceof Failure)) throw error;
        result = -error.number;
      }
      if (result === undefined) return;
      stop();
      this.answer(thread, result);
    };
    source?.waiting.add(again);
    thread.stop = stop;
    if (limit !== undefined) {
      timer = setTimeout(() => { stop(); this.answer(thread, limit.result); }, timerFor(end));
    }
    return later;
  }

  stat(process, entry, address) {
    const view = this.view(process, address, 128);
    for (let at = 0; at < 128; at += 8) view.setBigUint64(at, 0n, true);
    view.setBigUint64(0, 1n, true);
    view.setBigUint64(8, BigInt(entry.number), true);
    view.setUint32(16, kinds[entry.kind] | entry.mode, true);
    view.setUint32(20, entry.links, true);
    view.setUint32(24, entry.uid ?? 0, true);
    view.setUint32(28, entry.gid ?? 0, true);
    view.setBigInt64(48, BigInt(entry.size), true);
    view.setInt32(56, 4096, true);
    view.setBigInt64(64, BigInt(Math.ceil(entry.size / 512)), true);
    for (const at of [72, 88, 104]) this.putTime(process, address + at, entry.time);
    return 0;
  }

  // Signals

  setFlag(thread, value) { Atomics.store(new Int32Array(this.shared.buffer), thread.flag / 4, value); }

  action(process, signal) {
    const { handler = 0n } = process.actions.get(signal) ?? {};
    if (handler > 1n) return 'handler';
    if (handler === 1n || ignoredByDefault.has(signal)) return 'ignore';
    return 'end';
  }

  /** Queues a signal for a thread, or for a process, which means any of its threads. */
  send(to, info) {
    const process = to.process ?? to;
    const { signal } = info;
    if (process.status !== undefined || signal === 0) return;
    if (signal === SIG.KILL) return this.endProcess(process, 256 + signal);
    const candidates = to.process ? [to] : [...process.threads];
    const open = candidates.find((thread) => !(thread.blocked & bit(signal)));
    // Somebody can wait for a signal that is blocked and ignored, with sigtimedwait.
    const action = this.action(process, signal);
    if (open && action === 'ignore' && !candidates.some((thread) => thread.wants?.(signal))) return;
    if (signal < 32 && to.pending.some((other) => other.signal === signal)) return;
    to.pending.push(info);
    const wanting = candidates.find((thread) => thread.wants?.(signal));
    if (wanting) return wanting.look();
    if (open) this.notify(open);
  }

  /** The next signal to take: those of the thread first, then the lowest number. */
  nextSignal(thread) {
    if (thread.process.isVforkChild) return undefined;
    // What the program did wrong comes before everything else.
    const rank = ({ signal }) => (caused.has(signal) ? signal - 64 : signal);
    for (const list of [thread.pending, thread.process.pending]) {
      for (const info of list.toSorted((a, b) => rank(a) - rank(b))) {
        if (thread.blocked & bit(info.signal)) continue;
        const action = this.action(thread.process, info.signal);
        if (action !== 'ignore') return { info, list, action };
        list.splice(list.indexOf(info), 1);
      }
    }
    return undefined;
  }

  /** Lets a thread know if it has a signal to take. */
  notify(thread) {
    const next = this.nextSignal(thread);
    if (!next) return;
    if (next.action === 'end') return this.endProcess(thread.process, 256 + next.info.signal);
    this.setFlag(thread, 1);
    if (thread.stop) {
      thread.stop();
      this.answer(thread, -E.INTR);
    }
  }

  // Processes

  endProcess(process, status) {
    if (process.status !== undefined) return;
    process.status = status;
    for (const thread of process.threads) {
      this.leaveLocks(thread);
      this.endThread(thread);
    }
    for (const fd of [...process.files.keys()]) this.close(process, fd);
    for (const child of process.children) child.parent = this.first === process ? null : this.first;
    if (process.parent && process.parent.status === undefined) {
      const { signal } = { signal: SIG.CHLD };
      this.send(process.parent, { signal, code: status >= 256 ? 2 : 1, pid: process.pid, status: status & 0xff });
      const { handler = 0n, flags = 0n } = process.parent.actions.get(signal) ?? {};
      if (handler === 1n || flags & SA_NOCLDWAIT) this.reap(process);
      for (const look of [...process.parent.waiters]) look();
    } else {
      this.reap(process);
    }
    if (process === this.first) {
      for (const other of this.processes.values()) this.endProcess(other, 256 + SIG.KILL);
      this.finish({ code: status >= 256 ? null : status, signal: status >= 256 ? status - 256 : null, ...this.result() });
    }
  }

  /** Marks the locks in the list of `set_robust_list`, for a thread that ends. */
  leaveLocks(thread) {
    const { process, locks: start } = thread;
    thread.locks = 0;
    if (!start || process.isVforkChild) return;
    const word = (address) => Number(this.view(process, address, 8).getBigInt64(0, true));
    const [first, offset, pending] = [0, 8, 16].map((at) => word(start + at));
    const leave = (address) => {
      const { buffer, byteOffset } = this.bytes(process, address, 4);
      const [numbers, index] = [new Int32Array(buffer), byteOffset / 4];
      const value = Atomics.load(numbers, index);
      if ((value & 0x3fff_ffff) !== thread.tid) return;
      Atomics.store(numbers, index, value & 0x8000_0000 | 0x4000_0000);
      if (value < 0) calls.get(98).run.call(this, thread, address, 1, 1);
    };
    for (let entry = first; entry !== start; entry = word(entry)) if (entry !== pending) leave(entry + offset);
    if (pending) leave(pending + offset);
  }

  result() {
    const [stdout, stderr] = [1, 2].map((name) => Buffer.concat(this.output[name]).toString());
    return { stdout, stderr, problems: this.problems, moves: this.moves };
  }

  reap(process) {
    process.parent?.children.delete(process);
    this.processes.delete(process.pid);
  }

  /** Ends the worker, wherever it is. */
  endThread(thread) {
    thread.isOver = true;
    thread.stop?.();
    this.threads.delete(thread.tid);
    void thread.worker.terminate();
    this.lookIfHeld();
  }

  // Calls

  answer(thread, value) {
    if (thread.isOver) return;
    if (thread.traced) console.error(`${thread.traced} = ${value}`);
    thread.traced = '';
    // A signal that came in the meantime, or that is no longer blocked.
    if (this.nextSignal(thread)) this.setFlag(thread, 1);
    thread.value[0] = BigInt(value);
    Atomics.store(thread.state, 0, 1);
    Atomics.notify(thread.state, 0);
  }

  receive(thread, name, args) {
    if (thread.isOver) return;
    let result;
    try {
      result = name === 'call' ? this.call(thread, args) : special[name].call(this, thread, ...args);
    } catch (error) {
      if (!(error instanceof Failure)) return this.reject(error);
      result = -error.number;
    }
    if (result !== later) this.answer(thread, result ?? 0);
    if (name === 'call' && !thread.isOver) this.notifyIfNeeded(thread);
    if (this.whenHeld && thread.stop) this.askToHold(thread);
  }

  notifyIfNeeded(thread) {
    const next = this.nextSignal(thread);
    if (next?.action === 'end') this.endProcess(thread.process, 256 + next.info.signal);
  }

  call(thread, [number, ...args]) {
    const found = calls.get(number);
    if (this.strace) {
      const shown = args.map((arg) => (arg > 0xffffn || arg < -0xffffn ? `0x${BigInt.asUintN(64, arg).toString(16)}` : `${arg}`));
      thread.traced = `[${thread.process.pid}/${thread.tid}] ${found?.name ?? number}(${shown.join(', ')})`;
    }
    if (!found) return -E.NOSYS;
    return found.run.call(this, thread, ...args.map(Number));
  }
}

/** The calls of `linux_1` other than `call`, and those of `host` and `jit`. Addresses above 2 GB arrive as negative numbers. */
const special = {
  attach(thread, cpu) {
    thread.cpu = cpu;
    const view = new DataView(thread.process.memory.buffer, cpu >>> 0, 64);
    view.setUint32(16, thread.flag, true);
    view.setInt32(32, thread.tid, true);
  },
  check_in(thread) {
    if (this.whenHeld) return this.hold(thread);
    if (this.nextSignal(thread)) return 1;
    this.setFlag(thread, 0);
    return 0;
  },
  take_signal(thread, to) {
    if (this.whenHeld) return this.hold(thread);
    const next = this.nextSignal(thread);
    if (!next) {
      // It was only held while it waited in `sigsuspend`, which changes the mask again.
      thread.blocked = thread.oldBlocked ?? thread.blocked;
      thread.oldBlocked = undefined;
      this.setFlag(thread, 0);
      return 0;
    }
    thread.keptEnd = undefined;
    const { info, list } = next;
    list.splice(list.indexOf(info), 1);
    const action = thread.process.actions.get(info.signal);
    const view = new DataView(thread.process.memory.buffer, to >>> 0, 80);
    view.setInt32(0, info.signal, true);
    view.setInt32(4, info.code, true);
    view.setInt32(8, info.pid ?? 0, true);
    view.setUint32(12, 0, true);
    view.setInt32(16, info.status ?? 0, true);
    view.setBigUint64(24, info.value ?? 0n, true);
    view.setBigUint64(32, BigInt.asUintN(64, info.address ?? 0n), true);
    view.setBigUint64(40, action.handler, true);
    view.setBigUint64(48, action.flags, true);
    view.setBigUint64(56, action.restorer, true);
    view.setBigUint64(64, thread.oldBlocked ?? thread.blocked, true);
    thread.oldBlocked = undefined;
    thread.blocked |= action.mask | (action.flags & SA_NODEFER ? 0n : bit(info.signal));
    if (action.flags & SA_RESETHAND) thread.process.actions.delete(info.signal);
    if (this.strace) console.error(`[${thread.process.pid}/${thread.tid}] --- signal ${info.signal}, code ${info.code} ---`);
    return 1;
  },
  fault(thread, signal, code, address) {
    if (this.strace) console.error(`[${thread.process.pid}/${thread.tid}] --- fault ${signal}, code ${code}, address 0x${BigInt.asUintN(64, address).toString(16)} ---`);
    if (this.action(thread.process, signal) !== 'handler' || thread.blocked & bit(signal)) {
      this.endProcess(thread.process, 256 + signal);
      return;
    }
    thread.pending.unshift({ signal, code, address });
  },
  /** Nobody debugs anything here. */
  stop_at_call: () => 0,
  exec_info(thread, to, length) {
    const { args, env, execPath } = thread.process;
    const counts = Buffer.alloc(8);
    counts.writeUint32LE(args.length, 0);
    counts.writeUint32LE(env.length, 4);
    const all = Buffer.concat([counts, ...[...args, ...env, execPath].map((text) => Buffer.from(`${text}\0`))]);
    if (all.length <= length) new Uint8Array(thread.process.memory.buffer).set(all, to >>> 0);
    return all.length;
  },
  is_secure: () => 0,
  program_fd(thread) { return this.addDescriptor(thread.process, new File(thread.process.program, 0, thread.process.path), true); },
  file_id(thread, fd, to) {
    const { entry } = this.descriptor(thread.process, fd).file;
    if (entry.device === 'zero') return 1;
    if (entry.kind !== 'file') fail('NODEV');
    const [device, node] = [1, entry.number];
    const id = new DataView(thread.process.memory.buffer, to >>> 0, 48);
    [device, node, entry.time, entry.size, device, node].forEach((part, index) => id.setBigUint64(index * 8, BigInt(part), true));
  },
  file_path(thread, fd, to, size) {
    const { path } = this.descriptor(thread.process, fd).file;
    const text = Buffer.from(path).subarray(0, size);
    this.bytes(thread.process, to >>> 0, text.length).set(text);
    return text.length;
  },
  start_thread(thread, cpu, address) {
    const tid = ++this.lastNumber;
    if (address) this.view(thread.process, address >>> 0, 4).setInt32(0, tid, true);
    this.newThread(thread.process, 'resume', cpu, tid, { blocked: thread.blocked });
    return tid;
  },
  exit_thread(thread, status, release) {
    const { process } = thread;
    this.leaveLocks(thread);
    thread.isOver = true;
    this.threads.delete(thread.tid);
    process.threads.delete(thread);
    void thread.worker.terminate().then(() => Atomics.store(new Int32Array(process.memory.buffer), release >>> 2, 0));
    if (process.threads.size === 0) this.endProcess(process, status);
    this.lookIfHeld();
    return later;
  },
  /** Here, the others go on while the memory is copied. */
  hold_others() {
    return 0;
  },
  fork(thread, cpu, ranges, count) {
    const process = this.newProcess(thread.process);
    const from = thread.process.memory.buffer;
    process.emulator = thread.process.emulator;
    process.memory = this.newMemory(process);
    const missing = (from.byteLength - process.memory.buffer.byteLength) / 65536;
    if (missing > 0) process.memory.grow(missing);
    const list = new Uint32Array(from, ranges >>> 0, count * 2);
    if (this.strace) console.error(`[${thread.process.pid}/${thread.tid}] fork copies ${Array.from({ length: count }, (_, index) => `0x${list[index * 2].toString(16)}+0x${list[index * 2 + 1].toString(16)}`).join(' ')}`);
    for (let index = 0; index < list.length; index += 2) {
      new Uint8Array(process.memory.buffer).set(new Uint8Array(from, list[index], list[index + 1]), list[index]);
    }
    this.newThread(process, 'forked', cpu, process.pid, { blocked: thread.blocked });
    return process.pid;
  },
  vfork(thread) {
    const child = this.newProcess(thread.process);
    child.isVforkChild = { parent: thread.process, tid: thread.tid };
    child.memory = thread.process.memory;
    thread.process.threads.delete(thread);
    thread.process.away = (thread.process.away ?? new Set()).add(thread);
    thread.process = child;
    this.threads.delete(thread.tid);
    thread.tid = child.pid;
    child.threads.add(thread);
    this.threads.set(thread.tid, thread);
  },
  poke(thread, tid) {
    const other = this.threads.get(tid);
    if (other) this.setFlag(other, 1);
  },
  shared_map(thread, fd, offset, length, protection) {
    offset = Number(offset);
    const take = (size) => {
      const at = this.freeInShared;
      if (at + size > SHARED_SIZE) fail('NOENT');
      this.freeInShared += pageUp(size);
      return at;
    };
    if (fd === -1) return (SHARED + take(length)) | 0;
    const { entry } = this.descriptor(thread.process, fd).file;
    if (!(protection & 2) && !entry.window && !entry.isMemory) return -95;
    const size = pageUp(Math.max(entry.size, offset + length));
    if (!entry.window || entry.window.size < size) {
      const at = take(size);
      const data = new Uint8Array(this.shared.buffer, at, size);
      data.set(entry.data.subarray(0, entry.size));
      Object.assign(entry, { window: { at, size }, data, isArchive: false });
    }
    return (SHARED + entry.window.at + offset) | 0;
  },
  shared_unmap() {},
  log(thread, text, length) {
    const line = Buffer.from(new Uint8Array(thread.process.memory.buffer, text >>> 0, length).slice()).toString();
    this.problems.push(line);
    if (this.strace) console.error(line);
  },
  trace(thread, number, args, result) {
    if (!this.strace) return;
    const values = Array.from(new BigUint64Array(thread.process.memory.buffer, args >>> 0, 6), (value) => `0x${value.toString(16)}`);
    console.error(`[${thread.process.pid}/${thread.tid}] emulator: ${names[number] ?? number}(${values.join(', ')}) = ${result < 0n && result > -4096n ? result : `0x${BigInt.asUintN(64, result).toString(16)}`}`);
  },
  map_code(thread, start, length, key) {
    if (this.strace) console.error(`[${thread.process.pid}/${thread.tid}] code at 0x${start.toString(16)}, 0x${length.toString(16)} bytes, key ${BigInt.asUintN(64, key).toString(16)}`);
  },
  crash(thread, text) { this.crash(thread, text); return later; },
  left() { return later; },
};

/** The names of the calls that the emulator handles itself. */
const names = { 56: 'openat', 93: 'exit', 94: 'exit_group', 96: 'set_tid_address', 132: 'sigaltstack',
  139: 'rt_sigreturn', 214: 'brk', 215: 'munmap', 216: 'mremap', 220: 'clone', 221: 'execve', 222: 'mmap', 226: 'mprotect',
  227: 'msync', 232: 'mincore', 233: 'madvise', 283: 'membarrier', 435: 'clone3' };

const calls = new Map();
const define = (number, name, run) => calls.set(number, { name, run });
const int = (value) => value | 0;

define(17, 'getcwd', function ({ process }, to, size) {
  const text = Buffer.from(`${process.cwd}\0`);
  if (text.length > size) fail('RANGE');
  this.bytes(process, to, text.length).set(text);
  return text.length;
});
define(23, 'dup', function ({ process }, fd) { return this.addDescriptor(process, this.descriptor(process, int(fd)).file); });
define(24, 'dup3', function ({ process }, from, to, flags) {
  if (int(from) === int(to)) fail('INVAL');
  return this.setDescriptor(process, int(to), this.descriptor(process, int(from)).file, !!flags);
});
define(25, 'fcntl', function ({ process }, fd, command, value) {
  const found = this.descriptor(process, int(fd));
  if (command === 0 || command === 1030) return this.addDescriptor(process, found.file, command === 1030, value);
  if (command === 1) return Number(found.closes);
  if (command === 2) { found.closes = !!(value & 1); return 0; }
  if (command === 3) return found.file.flags;
  if (command === 4) { found.file.flags = found.file.flags & 3 | value & ~3; return 0; }
  return 0;
});
define(29, 'ioctl', () => fail('NOTTY'));
define(34, 'mkdirat', function ({ process }, dir, path, mode) {
  const [folder, name] = this.find(process, this.string(process, path), { parent: true });
  if (folder.children.has(name)) fail('EXIST');
  folder.children.set(name, new Entry('folder', mode & ~process.umask));
});
define(35, 'unlinkat', function ({ process }, dir, path, flags) {
  const [folder, name] = this.find(process, this.string(process, path), { parent: true });
  const entry = folder.children.get(name) ?? fail('NOENT');
  if (entry.kind === 'folder' && !flags) fail('ISDIR');
  if (entry.children?.size) fail('NOTEMPTY');
  folder.children.delete(name);
  entry.links--;
});
define(36, 'symlinkat', function ({ process }, target, dir, path) {
  const [folder, name] = this.find(process, this.string(process, path), { parent: true });
  if (folder.children.has(name)) fail('EXIST');
  const text = this.string(process, target);
  folder.children.set(name, new Entry('link', 0o777, { target: text, size: text.length }));
});
define(46, 'ftruncate', function ({ process }, fd, size) { this.descriptor(process, int(fd)).file.entry.resize(size); });
define(48, 'faccessat', function ({ process }, dir, path) { this.find(process, this.string(process, path)); });
define(49, 'chdir', function ({ process }, path) {
  const name = this.string(process, path);
  if (this.find(process, name).kind !== 'folder') fail('NOTDIR');
  process.cwd = new URL(name, `file://${process.cwd.replace(/\/?$/, '/')}`).pathname.replace(/(.)\/$/, '$1');
});
define(56, 'openat', function ({ process }, dir, address, flags, mode) {
  const [WRITE, CREATE, EXCLUSIVE, TRUNCATE, FOLDER, CLOSES] = [3, 0o100, 0o200, 0o1000, 0o40000, 0o2000000];
  const path = this.string(process, address);
  let entry;
  try {
    entry = this.find(process, path);
    if (flags & CREATE && flags & EXCLUSIVE) fail('EXIST');
  } catch (error) {
    if (!(flags & CREATE) || error.number !== E.NOENT) throw error;
    const [folder, name] = this.find(process, path, { parent: true });
    entry = new Entry('file', mode & ~process.umask);
    folder.children.set(name, entry);
  }
  if (entry.kind === 'folder' && flags & WRITE) fail('ISDIR');
  if (entry.kind !== 'folder' && flags & FOLDER) fail('NOTDIR');
  if (flags & TRUNCATE && entry.kind === 'file') entry.resize(0);
  return this.addDescriptor(process, new File(entry, flags & ~CLOSES, path.startsWith('/') ? path : `${process.cwd}/${path}`), !!(flags & CLOSES));
});
define(57, 'close', function ({ process }, fd) { return this.close(process, int(fd)); });
define(59, 'pipe2', function ({ process }, to, flags) {
  const pipe = new Pipe();
  pipe.ends = [1, 1];
  const view = this.view(process, to, 8);
  [0, 1].forEach((end) => {
    const file = new File(new Entry('fifo', 0o600), end | flags & 0o4000, 'pipe:[1]');
    view.setInt32(end * 4, this.addDescriptor(process, Object.assign(file, { pipe, end }), !!(flags & 0o2000000)), true);
  });
});
define(61, 'getdents64', function ({ process }, fd, to, size) {
  const { file } = this.descriptor(process, int(fd));
  if (file.entry.kind !== 'folder') fail('NOTDIR');
  const all = [['.', file.entry], ['..', file.entry], ...file.entry.children];
  let used = 0;
  for (; file.position < all.length; file.position++) {
    const [name, entry] = all[file.position];
    const text = Buffer.from(`${name}\0`);
    const length = Math.ceil((19 + text.length) / 8) * 8;
    if (used + length > size) break;
    const view = this.view(process, to + used, length);
    view.setBigUint64(0, BigInt(entry.number), true);
    view.setBigUint64(8, BigInt(file.position + 1), true);
    view.setUint16(16, length, true);
    view.setUint8(18, kinds[entry.kind] >> 12);
    this.bytes(process, to + used + 19, text.length).set(text);
    used += length;
  }
  return used;
});
define(62, 'lseek', function ({ process }, fd, offset, from) {
  const { file } = this.descriptor(process, int(fd));
  if (file.pipe) fail('SPIPE');
  const position = offset + [0, file.position, file.entry.size][from];
  if (position < 0) fail('INVAL');
  return (file.position = position);
});
define(63, 'read', function (thread, fd, to, size) { return this.read(thread, this.descriptor(thread.process, int(fd)).file, [[to, size]]); });
define(64, 'write', function (thread, fd, from, size) { return this.write(thread, this.descriptor(thread.process, int(fd)).file, [[from, size]]); });
define(65, 'readv', function (thread, fd, list, count) {
  return this.read(thread, this.descriptor(thread.process, int(fd)).file, this.vectors(thread.process, list, count));
});
define(66, 'writev', function (thread, fd, list, count) {
  return this.write(thread, this.descriptor(thread.process, int(fd)).file, this.vectors(thread.process, list, count));
});
define(67, 'pread64', function (thread, fd, to, size, offset) {
  return this.read(thread, this.descriptor(thread.process, int(fd)).file, [[to, size]], offset);
});
define(68, 'pwrite64', function (thread, fd, from, size, offset) {
  return this.write(thread, this.descriptor(thread.process, int(fd)).file, [[from, size]], offset);
});
define(69, 'preadv', function (thread, fd, list, count, offset) {
  return this.read(thread, this.descriptor(thread.process, int(fd)).file, this.vectors(thread.process, list, count), offset);
});
define(70, 'pwritev', function (thread, fd, list, count, offset) {
  return this.write(thread, this.descriptor(thread.process, int(fd)).file, this.vectors(thread.process, list, count), offset);
});
define(71, 'sendfile', () => fail('INVAL'));
define(73, 'ppoll', function (thread, list, count, limit) {
  const { process } = thread;
  const ms = limit ? this.time(process, limit) : undefined;
  const look = () => {
    let ready = 0;
    for (let index = 0; index < count; index++) {
      const view = this.view(process, list + index * 8, 8);
      const found = process.files.get(view.getInt32(0, true));
      const pipe = found?.file.pipe;
      let events = !found ? 0x20 : 5;
      if (pipe) events = found.file.end ? (pipe.ends[0] ? 4 : 12) : (pipe.size ? 1 : 0) | (pipe.ends[1] ? 0 : 16);
      events &= view.getInt16(4, true) | 0x38;
      view.setInt16(6, events, true);
      ready += events ? 1 : 0;
    }
    return ready || undefined;
  };
  const first = look();
  if (first !== undefined || ms === 0) return first ?? 0;
  // Looking every few milliseconds is good enough here.
  const source = { waiting: new Set() };
  const timer = setInterval(() => { for (const again of [...source.waiting]) again(); if (!source.waiting.size) clearInterval(timer); }, 5);
  return this.wait(thread, source, false, look, ms === undefined ? undefined : { ms, result: 0 });
});
define(78, 'readlinkat', function ({ process }, dir, path, to, size) {
  const entry = this.find(process, this.string(process, path), { follow: false });
  if (entry.kind !== 'link') fail('INVAL');
  const text = Buffer.from(entry.target).subarray(0, size);
  this.bytes(process, to, text.length).set(text);
  return text.length;
});
define(79, 'newfstatat', function ({ process }, dir, path, to, flags) {
  const name = this.string(process, path);
  if (name === '' && flags & 0x1000) return this.stat(process, this.descriptor(process, int(dir)).file.entry, to);
  return this.stat(process, this.find(process, name, { follow: !(flags & 0x100) }), to);
});
define(80, 'fstat', function ({ process }, fd, to) { return this.stat(process, this.descriptor(process, int(fd)).file.entry, to); });
define(94, 'exit_group', function (thread, status) {
  const { process } = thread;
  if (!process.isVforkChild) {
    this.endProcess(process, status & 0xff);
    return later;
  }
  this.leaveVfork(thread);
  this.endProcess(process, status & 0xff);
  return process.pid;
});
define(99, 'set_robust_list', (thread, start, size) => {
  if (size !== 24) fail('INVAL');
  thread.locks = start;
  return 0;
});
define(100, 'get_robust_list', function (thread, tid, start, size) {
  const other = int(tid) === 0 ? thread : this.threads.get(int(tid)) ?? fail('SRCH');
  if (other.process !== thread.process) fail('PERM');
  this.view(thread.process, size, 8).setBigUint64(0, 24n, true);
  this.view(thread.process, start, 8).setBigUint64(0, BigInt(other.locks ?? 0), true);
  return 0;
});
define(98, 'futex', function (thread, address, operation, value, limit, address2, value3) {
  const { process } = thread;
  const key = (address) => (address >= SHARED ? `${address}` : `${this.memoryNumber(process)}:${address}`);
  const queue = (address) => this.futexes.get(key(address)) ?? new Set();
  const read = (address) => {
    const { buffer, byteOffset } = this.bytes(process, address, 4);
    return Atomics.load(new Int32Array(buffer), byteOffset / 4);
  };
  const wake = (address, count, mask = -1) => {
    let woken = 0;
    for (const waiter of [...queue(address)]) {
      if (woken >= count) break;
      if (!(waiter.mask & mask)) continue;
      waiter.wake();
      woken++;
    }
    return woken;
  };
  const command = operation & 0x7f;
  switch (command) {
    case 0: case 9: {
      if (read(address) !== int(value)) fail('AGAIN');
      const mask = command === 9 ? int(value3) : -1;
      let ms = limit ? this.time(process, limit) : undefined;
      if (ms !== undefined && command === 9) ms = Math.max(0, ms - (operation & 256 ? Date.now() : performance.now()));
      const waiter = { mask, key: key(address) };
      let timer;
      const leave = () => {
        this.futexes.get(waiter.key)?.delete(waiter);
        clearTimeout(timer);
        thread.stop = null;
      };
      waiter.wake = () => { leave(); this.answer(thread, 0); };
      if (!this.futexes.has(waiter.key)) this.futexes.set(waiter.key, new Set());
      this.futexes.get(waiter.key).add(waiter);
      const end = this.endOfWait(thread, ms);
      if (ms !== undefined) timer = setTimeout(() => { leave(); this.answer(thread, -E.TIMEDOUT); }, timerFor(end));
      thread.stop = leave;
      return later;
    }
    case 1: return wake(address, int(value));
    case 10: return wake(address, int(value), int(value3));
    case 3: case 4: {
      if (command === 4 && read(address) !== int(value3)) fail('AGAIN');
      const woken = wake(address, int(value));
      let moved = 0;
      const to = key(address2);
      for (const waiter of [...queue(address)]) {
        if (moved >= limit) break;
        this.futexes.get(waiter.key).delete(waiter);
        waiter.key = to;
        if (!this.futexes.has(to)) this.futexes.set(to, new Set());
        this.futexes.get(to).add(waiter);
        moved++;
      }
      return woken + moved;
    }
    default: return -E.NOSYS;
  }
});
const sleep = (number, name, address) => define(number, name, function (thread, ...args) {
  const [flags, from] = address === 1 ? [args[1], args[2]] : [0, args[0]];
  let ms = this.time(thread.process, from);
  if (flags & 1) ms -= args[0] === 0 ? Date.now() : performance.now();
  return this.wait(thread, null, false, () => (ms <= 0 ? 0 : undefined), { ms, result: 0 });
});
sleep(101, 'nanosleep', 0);
sleep(115, 'clock_nanosleep', 1);
define(103, 'setitimer', function ({ process }, which, value) {
  clearTimeout(process.timer);
  const microseconds = (at) => Number(this.view(process, value + at, 16).getBigInt64(0, true)) * 1e6 + Number(this.view(process, value + at, 16).getBigInt64(8, true));
  const [again, first] = [microseconds(0) / 1000, microseconds(16) / 1000];
  const ring = () => {
    if (process.status !== undefined) return;
    this.send(process, { signal: SIG.ALRM, code: 0x80 });
    if (again) process.timer = setTimeout(ring, again);
  };
  if (first) process.timer = setTimeout(ring, first);
});
define(113, 'clock_gettime', function ({ process }, clock, to) { this.putTime(process, to, clock === 0 || clock === 5 ? Date.now() : performance.now()); });
define(114, 'clock_getres', function ({ process }, clock, to) { if (to) this.putTime(process, to, 1e-6); });
define(122, 'sched_setaffinity', () => 0);
define(123, 'sched_getaffinity', function ({ process }, pid, size, to) {
  this.bytes(process, to, 8).fill(0)[0] = 0x0f;
  return 8;
});
define(124, 'sched_yield', () => 0);
/** Which processes `kill` means. */
const targets = (kernel, process, pid) => {
  if (pid > 0) return [kernel.processes.get(pid) ?? fail('SRCH')];
  const all = [...kernel.processes.values()].filter((other) => other.status === undefined);
  if (pid === -1) return all.filter((other) => other !== process && other !== kernel.first);
  return all.filter((other) => other.group === (pid ? -pid : process.group));
};
const checkSignal = (signal) => { if (!(signal >= 0 && signal <= 64)) fail('INVAL'); };
define(129, 'kill', function ({ process }, pid, signal) {
  checkSignal(int(signal));
  const found = targets(this, process, int(pid));
  if (!found.length) fail('SRCH');
  for (const other of found) this.send(other, { signal, code: 0, pid: process.pid });
});
define(130, 'tkill', function ({ process }, tid, signal) {
  checkSignal(int(signal));
  this.send(this.threads.get(tid) ?? fail('SRCH'), { signal, code: -6, pid: process.pid });
});
define(131, 'tgkill', function ({ process }, pid, tid, signal) {
  checkSignal(int(signal));
  const thread = this.threads.get(tid);
  if (thread?.process.pid !== pid) fail('SRCH');
  this.send(thread, { signal, code: -6, pid: process.pid });
});
define(133, 'rt_sigsuspend', function (thread, mask) {
  thread.oldBlocked = thread.blocked;
  thread.blocked = this.view(thread.process, mask, 8).getBigUint64(0, true) & ~unblockable;
  if (this.nextSignal(thread)) return -E.INTR;
  thread.stop = () => { thread.stop = null; };
  return later;
});
define(134, 'rt_sigaction', function ({ process }, signal, action, old) {
  if (signal < 1 || signal > 64 || (action && (signal === SIG.KILL || signal === SIG.STOP))) fail('INVAL');
  const before = process.actions.get(signal) ?? { handler: 0n, flags: 0n, restorer: 0n, mask: 0n };
  if (action) {
    const [handler, flags, restorer, mask] = [0, 8, 16, 24].map((at) => this.view(process, action + at, 8).getBigUint64(0, true));
    process.actions.set(signal, { handler, flags, restorer, mask: mask & ~unblockable });
  }
  if (old) [before.handler, before.flags, before.restorer, before.mask].forEach((part, index) => this.view(process, old + index * 8, 8).setBigUint64(0, part, true));
});
define(135, 'rt_sigprocmask', function (thread, how, mask, old) {
  const before = thread.blocked;
  if (mask) {
    const change = this.view(thread.process, mask, 8).getBigUint64(0, true) & ~unblockable;
    if (how > 2) fail('INVAL');
    thread.blocked = [before | change, before & ~change, change][how];
  }
  if (old) this.view(thread.process, old, 8).setBigUint64(0, before, true);
});
define(136, 'rt_sigpending', function (thread, to) {
  const all = [...thread.pending, ...thread.process.pending].reduce((mask, { signal }) => mask | bit(signal), 0n);
  this.view(thread.process, to, 8).setBigUint64(0, all & thread.blocked, true);
});
define(137, 'rt_sigtimedwait', function (thread, mask, info, limit) {
  const { process } = thread;
  const wanted = this.view(process, mask, 8).getBigUint64(0, true);
  const look = () => {
    for (const list of [thread.pending, process.pending]) {
      const found = list.find(({ signal }) => wanted & bit(signal));
      if (!found) continue;
      list.splice(list.indexOf(found), 1);
      thread.wants = null;
      if (info) {
        const view = this.view(process, info, 128);
        [[0, found.signal], [8, found.code], [16, found.pid ?? 0], [20, 0], [24, found.status ?? 0]].forEach(([at, value]) => view.setInt32(at, value, true));
      }
      return found.signal;
    }
    return undefined;
  };
  const source = { waiting: new Set() };
  thread.wants = (signal) => !!(wanted & bit(signal));
  thread.look = () => { for (const again of [...source.waiting]) again(); };
  return this.wait(thread, source, false, look, limit ? { ms: this.time(process, limit), result: -E.AGAIN } : undefined);
});
/** What the sender of a queued signal says about it. */
const queued = (kernel, process, signal, address) => {
  checkSignal(int(signal));
  const info = kernel.view(process, address, 128);
  return { signal, code: info.getInt32(8, true), pid: info.getInt32(16, true), value: info.getBigUint64(24, true) };
};
define(138, 'rt_sigqueueinfo', function ({ process }, pid, signal, info) {
  this.send(this.processes.get(pid) ?? fail('SRCH'), queued(this, process, signal, info));
});
define(240, 'rt_tgsigqueueinfo', function ({ process }, pid, tid, signal, info) {
  const thread = this.threads.get(tid);
  if (thread?.process.pid !== pid) fail('SRCH');
  this.send(thread, queued(this, process, signal, info));
});
define(153, 'times', () => Math.floor(performance.now() / 10));
define(154, 'setpgid', function ({ process }, pid, group) { (pid ? this.processes.get(pid) : process).group = group || pid || process.pid; });
define(155, 'getpgid', function ({ process }, pid) { return (pid ? this.processes.get(pid) ?? fail('SRCH') : process).group; });
define(156, 'getsid', ({ process }) => process.session);
define(157, 'setsid', ({ process }) => (process.session = process.group = process.pid));
define(160, 'uname', function ({ process }, to) {
  this.bytes(process, to, 390).fill(0);
  ['Linux', 'mock', '6.12.0', '#1', process.program && 'aarch64', ''].forEach((text, index) => this.bytes(process, to + index * 65, text.length).set(Buffer.from(text)));
});
define(163, 'getrlimit', function ({ process }, which, to) { this.bytes(process, to, 16).fill(0xff); });
define(165, 'getrusage', function ({ process }, who, to) { this.bytes(process, to, 144).fill(0); });
define(166, 'umask', function ({ process }, mask) { const before = process.umask; process.umask = mask & 0o777; return before; });
define(167, 'prctl', () => fail('INVAL'));
define(169, 'gettimeofday', function ({ process }, to) {
  const view = this.view(process, to, 16);
  view.setBigInt64(0, BigInt(Math.floor(Date.now() / 1000)), true);
  view.setBigInt64(8, BigInt((Date.now() % 1000) * 1000), true);
});
define(172, 'getpid', ({ process }) => process.pid);
define(173, 'getppid', ({ process }) => process.parent?.pid ?? 0);
for (const [number, name] of [[174, 'getuid'], [175, 'geteuid'], [176, 'getgid'], [177, 'getegid']]) define(number, name, () => 0);
define(178, 'gettid', ({ tid }) => tid);
define(179, 'sysinfo', function ({ process }, to) {
  this.bytes(process, to, 112).fill(0);
  const view = this.view(process, to, 112);
  for (const at of [32, 40]) view.setBigUint64(at, 1n << 31n, true);
  view.setUint16(80, 1, true);
  view.setUint32(104, 1, true);
});
define(221, 'execve', function (thread, path, args, env) {
  const { process } = thread;
  const all = [this.string(process, path), this.strings(process, args), this.strings(process, env)];
  if (!process.isVforkChild) {
    const { memory } = process;
    const before = [...process.threads];
    try {
      this.load(process, ...all);
    } catch (error) {
      process.memory = memory;
      throw error;
    }
    // The locks are in the memory from before.
    const { memory: newMemory } = process;
    process.memory = memory;
    before.forEach((other) => this.leaveLocks(other));
    process.memory = newMemory;
    this.afterLoad(process, thread);
    for (const other of before) {
      other.isOver = true;
      other.stop?.();
      process.threads.delete(other);
      if (this.threads.get(other.tid) === other) this.threads.delete(other.tid);
      void other.worker.terminate();
    }
    return later;
  }
  // The child gets a worker of its own, and this thread is the parent again.
  const parentMemory = process.memory;
  process.threads.delete(thread);
  try {
    this.load(process, ...all);
  } catch (error) {
    process.memory = parentMemory;
    process.threads.add(thread);
    throw error;
  }
  this.afterLoad(process, thread);
  this.leaveVfork(thread);
  return process.pid;
});
// Here, a file that is mapped as shared has its contents in the shared memory only.
define(227, 'msync', () => 0);
define(260, 'wait4', function (thread, pid, status, options) {
  const { process } = thread;
  pid = int(pid);
  const matches = (child) => pid === -1 || (pid > 0 ? child.pid === pid : child.group === (pid ? -pid : process.group));
  if (![...process.children].some(matches)) fail('CHILD');
  const look = () => {
    const found = [...process.children].find((child) => matches(child) && child.status !== undefined);
    if (!found) return options & 1 ? 0 : [...process.children].some(matches) ? undefined : -E.CHILD;
    if (status) this.view(process, status, 4).setInt32(0, found.status >= 256 ? found.status - 256 : found.status << 8, true);
    this.reap(found);
    return found.pid;
  };
  return this.wait(thread, { waiting: process.waiters }, false, look);
});
define(95, 'waitid', function (thread, kind, id, info, options) {
  const { process } = thread;
  const [NOHANG, STOPPED, EXITED, CONTINUED, NOWAIT] = [1, 2, 4, 8, 0x1000000];
  if (!(options & (STOPPED | EXITED | CONTINUED)) || kind > 2) fail('INVAL');
  const matches = (child) => kind === 0 || (kind === 1 ? child.pid : child.group) === (id || process.group);
  const children = () => [...process.children].filter(matches);
  const put = (values) => {
    if (!info) return;
    this.bytes(process, info, 128).fill(0);
    values.forEach(([at, value]) => this.view(process, info, 128).setInt32(at, value, true));
  };
  if (!children().length) fail('CHILD');
  const look = () => {
    const found = children().find((child) => child.status !== undefined && options & EXITED);
    if (!found) {
      if (!(options & NOHANG)) return children().length ? undefined : -E.CHILD;
      put([]);
      return 0;
    }
    const { status, pid } = found;
    put([[0, SIG.CHLD], [8, status >= 256 ? 2 : 1], [16, pid], [24, status & 0xff]]);
    if (!(options & NOWAIT)) this.reap(found);
    return 0;
  };
  return this.wait(thread, { waiting: process.waiters }, false, look);
});
define(261, 'prlimit64', function ({ process }, pid, which, value, old) {
  if (old) {
    this.bytes(process, old, 16).fill(0xff);
    if (which === 3) this.view(process, old, 8).setBigUint64(0, 8n << 20n, true);
    if (which === 7) [0, 8].forEach((at) => this.view(process, old + at, 8).setBigUint64(0, 1024n, true));
  }
});
define(278, 'getrandom', function ({ process }, to, size) {
  this.bytes(process, to, size).set(randomFillSync(new Uint8Array(size)));
  return size;
});
define(279, 'memfd_create', function ({ process }, name, flags) {
  const entry = new Entry('file', 0o777, { isMemory: true });
  return this.addDescriptor(process, new File(entry, 2, `/memfd:${this.string(process, name)} (deleted)`), !!(flags & 1));
});

let lastMemory = 0;
const memoryNumbers = new WeakMap();
Object.assign(MockKernel.prototype, {
  memoryNumber({ memory }) {
    if (!memoryNumbers.has(memory)) memoryNumbers.set(memory, ++lastMemory);
    return memoryNumbers.get(memory);
  },
  /** A new program begins with default handlers, and without some of the files. */
  afterLoad(process, thread) {
    for (const [fd, { closes }] of [...process.files]) if (closes) this.close(process, fd);
    for (const [signal, { handler }] of [...process.actions]) if (handler !== 1n) process.actions.delete(signal);
    const [started] = [...process.threads].slice(-1);
    started.blocked = thread.oldBlocked ?? thread.blocked;
  },
  /** The thread belongs to the parent again. */
  leaveVfork(thread) {
    const { process } = thread;
    const { parent, tid } = process.isVforkChild;
    process.threads.delete(thread);
    if (this.threads.get(thread.tid) === thread) this.threads.delete(thread.tid);
    process.isVforkChild = undefined;
    parent.away.delete(thread);
    parent.threads.add(thread);
    thread.process = parent;
    thread.tid = tid;
    this.threads.set(tid, thread);
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const options = { root: new Entry('folder', 0o755) };
  while (args[0]?.startsWith('--')) {
    const option = args.shift();
    if (option === '--strace') options.strace = true;
    else if (option === '--move') options.moveEvery = Number(args.shift());
    else if (option === '--root') options.root = readTar(args.shift());
    else if (option === '--emulator') options.emulator = args.shift();
    // A program from outside: `--add FILE` puts it at /FILE.
    else if (option === '--add') {
      const path = args.shift();
      const data = readFileSync(path);
      options.root.children.set(path.split('/').at(-1), new Entry('file', 0o755, { data, size: data.length }));
    } else throw new Error(`There is no option ${option}`);
  }
  const kernel = new MockKernel({ ...options, onOutput: (name, bytes) => process[name === 1 ? 'stdout' : 'stderr'].write(bytes) });
  const { code, signal, problems, moves } = await kernel.run(args);
  for (const problem of problems) console.error(problem);
  if (moves) console.error(`It was moved ${moves} times.`);
  if (signal) console.error(`It was ended by signal ${signal}.`);
  process.exit(code ?? 128 + signal);
}
