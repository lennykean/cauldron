// Compares translated code with the interpreter. Two instances have the same program and the same data.
// One runs regions, the other the same number of instructions in the interpreter. Whenever a region comes
// back, both have to look the same: all registers, the flags, and the data. Works in Node and in Chrome.
import {
  BEHIND_MODE, CALL, CAN_CHANGE, COUNT, DOUBTS, EACH_TARGET, EXIT_INFO, FAR_MODE, FIRST_BEHIND, FIRST_NAME, FPSR, INTERPRET, JUMP,
  KNOW_JUMPS, LEAVE_OUT, LOOKUP, MISSING, NAME_BITS, NAMES_MODE, NZCV, randomNumbers, SHARED, SHARED_MODE, slotOf, Trial, UNUSUAL, UNWIND, V, X,
} from './trial.mjs';

const CODE = 0x40_0000;
const DATA = 0x80_0000;
const DATA_SIZE = 0x1_0000;
/** Far from the first page of the shared memory: the interpreter refuses to touch the flags there. */
const SHARED_DATA = SHARED + 0x20_0000;
/** For programs that have memory of their own behind the shared window. */
const DATA_BEHIND = FIRST_BEHIND + 0x20_0000;
/** Where far addresses lead that the program does not have. */
const NOWHERE = 0xfc00_0000;

/** What `EXIT_INFO` has if a region asks the interpreter for another reason than an address. */
const NO_REGION = 1;

const SP = 31;
/** The registers that random programs use for addresses. */
const BASES = [26, 27, 28, SP];

/** Flags in FPSR. */
const INVALID = 1;
const UNDERFLOW = 8;

/** A translation that is wrong. It has everything that helps to find out why. */
export class Difference extends Error {
  constructor(text, details) {
    super(text);
    Object.assign(this, details);
  }
}

export class Differential {
  constructor(modules, { onLog, isBehind = false, hasNames = false, hasFar = isBehind } = {}) {
    this.one = new Trial(modules, { onLog });
    this.two = new Trial(modules, { onLog });
    this.isBehind = isBehind;
    this.data = isBehind ? DATA_BEHIND : DATA;
    if (isBehind) for (const trial of [this.one, this.two]) trial.exports.begin_behind();
    this.hasNames = hasNames;
    if (hasNames) for (const trial of [this.one, this.two]) trial.exports.begin_names();
    this.hasFar = hasFar;
    if (hasFar) for (const trial of [this.one, this.two]) trial.beginFar(this.data);
    const compare = (one, two) => new WebAssembly.Instance(modules['compare.wasm'], { one: { memory: one }, two: { memory: two } }).exports;
    this.own = compare(this.one.memory, this.two.memory);
    this.shared = compare(this.one.shared, this.two.shared);
    this.totals = { programs: 0, modules: 0, bytes: 0, entered: 0, instructions: 0, traps: 0, unusual: 0, left: 0, faults: 0 };
  }

  /** Runs the random program with this number. Throws a `Difference` if something is wrong. */
  random(seed) {
    const { one, own, shared } = this;
    const random = randomNumbers(seed);
    const isShared = random(this.hasNames ? 2 : 4) === 0;
    this.usesNames = this.hasNames && isShared;
    const limit = [30, 100, 400, 1500][random(4)];
    const { data } = this;
    const length = one.exports.generate(BigInt(seed), CODE, limit, data, isShared ? SHARED_DATA : 0);
    own.copy(CODE, 4 * length);
    own.copy(data, DATA_SIZE);
    if (isShared) shared.copy(SHARED_DATA - SHARED, DATA_SIZE);
    this.totals.programs++;
    this.run(CODE, 4 * length, {
      random,
      seed,
      ranges: isShared ? [data, SHARED_DATA] : [data],
      options: COUNT | (this.isBehind ? BEHIND_MODE : 0) | (isShared ? SHARED_MODE : 0) | (this.usesNames ? NAMES_MODE : 0) | (this.hasFar ? FAR_MODE : 0) | (random(4) === 0 ? CAN_CHANGE : 0) | (random(2) ? LEAVE_OUT : 0)
        | (random(4) === 0 ? EACH_TARGET : 0) | (random(3) ? KNOW_JUMPS : 0) | (random(3) ? DOUBTS : 0),
      fuel: [0, 1, 20, 300][random(4)],
      maxInstructions: 20_000,
    });
  }

  /** Runs the program that is in the memory of both, from the current state of the first one. */
  run(code, size, { random, seed, ranges, options, fuel, maxInstructions }) {
    const { one, two, own } = this;
    own.copy(one.state, 896);
    one.setFlag(0);
    two.setFlag(0);
    // The last program can be longer, and its regions can have code that is now overwritten.
    one.slots.clear(slotOf(code), Math.max(size, this.lastSize ?? 0) / 4);
    this.lastSize = size;
    one.exports.forget_seen();
    const seen = 1 + random(4);
    for (let i = 0; i < size / 4; i++) if (random(4) < seen) one.exports.see(code + 4 * i);
    this.guessJumps(code, size, random);
    this.guessDoubts(code, size, random);
    const entries = new Set();
    const details = { seed, code, size, options, fuel };
    // Regions do not write flags that nobody can read any more.
    const mayDropFlags = (pc) => !(options & CAN_CHANGE) && one.exports.are_flags_dead(pc, code, code + size) !== 0;
    let missed = -1;
    let idle = 0;
    // A stack without an end overwrites the code. The interpreter stops there, and a region goes on.
    const before = two.bytes(code, size).slice();
    const hasLostCode = () => two.bytes(code, size).some((byte, i) => byte !== before[i]);
    for (let instructions = 0; instructions < maxInstructions;) {
      const entry = one.pc;
      one.exports.see(entry);
      const [jump, target] = [one.view.getUint32(JUMP, true), one.view.getUint32(JUMP + 4, true)];
      if (target === entry) one.exports.note_jump(jump, target);
      if (entry < code || entry >= code + size || entry & 3) return;
      // Now and then, there is a check-in or no room, and code that can change does.
      if (random(50) === 0) one.setFlag(1);
      const room = random(20) === 0 ? -1 : random(5) === 0 ? random(2000) : 200_000;
      if (options & CAN_CHANGE && random(20) === 0) {
        one.exports.change(code + 4 * random(size / 4), 4);
        missed = -1;
      }
      let result;
      try {
        result = one.enter(entry, room);
      } catch (error) {
        if (!(error instanceof WebAssembly.RuntimeError)) throw error;
        // The program is wrong, but then it has to be wrong in the interpreter too. The region looks at an address
        // after some loads, so it may not have counted the last instructions yet.
        this.totals.traps++;
        try {
          two.exports.interpret(one.count + 200n);
        } catch {
          return;
        }
        if (hasLostCode()) return;
        throw new Difference(`Only the translation traps: ${error.stack}`, { ...details, entry });
      }
      one.setFlag(0);
      one.pc = result.pc;
      const count = one.count;
      instructions += Number(count);
      if (count > 0n) missed = -1;
      if (++idle > 1000 && count === 0n) throw new Difference(`Nothing happens at ${hex(entry)}, only exit ${result.exit}`, { ...details, entry });
      if (count > 0n) idle = 0;
      this.totals.entered++;
      this.totals.instructions += Number(count);
      let exit;
      try {
        exit = two.exports.interpret(count);
      } catch (error) {
        // Regions take the stack pointer for right. But a random jump can go straight to the instruction that sets it.
        if (this.isImpossible(two.x(SP))) return;
        if (BASES.some((register) => this.canGoUnnoticed(two.x(register)))) return;
        throw new Difference(`Only the interpreter traps, at ${hex(two.pc)}, within ${count} instructions from ${hex(entry)}: ${error.message}`, { ...details, entry });
      }
      const goesOn = [LOOKUP, MISSING, UNUSUAL, UNWIND, INTERPRET].includes(result.exit);
      const wrong = this.compare(goesOn ? LOOKUP : result.exit, exit, ranges, mayDropFlags(result.pc));
      if (wrong.length && hasLostCode()) return;
      if (wrong.length) throw new Difference(`After ${count} instructions from ${hex(entry)}:\n  ${wrong.join('\n  ')}`, { ...details, entry });
      if (!goesOn && result.exit !== CALL) return;
      if (result.exit === UNUSUAL) {
        // Rounding is different from usual, or nothing was inexact yet. The interpreter runs a longer piece, as
        // in the emulator.
        for (let left = 1 + random(40); left > 0; left--) {
          if (!this.interpretOne(one.pc, details, ranges, mayDropFlags)) return;
          instructions++;
        }
        this.totals.unusual++;
        idle = 0;
        continue;
      }
      if (result.exit === INTERPRET) {
        // The next instruction has an address that no program can have, or one with a tag. Everything has to be
        // as in front of this instruction, even if it breaks the program.
        this.totals.left++;
        const region = one.view.getUint32(EXIT_INFO, true);
        if (region !== NO_REGION && !entries.has(region)) throw new Difference(`No region has the entry ${hex(region)}`, { ...details, entry });
        // The dispatcher only does this if the interpreter goes on. But a region has to be right anyway.
        if (region !== NO_REGION && random(4) === 0) {
          one.exports.doubt(one.pc, this.registersWithoutAddress());
          one.slots.clear(slotOf(region));
        }
        if (!this.interpretOne(one.pc, details, ranges, mayDropFlags)) {
          this.totals.faults++;
          return;
        }
        instructions++;
        idle = 0;
        continue;
      }
      if (result.exit !== MISSING || count !== 0n || result.pc !== entry) continue;

      // There is no region for this address.
      if (missed === entry) throw new Difference(`The region for ${hex(entry)} says that it is missing`, { ...details, entry });
      const others = options & EACH_TARGET ? 40 : 4;
      const targets = [entry, ...Array.from({ length: random(others) }, () => code + 4 * random(size / 4))];
      const module = one.translate(targets, code, code + size, options, fuel);
      if (!module.length || !this.regionsOf(module).includes(entry)) {
        // It begins with something for the interpreter.
        if (!this.interpretOne(entry, details, ranges, mayDropFlags)) return;
        instructions++;
        continue;
      }
      details.module = module;
      this.totals.modules++;
      this.totals.bytes += module.length;
      missed = entry;
      this.regionsOf(module).forEach((region) => entries.add(region));
      try {
        one.install(module);
      } catch (error) {
        throw new Difference(error.message, { ...details, entry });
      }
    }
  }

  /**
   * Says where the indirect jumps of the program have gone, although they have not. Translated code has to be right
   * no matter what it knows about that.
   */
  guessJumps(code, size, random) {
    const { one } = this;
    one.view.setBigUint64(JUMP, 0n, true);
    one.exports.forget_jumps();
    const instructions = new Uint32Array(one.memory.buffer, code, size / 4);
    const isJump = (i) => (i & 0xffff_fc1f) >>> 0 === 0xd61f_0000;
    const count = [0, 1, 3, 12, 60][random(5)];
    for (let i = 0; i < size / 4; i++) {
      if (!isJump(instructions[i])) continue;
      // `br` is often behind the code that says where it goes, so near targets are more likely.
      for (let n = random(count + 1); n > 0; n--) {
        const target = random(2) ? random(size / 4) : (i + random(40)) % (size / 4);
        one.exports.note_jump(code + 4 * i, code + 4 * target + (random(50) === 0 ? 2 : 0));
      }
    }
  }

  /** The same for registers that perhaps are no addresses at some places, although the code uses them as such. */
  guessDoubts(code, size, random) {
    const { one } = this;
    one.exports.forget_doubts();
    const share = [0, 0, 20, 100][random(4)];
    for (let i = 0; i < size / 4; i++) {
      if (random(100) < share) one.exports.doubt(code + 4 * i, random(2) ? 0xffff_ffff : random(2 ** 32));
    }
  }

  /** Is this no address that the program can have? With a tag in the top byte, it is not one either. */
  isImpossible(address) {
    if (this.nameOf(address) || this.isFar(address)) return false;
    return address < 0x1_0000n || address > 0xffff_ffffn;
  }

  isFar(address) {
    return this.hasFar && address >= 2n ** 32n && address < 2n ** 47n;
  }

  /** Is this another name for a place in the shared memory? */
  nameOf(address) {
    const place = address & ~NAME_BITS;
    return this.usesNames && address >= FIRST_NAME && place >= SHARED && place <= 0xffff_ffffn;
  }

  /**
   * Is this an address where a region does not notice every mistake? It ignores small distances, so an access can
   * be right below the first address that a program can have. With the bits of a name, a place outside of the shared memory is one that only the
   * interpreter refuses.
   */
  canGoUnnoticed(address) {
    if (this.usesNames && address >= FIRST_NAME && !(address & ~NAME_BITS & ~0xffff_ffffn)) return true;
    // Only the interpreter sees that the shared window or the first pages are at this place.
    if (this.hasFar && address >= 2n ** 32n - 0x1000n && address < 2n ** 47n + 0x1_0000n) {
      const place = this.two.exports.place_of_far(BigInt.asIntN(64, address)) >>> 0;
      const NEAR = 0x1_0000;
      const isBehind = this.isBehind && place >= FIRST_BEHIND + NEAR && place < NOWHERE - NEAR;
      return place < 2 * NEAR || (place >= SHARED - NEAR && !isBehind);
    }
    return address >= 0x1_0000 && address < 0x1_0000 + 0x1000;
  }

  /** A bit for each register that does not hold an address that a program can have. */
  registersWithoutAddress() {
    let set = 0;
    for (let i = 0; i < 32; i++) {
      if (this.isImpossible(this.one.x(i))) set |= 1 << i;
    }
    return set >>> 0;
  }

  /** Runs one instruction in both interpreters. Returns whether the program goes on. */
  interpretOne(entry, details, ranges, mayDropFlags) {
    const [first, second] = [this.one, this.two].map((trial) => {
      try {
        return trial.exports.interpret(1n);
      } catch {
        return 'a trap';
      }
    });
    const wrong = this.compare(first, second, ranges, mayDropFlags(this.one.pc));
    if (wrong.length) throw new Difference(`The interpreter differs from itself at ${hex(entry)}:\n  ${wrong.join('\n  ')}`, { ...details, entry });
    return first === LOOKUP;
  }

  regionsOf(module) {
    // The first section is `regions`: its number, its length with one or two bytes, and the name with its length.
    const start = 8 + 1 + (module[9] & 0x80 ? 2 : 1) + 1 + 7;
    const end = 8 + 1 + (module[9] & 0x80 ? 2 + (module[9] & 0x7f) + (module[10] << 7) : 1 + module[9]);
    return [...new Uint32Array(module.slice(start, end).buffer)];
  }

  /** Lists everything that is different. */
  compare(exitOne, exitTwo, ranges, mayDropFlags) {
    const { one, two, own, shared } = this;
    const wrong = [];
    const check = (name, a, b) => {
      if (a !== b) wrong.push(`${name} is ${hex(a)}, and should be ${hex(b)}`);
    };
    // Translated code does not set all flags in FPSR, see arm64/src/translate/vector.rs. The rest of the
    // program goes on with the right ones.
    const [flags, right] = [one, two].map((trial) => trial.view.getUint32(FPSR, true));
    if ((flags | INVALID | UNDERFLOW) === (right | INVALID | UNDERFLOW) && !(flags & ~right)) one.view.setUint32(FPSR, right, true);
    check('the exit', exitOne, exitTwo);
    check('pc', one.pc, two.pc);
    if (!mayDropFlags) check('nzcv', one.exports.flags() >>> 0, two.view.getUint32(NZCV, true));
    if (own.difference(one.state + X, one.state + NZCV) !== -1) {
      for (let i = 0; i < 32; i++) check(i === 31 ? 'sp' : `x${i}`, one.x(i), two.x(i));
      const v = (trial, i) => trial.view.getBigUint64(V + 8 * i, true);
      for (let i = 0; i < 64; i++) check(`v${i >> 1}.d[${i & 1}]`, v(one, i), v(two, i));
    }
    for (const [name, offset] of [['fpcr and fpsr', 836], ['tpidr', 848], ['exclusive_address', 856], ['exclusive_value', 864], ['its upper half', 872]]) {
      check(name, one.view.getBigUint64(offset, true), two.view.getBigUint64(offset, true));
    }
    for (const range of ranges) {
      const [memory, start] = range >= SHARED && range < FIRST_BEHIND ? [shared, range - SHARED] : [own, range];
      const at = memory.difference(start, start + DATA_SIZE);
      if (at === -1) continue;
      const read = (trial) => hexBytes(trial.bytes(range + at - start, 16));
      wrong.push(`memory at ${hex(range + at - start)} is ${read(one)}, and should be ${read(two)}`);
    }
    return wrong;
  }
}

/** Runs random programs for some time, or a single one. Says how it went. */
export function runRandom(modules, { seconds = 0, seed, isBehind, hasNames, hasFar }) {
  const differential = new Differential(modules, { isBehind, hasNames, hasFar });
  const [start, first] = [performance.now(), seed];
  try {
    do {
      differential.random(seed);
      seed++;
    } while (performance.now() - start < seconds * 1000);
    return { differential, text: `ok: seeds ${first} to ${seed - 1}, ${JSON.stringify(differential.totals)}` };
  } catch (error) {
    const text = `seed ${seed}: ${error instanceof Difference ? error.message : error.stack}`;
    return { differential, text, error };
  }
}

export const hex = (n) => `0x${n.toString(16)}`;
const hexBytes = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(' ');
