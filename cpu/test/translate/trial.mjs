// One instance of the trial module (cpu/crates/trial) with a memory of its own. Works in Node and in
// Chrome.

export const SLOT_BASE = 8192;
export const SLOTS = 65_536;
export const slotOf = (pc) => SLOT_BASE + ((pc >>> 2) & (SLOTS - 1));

/** What a region returns, from docs/machine.md. */
export const LOOKUP = 0;
export const CALL = 1;
export const INTERRUPT = 2;
export const BREAK = 3;
export const UNDEFINED = 4;
export const MISSING = 7;
export const UNUSUAL = 8;
export const UNWIND = 9;
export const INTERPRET = 10;

/** Options of `translate`. */
export const SHARED_MODE = 1;
export const CAN_CHANGE = 2;
export const COUNT = 4;
export const LEAVE_OUT = 8;
export const EACH_TARGET = 16;
export const KNOW_JUMPS = 32;
export const DOUBTS = 64;
export const BEHIND_MODE = 128;
export const NAMES_MODE = 256;
export const FAR_MODE = 512;

/** Where the shared memory begins in the program's addresses. */
export const SHARED = 0xc000_0000;
/** Where it ends in a process that has memory of its own behind it. */
export const FIRST_BEHIND = 0xd000_0000;
/** Names of shared memory have addresses from here on. */
export const FIRST_NAME = 2 ** 36;
/** The bits that say which name of a place in the shared memory an address is, as `guest::NAME_BITS`. */
export const NAME_BITS = 0xfffn << 35n;
/** Where the bytes are that say what each page is for, as `guest::pages`. */
const PAGES = 0x0e90_0000;
/** The thread's check-in flag, in the shared memory. */
const FLAG = 64;

/** Offsets in the CPU state, from cpu/crates/arm64/src/state.rs. */
export const EXIT_INFO = 8;
export const JUMP = 20;
export const X = 64;
export const V = 320;
export const NZCV = 832;
export const FPSR = 840;
export const COUNTER = 896;

/** Random numbers for the decisions of a test. The result is a function that returns one below a limit. */
export function randomNumbers(seed) {
  let state = seed | 0;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % limit;
  };
}

/** The files that tests need, from cpu/dist/trial. */
export const files = ['trial.wasm', 'shared-memory.wasm', 'slots.wasm', 'compare.wasm'];

/** Loads them in Chrome. */
export async function fetchModules() {
  const load = async (name) => [name, await WebAssembly.compileStreaming(fetch(`/cpu/dist/trial/${name}`))];
  return Object.fromEntries(await Promise.all(files.map(load)));
}

export class Trial {
  /** `modules` has a compiled module for each name in `files`. */
  constructor(modules, {
    onLog = console.log,
    memory = new WebAssembly.Memory({ initial: 4096, maximum: 65_535, shared: true }),
    shared = new WebAssembly.Memory({ initial: 64, maximum: 16_384, shared: true }),
  } = {}) {
    Object.assign(this, { modules, memory, shared });
    const { exports: sharedMemory } = new WebAssembly.Instance(modules['shared-memory.wasm'], {
      env: { shared: this.shared },
      emulator: { memory: this.memory, __heap_base: new WebAssembly.Global({ value: 'i32' }, 0) },
    });
    this.jit = { install: () => 1, find: () => 0 };
    const { exports } = new WebAssembly.Instance(modules['trial.wasm'], {
      env: { memory: this.memory },
      'shared-memory': sharedMemory,
      jit: {
        install: (address, length) => this.jit.install(address, length),
        find: (pc) => this.jit.find(pc >>> 0),
        clear: () => this.slots.clear(SLOT_BASE, SLOTS),
      },
      host: { log: (address, length) => onLog(new TextDecoder().decode(this.bytes(address, length).slice())) },
    });
    this.exports = exports;
    this.table = exports.__indirect_function_table;
    if (this.table.length > SLOT_BASE) throw new Error('The module has too many functions of its own');
    this.slots = new WebAssembly.Instance(modules['slots.wasm'], { env: { memory: this.memory, table: this.table } }).exports;
    this.slots.grow(SLOT_BASE + SLOTS);
    this.state = exports.state();
    /** A view of the CPU state. The memory never grows here. */
    this.view = new DataView(this.memory.buffer, this.state, COUNTER + 8);
    this.imports = {
      env: { memory: this.memory, shared: this.shared, table: this.table, pages: PAGES, far: 0, refresh() {} },
      emulator: { ...exports, arm64_step: exports.counted_step },
    };
    this.setFlag(0);
  }

  /** From now on, far addresses can lead to the data. */
  beginFar(data) {
    this.imports.env.far = this.exports.begin_far(data);
  }

  bytes(address, length) {
    return address >= SHARED && address < FIRST_BEHIND
      ? new Uint8Array(this.shared.buffer, address - SHARED, length)
      : new Uint8Array(this.memory.buffer, address, length);
  }

  get pc() {
    return this.view.getUint32(0, true);
  }
  set pc(pc) {
    this.view.setBigUint64(0, BigInt(pc), true);
  }

  x(number) {
    return this.view.getBigUint64(X + 8 * number, true);
  }
  setX(number, value) {
    this.view.setBigUint64(X + 8 * number, value, true);
  }

  v(number) {
    const at = V + 16 * number;
    return (this.view.getBigUint64(at + 8, true) << 64n) | this.view.getBigUint64(at, true);
  }

  /** Tells the CPU where its flag is, and sets it. */
  setFlag(value) {
    this.view.setUint32(16, FLAG, true);
    new Int32Array(this.shared.buffer)[FLAG / 4] = value;
  }

  /** Translates the code between two addresses. Returns the module's bytes, which are empty if nothing works. */
  translate(targets, start, end, options, fuel = 0) {
    this.targets ??= this.exports.reserve(4 * 64);
    new Uint32Array(this.memory.buffer, this.targets, targets.length).set(targets);
    const result = this.exports.translate(this.targets, targets.length, start, end, options, fuel);
    const [address, length] = new Uint32Array(this.memory.buffer, result, 2);
    return this.bytes(address, length).slice();
  }

  /** Puts the regions of a module in the table. */
  install(bytes) {
    new WebAssembly.Instance(new WebAssembly.Module(bytes), this.imports);
  }

  /** Lets the dispatcher translate what is hot, as in the emulator. Counts what it does. */
  translateWhenHot({ countSteps = false } = {}) {
    const imports = countSteps ? this.imports : { ...this.imports, emulator: this.exports };
    const totals = { modules: 0, bytes: 0, ms: 0 };
    this.jit.install = (address, length) => {
      const start = performance.now();
      const bytes = this.bytes(address, length).slice();
      new WebAssembly.Instance(new WebAssembly.Module(bytes), imports);
      totals.modules++;
      totals.bytes += length;
      totals.ms += performance.now() - start;
      this.onInstall?.(bytes);
      return 0;
    };
    return totals;
  }

  /** Runs the region for an address. Returns why it came back, and where the program goes on. */
  enter(pc, room) {
    const result = this.exports.enter(slotOf(pc), pc, room);
    return { exit: Number(result >> 32n), pc: Number(result & 0xffff_ffffn) };
  }

  /** How many instructions the last region has run. */
  get count() {
    return this.view.getBigUint64(COUNTER, true);
  }
}
