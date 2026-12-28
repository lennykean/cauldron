// Measures the variants of one program.
import { readMeta } from './layout.js';
import { AsyncifySaver, StackSaver } from './stack-saver.js';
import { Exit, makeWasi } from './wasi.js';

const flags = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
const FLAG = 64;

/**
 * Runs a program once. With `count`, the flag stays set, so that every check calls
 * the kernel. With `saveAt`, the program is saved and rebuilt at that check.
 */
function run(module, { count = false, saveAt = 0 } = {}) {
  const meta = readMeta(module);
  const ours = WebAssembly.Module.imports(module).some((i) => i.module === 'cauldron' && i.name === 'stack_top');
  const saver = new (ours ? StackSaver : AsyncifySaver)();
  const program = { memory: null };
  let output = '', checks = 0, savedMs = 0, stackBytes = 0;
  const flag = () => new Uint8Array(meta?.flag === 'flags' ? flags.buffer : program.memory.buffer,
    meta?.flag === 'flags' ? FLAG : 0, 1);
  const wasi = makeWasi(program, (fd, bytes) => { output += new TextDecoder().decode(bytes); });
  const imports = {
    wasi_snapshot_preview1: wasi,
    wosix_1: { fork: () => -1, wait: () => -1 },
    cauldron: {
      flags, flag: FLAG, ...saver.imports,
      checkin() {
        if (saver.rebuilding) {
          saver.arrived();
          savedMs = performance.now() - savedMs;
        } else if (++checks === saveAt) {
          flag()[0] = 0;
          savedMs = performance.now();
          saver.begin();
        } else if (!count && !saveAt) {
          throw new Error('a check-in was called, but nobody asked for one');
        }
      },
    },
  };
  if (meta) {
    program.memory = new WebAssembly.Memory({
      initial: meta.memory.min, maximum: meta.memory.max ?? 65536, shared: meta.memory.shared });
    imports.env = { memory: program.memory };
  }
  const { exports } = new WebAssembly.Instance(module, imports);
  program.memory ??= exports.memory;
  saver.attach(program.memory, exports, meta?.globalsBytes);
  if (count || saveAt) flag()[0] = 1;
  const from = performance.now();
  try {
    let state = saveAt ? saver.run(exports._start) : exports._start();
    while (state) {
      stackBytes = state.stack.length;
      state = saver.rebuild(state);
    }
  } catch (error) {
    if (!(error instanceof Exit) || error.code !== 0) throw error;
  }
  const ms = performance.now() - from;
  if (meta) flag()[0] = 0;
  return { ms, output, checks, savedMs, stackBytes };
}

onmessage = async ({ data: { program, variants, rounds, warmup, saveAt } }) => {
  try {
    const runs = [];
    for (const name of variants) {
      const bytes = await (await fetch(`/build/variants/${program}.${name}.wasm`)).arrayBuffer();
      const from = performance.now();
      const module = await WebAssembly.compile(bytes);
      runs.push({ name, module, compile: performance.now() - from, times: [], warm: [], saves: [], stackBytes: 0 });
    }
    let expected;
    // Every round runs every variant once, starting with a different one each
    // time. Other activity on the PC then hits all of them alike.
    for (let round = -warmup; round < rounds; round++) {
      for (let i = 0; i < runs.length; i++) {
        const one = runs[(i + round + warmup) % runs.length];
        // The original is the measure for the others, so it always runs undisturbed.
        const { ms, output, savedMs, stackBytes } = run(one.module, { saveAt: one === runs[0] ? 0 : saveAt });
        expected ??= output;
        if (output !== expected) throw new Error(`${one.name} printed "${output}" instead of "${expected}"`);
        (round < 0 ? one.warm : one.times).push(ms);
        if (round >= 0) one.saves.push(savedMs);
        one.stackBytes = stackBytes;
      }
    }
    for (const one of runs.slice(1)) {
      const { output, checks } = run(one.module, { count: true });
      if (output !== expected) throw new Error(`${one.name} printed "${output}" while counting`);
      one.checks = checks;
    }
    postMessage({ output: expected.trim(), variants: runs.map(({ module, ...rest }) => rest) });
  } catch (error) {
    postMessage({ error: String(error?.stack ?? error) });
  }
};
