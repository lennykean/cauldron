// Measures one program. Works in Node and in Chrome.
import { Program } from './program.mjs';

/** Microseconds. In Node, those that this thread has worked: other programs matter less then. */
const now = globalThis.process?.threadCpuUsage
  ? () => { const { user, system } = process.threadCpuUsage(); return user + system; }
  : () => performance.now() * 1000;

export function measure(modules, elf, { name, size, rounds, countSteps = false, withInterpreter = false }) {
  const program = new Program(modules, elf, { countSteps });
  const times = [];
  let result;
  for (let round = 0; round < rounds; round++) {
    const start = now();
    result = program.call(name, [size]);
    times.push(now() - start);
  }
  let interpreter;
  if (withInterpreter) {
    const start = now();
    program.call(name, [size], { isTranslated: false });
    interpreter = now() - start;
  }
  return { result: String(result), times, totals: program.totals, interpreter };
}
