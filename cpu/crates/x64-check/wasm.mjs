// Runs the comparisons of this crate as wasm.
//
//   node cpu/crates/x64-check/wasm.mjs [names of classes, or fex]
//   node cpu/crates/x64-check/wasm.mjs states CLASS NUMBER | cargo run ... explain CLASS NUMBER
//                 shows how one instruction differs between here and wasm
//   ALL=1 ...     all recorded runs instead of the first 1/16
//   SIMD=0 ...    without wasm's own SIMD instructions
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const cpu = fileURLToPath(new URL('../../', import.meta.url));
const PAGE = 65536;
/** Our own data and stack are above all addresses that the tests use, except for a few. */
const DATA = 0x0500_0000;
const STACK = 0x0600_0000;
/** As in cpu/crates/guest/src/lib.rs. What is above belongs to the shared memory. */
const SHARED = 0xc000_0000;

const features = ['bulk-memory', 'mutable-globals', 'sign-ext', 'nontrapping-fptoint', 'tail-call',
  ...(process.env.SIMD === '0' ? [] : ['simd128'])];
const linkArguments = [`--global-base=${DATA}`, '--export=__stack_pointer', '--import-memory', '--max-memory=4294967296'];
execFileSync('/bin/sh', ['-c', `. ../tools/env.sh && cargo rustc --release -q -j3 -p x64-check --lib \
  --crate-type cdylib --target wasm32-unknown-unknown --target-dir target/x64-check`], {
  cwd: cpu,
  stdio: ['ignore', 'inherit', 'inherit'],
  env: {
    ...process.env,
    RUSTFLAGS: [`-Ctarget-feature=${features.map((name) => `+${name}`).join(',')}`,
      ...linkArguments.map((argument) => `-Clink-arg=${argument}`)].join(' '),
  },
});
const bytes = readFileSync(`${cpu}/target/x64-check/wasm32-unknown-unknown/release/x64_check.wasm`);
const module = new WebAssembly.Module(bytes);

/** A new instance for each class, with memory that has only zeros. */
function start() {
  // Pages that nobody touches cost nothing.
  const memory = new WebAssembly.Memory({ initial: SHARED / PAGE, maximum: 65536 });
  const shared = new WebAssembly.Memory({ initial: 16384, maximum: 16384 });
  const views = new DataView(shared.buffer);
  const own = () => new Uint8Array(memory.buffer);
  const kinds = { 1: 'Uint8', 2: 'Uint16', 4: 'Uint32', 8: 'BigUint64' };
  const load = (place, size) => BigInt(views[`get${kinds[size]}`](place, true));
  const store = (place, size, value) => {
    const part = BigInt.asUintN(8 * size, value);
    views[`set${kinds[size]}`](place, size === 8 ? part : Number(part), true);
  };
  const { exports } = new WebAssembly.Instance(module, {
    env: { memory },
    // What shared-memory.wat does in the emulator.
    'shared-memory': {
      load32: (place) => views.getUint32(place >>> 0, true) | 0,
      copy_in: (to, place, length) => own().set(new Uint8Array(shared.buffer, place >>> 0, length), to >>> 0),
      copy_out: (place, from, length) =>
        new Uint8Array(shared.buffer).set(own().subarray(from >>> 0, (from >>> 0) + length), place >>> 0),
      load: (place, size) => load(place >>> 0, size),
      store: (place, size, value) => store(place >>> 0, size, value),
      compare_exchange: (place, size, expected, value) => {
        const old = load(place >>> 0, size);
        if (old === BigInt.asUintN(8 * size, expected)) store(place >>> 0, size, value);
        return old;
      },
      change: (place, size, change, operand) => {
        const old = load(place >>> 0, size);
        const changes = [old + operand, old - operand, old & operand, old | operand, old ^ operand, operand];
        store(place >>> 0, size, changes[change]);
        return old;
      },
    },
  });
  exports.__stack_pointer.value = STACK;
  exports.start();
  const put = (data) => {
    const address = exports.reserve(data.length) >>> 0;
    own().set(data, address);
    return address;
  };
  /** The bytes at an address, with their number in front. */
  const take = (address) => {
    const length = new DataView(memory.buffer).getUint32(address >>> 0, true);
    return own().slice((address >>> 0) + 4, (address >>> 0) + 4 + length);
  };
  return { exports, put, take };
}

const { exports: names } = start();
const classes = [];
for (;;) {
  let name = '';
  for (let code; (code = names.class_name(classes.length, name.length)) !== 0;) name += String.fromCharCode(code);
  if (name === '') break;
  classes.push(name);
}
/** Runs FEX's tests one by one, so that a trap has the name of its test. */
function* runFex(text) {
  let instance = start();
  for (const test of text.split('\n\n')) {
    const { exports, put, take } = instance;
    const bytes = Buffer.from(test);
    try {
      yield* Buffer.from(take(exports.check_fex(put(bytes), bytes.length))).toString().split('\n').slice(0, -1);
    } catch (error) {
      yield `${test.split('\n')[0]}: ${error.stack}`;
      instance = start();
    }
  }
}

const wanted = process.argv.slice(2);
if (wanted[0] === 'states') {
  const [, name, number] = wanted;
  const { exports, put, take } = start();
  const data = readFileSync(`${here}/records/${name}`);
  writeSync(1, take(exports.states(classes.indexOf(name), put(data), data.length, Number(number))));
  process.exit(0);
}
let mistakes = 0;
let count = 0;
for (const name of ['fex', ...classes]) {
  if (wanted.length > 0 && !wanted.includes(name)) continue;
  const path = name === 'fex' ? `${here}/fex/tests.txt` : `${here}/records/${name}`;
  if (!existsSync(path)) {
    console.log(`${name.padEnd(18)} has no record`);
    mistakes++;
    continue;
  }
  const before = performance.now();
  const data = readFileSync(path);
  let wrong = 0;
  if (name === 'fex') {
    for (const line of runFex(data.toString())) {
      console.log(line);
      wrong++;
    }
  } else {
    const { exports, put } = start();
    wrong = exports.check(classes.indexOf(name), put(data), data.length, process.env.ALL !== '1');
  }
  console.log(`${name.padEnd(18)} ${wrong} wrong, ${((performance.now() - before) / 1000).toFixed(1)} s`);
  mistakes += wrong;
  count++;
}
console.log(`${(bytes.length / 1024).toFixed(0)} KB of wasm, ${count} classes, ${mistakes} mistakes`);
process.exitCode = mistakes === 0 && count > 0 ? 0 : 1;
