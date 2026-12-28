// Compares random programs before and after the loader has changed them, while
// they are saved and rebuilt at random moments. Started by scripts/fuzz.mjs.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { StackSaver } from '../../web/stack-saver.js';
import { changeProgram, root } from './loader.mjs';

// Random programs may use as much memory as they like. That must hit a limit of
// ours, and not the PC's.
if (!process.env.LIMITED) throw new Error('use scripts/fuzz.mjs, which limits the memory');
const MOST_MEMORY = 1 << 30;

const only = process.argv[2];
const folder = join(root, 'build', 'random');

/** Frees memory now and then, and stops everything if that does not help. */
function checkMemory() {
  gc();
  const used = process.memoryUsage().rss;
  if (used > MOST_MEMORY) throw new Error(`stopped, because this uses ${(used / 2 ** 30).toFixed(1)} GB of memory`);
  return used;
}

function randomNumbers(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 15), z | 1);
    z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
    return ((z ^ (z >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Everything that can be seen of a program after it has run */
function result(exports, memory, end) {
  const globals = Object.entries(exports)
    .filter(([, value]) => value instanceof WebAssembly.Global)
    .map(([name, global]) => {
      try {
        const { value } = global;
        return `${name}=${['object', 'function'].includes(typeof value) ? 'reference' : value}`;
      } catch {
        return `${name}=?`; // A vector
      }
    });
  return { end, globals: globals.sort().join(' '), memory: Buffer.from(memory.buffer) };
}

const same = (a, b) => a.end === b.end && a.globals === b.globals && a.memory.equals(b.memory);

function describe(error) {
  if (error instanceof WebAssembly.Exception) return 'an exception';
  if (error instanceof RangeError) return 'overflow';
  return String(error);
}

function runOriginal(module, name) {
  const { exports } = new WebAssembly.Instance(module);
  const memory = Object.values(exports).find((value) => value instanceof WebAssembly.Memory);
  try {
    exports[name]();
    return result(exports, memory, 'done');
  } catch (error) {
    return result(exports, memory, describe(error));
  }
}

let saves = 0;
// The generator ends every program after 400 steps.
const MOST_CHECKINS = 5000;
function runChanged(module, report, name, { chance, fresh, random }) {
  let checkins = 0;
  const flags = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  new Uint8Array(flags.buffer)[8] = 1; // Every check calls the kernel.
  const start = (pages) => {
    const saver = new StackSaver({ grow: false });
    const { min, max } = report.meta.memory;
    const memory = new WebAssembly.Memory({ initial: pages ?? min, maximum: max ?? 65536 });
    const { exports } = new WebAssembly.Instance(module, {
      env: { memory },
      cauldron: {
        ...saver.imports, flags, flag: 8,
        checkin() {
          if (++checkins > MOST_CHECKINS) throw new Error('this program never ends');
          if (saver.rebuilding) saver.arrived();
          else if (random() < chance) saver.begin();
        },
      },
    });
    saver.attach(memory, exports, report.meta.globalsBytes);
    return { saver, memory, exports };
  };
  let program = start();
  try {
    let state = program.saver.run(program.exports[name]);
    while (state) {
      saves++;
      if (fresh) {
        const next = start(program.memory.buffer.byteLength / 65536);
        new Uint8Array(next.memory.buffer).set(new Uint8Array(program.memory.buffer));
        program = next;
        program.saver.restoreGlobals(state);
      }
      state = program.saver.rebuild(state);
    }
    return result(program.exports, program.memory, 'done');
  } catch (error) {
    return result(program.exports, program.memory, describe(error));
  }
}

const totals = { programs: 0, runs: 0, refused: {}, skipped: 0, failures: 0, ends: {} };
const fail = (file, what) => {
  totals.failures++;
  if (totals.failures <= 12) console.log(`FAILED  ${file}: ${what}`);
};
const files = only ? [only] : readdirSync(folder).sort((a, b) => parseInt(a) - parseInt(b));
let most = 0;
for (const [i, file] of files.entries()) {
  if (i % 10 === 0) most = Math.max(most, checkMemory());
  if (i % 100 === 99) console.log(`${i + 1} programs after ${process.uptime().toFixed(0)} s, ${saves} saves, ${totals.failures} failures`);
  const bytes = new Uint8Array(readFileSync(join(folder, file)));
  let original;
  try {
    original = new WebAssembly.Module(bytes);
    new WebAssembly.Instance(original);
  } catch {
    totals.skipped++; // For example, its data does not fit into its memory.
    continue;
  }
  totals.programs++;
  const names = WebAssembly.Module.exports(original).map((e) => e.name).filter((name) => /^run\d+$/.test(name));
  const random = randomNumbers(parseInt(file));
  for (const options of ['save=anywhere,entry=all', 'save=anywhere']) {
    let module, report;
    try {
      const changed = changeProgram(bytes, options);
      report = changed.report;
      module = new WebAssembly.Module(changed.wasm);
    } catch (error) {
      fail(file, `${options}: ${String(error).slice(0, 220)}`);
      continue;
    }
    if (report.stack.refused) {
      const reason = report.stack.refused.replace(/^function \d+: /, '');
      totals.refused[reason] = (totals.refused[reason] ?? 0) + 1;
    }
    for (const name of names) {
      const expected = runOriginal(original, name);
      totals.ends[expected.end] = (totals.ends[expected.end] ?? 0) + 1;
      if (expected.end === 'overflow') continue;
      for (const mode of [{ chance: 0 }, { chance: 0.05 }, { chance: 0.5 }, { chance: 0.3, fresh: true }]) {
        if ((mode.chance && report.stack.refused) || (mode.fresh && !file.includes('copyable'))) continue;
        const actual = runChanged(module, report, name, { ...mode, random });
        totals.runs++;
        if (!same(expected, actual)) {
          const what = expected.end !== actual.end ? `${expected.end} -> ${actual.end}`
            : expected.globals !== actual.globals ? 'different globals' : 'different memory';
          fail(file, `${options} ${name} ${JSON.stringify(mode)}: ${what}`);
          break;
        }
      }
    }
  }
}
console.log(`${totals.programs} programs, ${totals.runs} runs, ${saves} saves, ${totals.failures} failures`);
console.log(`at most ${(most / 2 ** 20).toFixed(0)} MB of memory`);
console.log('how the originals ended:', Object.entries(totals.ends).sort((a, b) => b[1] - a[1]).slice(0, 6)
  .map(([end, n]) => `${n}x ${end}`).join(', '));
if (totals.skipped) console.log(`${totals.skipped} skipped, because the original cannot start`);
for (const [reason, n] of Object.entries(totals.refused)) console.log(`${n}x no stack saving: ${reason}`);
process.exitCode = totals.failures ? 1 : 0;
