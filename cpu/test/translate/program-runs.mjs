// Runs random programs as translated code, and compares what they leave behind with what a real CPU had.
// See programs.mjs. Works in Node and in Chrome.
import { Difference, Differential, hex } from './differential.mjs';
import {
  BREAK, CAN_CHANGE, COUNT, EACH_TARGET, fetchModules, INTERPRET, INTERRUPT, LEAVE_OUT, LOOKUP, MISSING, NZCV, randomNumbers, SHARED_MODE,
  slotOf, Trial, UNDEFINED, UNUSUAL, UNWIND,
} from './trial.mjs';

/** What a real CPU had: numbers with 32 bits, as cpu/crates/arm64/examples/programs writes them. */
export class Expected {
  constructor(bytes) {
    [this.fingerprint, this.first, this.count, ...this.digests] = new Uint32Array(bytes);
    if (this.digests.length !== this.count) throw new Error('The numbers from the real CPU are not complete');
  }
}

/** How much data a program has, from cpu/crates/trial/src/program. */
const DATA_SIZE = 0x1_0000;

export class Programs {
  constructor(modules) {
    this.modules = modules;
    this.totals = { programs: 0, modules: 0, bytes: 0, entered: 0, interpreted: 0, unusual: 0, left: 0 };
    this.#start();
  }

  // Translations of code that can change leave something behind in the module's memory.
  #start() {
    this.trial = new Trial(this.modules);
    this.used = 0;
  }

  /** Has the generator changed since the real CPU has run its programs? */
  check(expected) {
    if (this.trial.exports.fingerprint() >>> 0 !== expected.fingerprint) {
      throw new Error('These numbers give other programs now. Record them again: node cpu/test/translate/programs.mjs --record');
    }
  }

  /** The things about a program that are different each time. */
  static how(number, { sharedData, changesCode }) {
    const random = randomNumbers(number);
    return {
      random,
      options: (random(2) === 0 ? COUNT : 0) | (sharedData ? SHARED_MODE : 0) | (changesCode || random(4) === 0 ? CAN_CHANGE : 0) |
        (random(4) === 0 ? LEAVE_OUT : 0) | (random(4) === 0 ? EACH_TARGET : 0),
      fuel: [0, 0, 1, 20, 300][random(5)],
    };
  }

  load(trial, number) {
    const info = new Uint32Array(trial.memory.buffer, trial.exports.load_program(BigInt(number)), 5);
    const [code, size, changesCode, data, sharedData] = info;
    trial.setFlag(0);
    return { code, size, changesCode, data, sharedData };
  }

  /** Runs a program. Says what is wrong with it, if anything is. */
  problem(number, expected) {
    try {
      const digest = this.run(number);
      return digest === expected ? '' : `the real CPU had ${hex(expected)} at the end, and translated code ${hex(digest)}`;
    } catch (error) {
      // Whatever has happened, the next program begins with new memory.
      this.used = Infinity;
      return error.stack;
    }
  }

  /** Runs a program. Returns a number for what it has left behind. */
  run(number) {
    if (++this.used > 3000) this.#start();
    const { trial, totals } = this;
    const { exports } = trial;
    const program = this.load(trial, number);
    const { code, size } = program;
    this.changesCode = program.changesCode !== 0;
    const { random, options, fuel } = Programs.how(number, program);
    const isOutside = () => trial.pc < code || trial.pc >= code + size || (trial.pc & 3) !== 0;
    /** Some instructions in the interpreter. The program has ended when it jumps to where it has no code. */
    const interpret = (count) => {
      for (let i = 0; i < count && !isOutside(); i++) {
        const exit = exports.interpret(1n);
        if (exit !== LOOKUP) return exit;
      }
      return LOOKUP;
    };
    trial.slots.clear(slotOf(code), size / 4);
    exports.forget_seen();
    if (options & LEAVE_OUT) for (let at = code; at < code + size; at += 4) if (random(2) === 0) exports.see(at);
    totals.programs++;
    for (let entered = 0; entered < 1_000_000; entered++) {
      if (isOutside()) return exports.digest(LOOKUP) >>> 0;
      let exit;
      if (random(100) === 0) {
        // The interpreter does a part of it, as in the emulator.
        exit = interpret(1 + random(30));
        totals.interpreted++;
      } else {
        // Now and then, there is a check-in or no room.
        if (random(50) === 0) trial.setFlag(1);
        const entry = trial.pc;
        exports.see(entry);
        const result = trial.enter(entry, random(20) === 0 ? random(100) - 50 : 200_000);
        trial.setFlag(0);
        trial.pc = result.pc;
        ({ exit } = result);
        totals.entered++;
        if (exit === MISSING) {
          if (result.pc === entry) this.#translate(random, code, size, options, fuel);
          continue;
        }
        if (exit === UNUSUAL || exit === INTERPRET) {
          // Numbers are rounded in another way, or nothing was inexact yet. Or an address has a tag.
          totals[exit === UNUSUAL ? 'unusual' : 'left']++;
          exit = interpret(1 + random(40));
        }
      }
      if (exit === BREAK || exit === UNDEFINED) return exports.digest(exit) >>> 0;
      if (![LOOKUP, INTERRUPT, UNWIND].includes(exit)) throw new Error(`Program ${number} came back with ${exit}`);
    }
    throw new Error(`Program ${number} never ends. The real CPU had a result.`);
  }

  #translate(random, code, size, options, fuel) {
    const { trial, totals } = this;
    const targets = [trial.pc, ...Array.from({ length: random(4) }, () => code + 4 * random(size / 4))];
    const module = trial.translate(targets, code, code + size, options, fuel);
    trial.install(module);
    totals.modules++;
    totals.bytes += module.length;
  }

  /** Why was a program wrong? Compares it with the interpreter step by step. */
  explain(number) {
    const differential = new Differential(this.modules);
    const program = this.load(differential.one, number);
    this.load(differential.two, number);
    const { code, size, data, sharedData } = program;
    const { random, options, fuel } = Programs.how(number, program);
    const how = { random, seed: number, ranges: sharedData ? [data, sharedData] : [data], options: options | COUNT, fuel, maxInstructions: 1e6 };
    try {
      differential.run(code, size, how);
    } catch (error) {
      if (!(error instanceof Difference)) throw error;
      return { differential, error, text: error.message };
    }
    return { differential, isSame: true, text: 'The interpreter does the same as translated code here, but the real CPU does something else.' };
  }

  /** The first instruction that the interpreter runs differently as wasm, or the first address where something else is at the end. `trace` comes from `programs trace` on a real CPU. */
  firstDifference(number, trace) {
    this.#start();
    const { trial } = this;
    const program = this.load(trial, number);
    const registers = () => [
      ...Array.from({ length: 32 }, (_, i) => [`x${i}`, trial.x(i)]),
      ...Array.from({ length: 32 }, (_, i) => [`v${i}`, trial.v(i)]),
      ...['nzcv', 'fpcr', 'fpsr'].map((name, i) => [name, trial.view.getUint32(NZCV + 4 * i, true)]),
    ].map(([name, value]) => `${name} = ${value.toString(16)}`);
    const [count] = trace;
    for (const [step, digest] of trace.subarray(1, 1 + count).entries()) {
      const { pc } = trial;
      const [word] = new Uint32Array(trial.memory.buffer, pc, 1);
      const before = registers();
      trial.exports.interpret(1n);
      if (trial.exports.digest_registers() >>> 0 === digest) continue;
      const changed = registers().filter((text, i) => text !== before[i]);
      return `After ${step} others, the instruction ${word.toString(16)} at ${hex(pc)} is wrong.\nBefore:\n  ${before.join('\n  ')}\nAfter, but wrong:\n  ${changed.join('\n  ')}`;
    }
    const { code, size, data, sharedData } = program;
    const ranges = [[code, (size + 7) & ~7], [data, DATA_SIZE], ...(sharedData ? [[sharedData, DATA_SIZE]] : [])];
    const places = ranges.flatMap(([start, length]) => Array.from({ length: length / 4 }, (_, i) => start + 4 * i));
    const expected = trace.subarray(1 + count);
    const wrong = places.flatMap((at, i) => {
      const [value] = new Uint32Array(trial.bytes(at, 4).slice().buffer);
      return value === expected[i] ? [] : `  ${hex(at)}: ${hex(value)}, but ${hex(expected[i])} on the real CPU`;
    });
    return `All ${count} instructions have the right registers. At the end, ${wrong.length} of ${places.length} words in memory are wrong:\n${wrong.slice(0, 50).join('\n')}`;
  }
}

/** Runs programs for some time, or all of them. Explains the first one that is wrong, and lists the others. */
export function runPrograms(modules, expected, { seconds = Infinity, only }) {
  const programs = new Programs(modules);
  programs.check(expected);
  const start = performance.now();
  const { first, digests } = expected;
  let index = only === undefined ? 0 : only - first;
  const end = only === undefined ? digests.length : index + 1;
  const wrong = { 'that change their code': [], 'that do not': [] };
  let result = { text: '' };
  for (; index < end && performance.now() - start < seconds * 1000; index++) {
    if (digests[index] === 0) continue;
    const number = first + index;
    const problem = programs.problem(number, digests[index]);
    if (!problem) continue;
    wrong[programs.changesCode ? 'that change their code' : 'that do not'].push(number);
    if (result.text) continue;
    const explanation = programs.explain(number);
    result = { ...explanation, number, text: `Program ${number}: ${problem}\n${explanation.text}\n` };
  }
  const isFine = !result.text;
  for (const [which, numbers] of Object.entries(wrong)) {
    if (numbers.length) result.text += `${numbers.length} programs ${which} are wrong: ${numbers.slice(0, 20).join(' ')}\n`;
  }
  return { ...result, isFine, text: `${result.text}${isFine ? 'ok' : 'WRONG'}: programs ${first} to ${first + index - 1}, ${JSON.stringify(programs.totals)}` };
}

/** In a worker of Chrome. */
export async function runInChrome({ url, ...how }) {
  const [modules, bytes] = await Promise.all([fetchModules(), fetch(url).then((response) => response.arrayBuffer())]);
  const { text, isFine } = runPrograms(modules, new Expected(bytes), how);
  return { text, isFine };
}
