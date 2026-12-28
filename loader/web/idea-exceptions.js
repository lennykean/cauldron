// An idea for later, written by hand for two functions: unwind the stack with
// wasm exceptions instead of Asyncify.
//
// Asyncify looks at a global variable after every call, to find out whether the
// callee returned normally or is saving the stack. An exception needs no such
// test: calls that return normally cost nothing extra. When the kernel wants to
// save the stack, the check-in throws. Every function catches the exception,
// writes its variables to memory and throws again.
//
// To continue, a second copy of each function (`resume_*`) reads the variables
// back and jumps to the right place. Normal calls never go there.
import * as L from './layout.js';
import { addStackSaving } from './stack-saving.js';
import { makeWasi } from './wasi.js';

const HEAD = `
  (import "cauldron" "checkin" (func $checkin))
  (import "cauldron" "memory" (memory $m 1 65536 shared))
  (import "cauldron" "kernel_memory" (memory $k 1 65536 shared))
  (export "cauldron.kernel_memory" (memory $k))`;
const CHECK = '(@metadata.code.branch_hint "\\00") (if (i32.atomic.load8_u $m (i32.const 0)) (then (call $checkin)))';

const PLAIN = (check) => `(module ${HEAD}
  (func $fib (export "fib") (param $n i32) (result i32)
    ${check}
    (if (i32.lt_u (local.get $n) (i32.const 2)) (then (return (local.get $n))))
    (i32.add
      (call $fib (i32.sub (local.get $n) (i32.const 1)))
      (call $fib (i32.sub (local.get $n) (i32.const 2)))))
  (func (export "loop") (param $n i32) (result i32) (local $x i32) (local $sum i32)
    (local.set $x (i32.const 1))
    (loop $again
      ${check}
      (local.set $x (i32.xor (local.get $x) (i32.shl (local.get $x) (i32.const 13))))
      (local.set $x (i32.xor (local.get $x) (i32.shr_u (local.get $x) (i32.const 17))))
      (local.set $x (i32.xor (local.get $x) (i32.shl (local.get $x) (i32.const 5))))
      (local.set $sum (i32.add (local.get $sum) (local.get $x)))
      (br_if $again (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))
    (local.get $sum)))`;

const push = (...names) => names.map((name, i) =>
  `(i32.store $k offset=${i * 4} (global.get $top) (local.get $${name}))`).join('\n')
  + `(global.set $top (i32.add (global.get $top) (i32.const ${names.length * 4})))`;
const pop = (...names) => `(global.set $top (i32.sub (global.get $top) (i32.const ${names.length * 4})))`
  + names.map((name, i) => `(local.set $${name} (i32.load $k offset=${i * 4} (global.get $top)))`).join('\n');
const LOOP_BODY = `
      (local.set $x (i32.xor (local.get $x) (i32.shl (local.get $x) (i32.const 13))))
      (local.set $x (i32.xor (local.get $x) (i32.shr_u (local.get $x) (i32.const 17))))
      (local.set $x (i32.xor (local.get $x) (i32.shl (local.get $x) (i32.const 5))))
      (local.set $sum (i32.add (local.get $sum) (local.get $x)))
      (br_if $again (local.tee $n (i32.sub (local.get $n) (i32.const 1))))`;

const EXCEPTIONS = `(module ${HEAD}
  (import "cauldron" "save" (tag $save))
  (global $top (export "top") (mut i32) (i32.const 1024))

  (func $fib (export "fib") (param $n i32) (result i32) (local $place i32) (local $first i32)
    (block $saving
      (try_table (catch $save $saving)
        ${CHECK}
        (if (i32.lt_u (local.get $n) (i32.const 2)) (then (return (local.get $n))))
        (local.set $place (i32.const 1))
        (local.set $first (call $fib (i32.sub (local.get $n) (i32.const 1))))
        (local.set $place (i32.const 2))
        (return (i32.add (local.get $first) (call $fib (i32.sub (local.get $n) (i32.const 2))))))
      (unreachable))
    ${push('n', 'first', 'place')}
    (throw $save))

  (func $resume_fib (export "resume_fib") (result i32)
    (local $n i32) (local $first i32) (local $place i32)
    ${pop('n', 'first', 'place')}
    ;; 0: it stopped at the check-in, before doing anything else
    (if (i32.eqz (local.get $place)) (then (return (call $fib (local.get $n)))))
    ;; 1: inside the first call. That call has to be resumed too.
    (if (i32.eq (local.get $place) (i32.const 1)) (then
      (local.set $first (call $resume_fib))
      (return (i32.add (local.get $first) (call $fib (i32.sub (local.get $n) (i32.const 2)))))))
    ;; 2: inside the second call
    (i32.add (local.get $first) (call $resume_fib)))

  (func (export "loop") (param $n i32) (result i32) (local $x i32) (local $sum i32)
    (local.set $x (i32.const 1))
    (block $saving
      (try_table (catch $save $saving)
        (loop $again ${CHECK} ${LOOP_BODY})
        (return (local.get $sum)))
      (unreachable))
    ${push('n', 'x', 'sum')}
    (throw $save))

  ;; A real version would go back to the fast copy of the loop.
  (func (export "resume_loop") (result i32) (local $n i32) (local $x i32) (local $sum i32)
    ${pop('n', 'x', 'sum')}
    (loop $again ${LOOP_BODY})
    (local.get $sum)))`;

/**
 * Stops a real program at 200 different check-ins. The exception has to pass
 * through every function, and each one has to write its variables.
 */
export async function takeApart(url) {
  const module = await WebAssembly.compileStreaming(fetch(url));
  const meta = L.readMeta(module);
  const save = new WebAssembly.Tag({ parameters: [] });
  const depths = [];
  for (let stop = 1; stop <= 200; stop++) {
    const program = { memory: new WebAssembly.Memory({ initial: meta.memory.min, maximum: meta.memory.max ?? 65536, shared: meta.memory.shared }) };
    let left = stop * 997;
    let written = 0;
    const kernelMemory = new WebAssembly.Memory({ initial: 16, maximum: 16, shared: true });
    const never = () => -1;
    const { exports } = new WebAssembly.Instance(module, {
      wasi_snapshot_preview1: makeWasi(program, () => {}),
      wosix_1: { fork: never, wait: never },
      cauldron: {
        memory: program.memory, kernel_memory: kernelMemory, save,
        checkin: () => { if (--left === 0) throw new WebAssembly.Exception(save, []); },
      },
    });
    new Uint8Array(program.memory.buffer)[0] = 1; // Every check calls us
    try {
      exports._start();
    } catch (error) {
      if (!(error instanceof WebAssembly.Exception && error.is(save))) throw error;
      written = exports['cauldron.top'].value;
    }
    if (left > 0) break; // The program ended before that check-in
    if (!written) throw new Error(`nothing was saved at check-in ${stop * 997}`);
    depths.push(written);
  }
  return depths;
}

const ARGUMENTS = { fib: 32, loop: 12_000_000 };

function assemble(binaryen, text) {
  const { Features: F } = binaryen;
  const module = binaryen.parseText(text);
  module.setFeatures(F.Atomics | F.MultiMemory | F.ExceptionHandling | F.ReferenceTypes | F.MutableGlobals | F.BulkMemory);
  if (!module.validate()) throw new Error('invalid text');
  const wasm = module.emitBinary();
  module.dispose();
  return wasm;
}

export async function measure(binaryen, { rounds = 15, warmup = 10 } = {}) {
  const checked = assemble(binaryen, PLAIN(CHECK));
  const variants = {
    original: assemble(binaryen, PLAIN('')),
    'check-ins': checked,
    'check-ins, Asyncify': addStackSaving(binaryen, checked, { imports: ['cauldron.checkin'] }),
    'check-ins, exceptions': assemble(binaryen, EXCEPTIONS),
  };
  const kernelMemory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  const save = new WebAssembly.Tag({ parameters: [] });
  let onCheckin = () => { throw new Error('unexpected check-in'); };
  const instances = {};
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true });
  for (const [name, wasm] of Object.entries(variants)) {
    const imports = { cauldron: { checkin: () => onCheckin(), memory, kernel_memory: kernelMemory, save } };
    instances[name] = (await WebAssembly.instantiate(wasm, imports)).instance.exports;
  }
  const times = {};
  const expected = {};
  for (let round = -warmup; round < rounds; round++) {
    for (const [f, argument] of Object.entries(ARGUMENTS)) {
      for (const [name, exports] of Object.entries(instances)) {
        const start = performance.now();
        const result = exports[f](argument);
        const ms = performance.now() - start;
        expected[f] ??= result;
        if (result !== expected[f]) throw new Error(`${name} ${f}: ${result}`);
        if (round >= 0) ((times[f] ??= {})[name] ??= []).push(ms);
      }
    }
  }

  // Does it also work? Stop in the middle, unwind completely, then resume.
  const flag = new Uint8Array(memory.buffer);
  const program = instances['check-ins, exceptions'];
  const works = {};
  for (const [f, argument] of Object.entries(ARGUMENTS)) {
    // The flag is set from the start, and the check-in lets some calls pass.
    let passes = 100_000;
    flag[0] = 1;
    onCheckin = () => {
      if (passes-- > 0) return;
      flag[0] = 0;
      throw new WebAssembly.Exception(save, []);
    };
    let stopped = false;
    try {
      program[f](argument);
    } catch (error) {
      if (!(error instanceof WebAssembly.Exception && error.is(save))) throw error;
      stopped = true;
    }
    const savedBytes = program.top.value - 1024;
    const result = program[`resume_${f}`]();
    works[f] = { stopped, savedBytes, correct: result === expected[f], left: program.top.value - 1024 };
  }
  return { times, works };
}
