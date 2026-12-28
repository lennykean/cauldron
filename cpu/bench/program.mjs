// Runs a function of a static arm64 program in the trial module. Works in Node and in Chrome.
import { readElf } from './elf.mjs';
import { Trial, X } from '../test/translate/trial.mjs';

const STACK_END = 0x0fff_fff0;
/** An address below the program. There is an instruction for a system call, which ends the run. */
const EXIT = 0x1_0000;
const CALL = 1;

export class Program {
  constructor(modules, elf, options) {
    const { parts, symbols } = readElf(elf);
    this.symbols = symbols;
    this.trial = new Trial(modules);
    this.totals = this.trial.translateWhenHot(options);
    const { trial } = this;
    trial.view.setUint32(28, 0, true);
    for (const { address, data } of parts) trial.bytes(address, data.length).set(data);
    trial.bytes(EXIT, 4).set([1, 0, 0, 0xd4]);
    const code = parts.find(({ isCode }) => isCode);
    trial.exports.set_code(code.address, code.address + code.size);
  }

  /** Calls a function with up to 8 numbers. Returns its result. */
  call(name, args, { isTranslated = true } = {}) {
    const { trial } = this;
    const { address } = this.symbols.get(name) ?? fail(`There is no function ${name}`);
    args.forEach((arg, i) => trial.view.setBigUint64(X + 8 * i, BigInt.asUintN(64, BigInt(arg)), true));
    trial.view.setBigUint64(X + 8 * 30, BigInt(EXIT), true);
    trial.view.setBigUint64(X + 8 * 31, BigInt(STACK_END), true);
    trial.pc = address;
    const exit = isTranslated ? trial.exports.run() : trial.exports.run_slowly();
    if (exit !== CALL || trial.pc !== EXIT + 4) fail(`${name} ended with exit ${exit} at 0x${trial.pc.toString(16)}`);
    return trial.x(0);
  }
}

const fail = (text) => { throw new Error(text); };
