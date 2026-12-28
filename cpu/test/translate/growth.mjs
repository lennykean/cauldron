// Atomic instructions in memory that another thread has just made: V8 only notices the new size
// when it calls JavaScript, and until then it says that the address is out of bounds.
//   node cpu/test/translate/growth.mjs [ROUNDS]
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { CALL, COUNT, files, SHARED, SHARED_MODE, Trial } from './trial.mjs';

const CODE = 0x40_0000;
/** Where the main thread puts the address, and the sign that the program has used it. */
const [MAILBOX, DONE] = [0x50_0000, 0x50_0008];

/** Waits for an address in the mailbox, and adds 5 to what is there. */
const program = [
  // V8 also notices it at the start of a loop. So the memory has to grow while this runs. All of it has to fit into
  // one region.
  ...Array(300).fill(0x9ac6_08a5), // udiv x5, x5, x6
  0xc8df_fc01, // ldar x1, [x0]
  0xb400_0001 | ((-301 & 0x7_ffff) << 5), // cbz x1, CODE
  0xd280_00a3, // mov x3, #5
  0xf823_0024, // ldadd x3, x4, [x1]
  0xd400_0001, // svc #0
];

/** TurboFan would do the divisions after `ldar`. */
const FLAG = '--liftoff-only';

if (!isMainThread) {
  run();
} else if (process.execArgv.includes(FLAG)) {
  await main(Number(process.argv[2] ?? 40));
} else {
  const command = [FLAG, fileURLToPath(import.meta.url), ...process.argv.slice(2)];
  const { status, error } = spawnSync(process.execPath, command, { stdio: 'inherit', timeout: 120_000 });
  if (error) console.log(`${error}`);
  process.exitCode = status ?? 1;
}

async function main(rounds) {
  const dist = new URL('../../dist/trial/', import.meta.url);
  const modules = Object.fromEntries(files.map((name) => [name, new WebAssembly.Module(readFileSync(new URL(name, dist)))]));
  let failed = false;
  for (const isShared of [false, true]) {
    const memory = new WebAssembly.Memory({ initial: 4096, maximum: 65_535, shared: true });
    const shared = new WebAssembly.Memory({ initial: 64, maximum: 16_384, shared: true });
    const worker = new Worker(new URL(import.meta.url), { workerData: { modules, memory, shared, isShared, rounds } });
    await once(worker, 'message');
    const result = once(worker, 'message');
    const mailbox = new BigInt64Array(memory.buffer, MAILBOX, 2);
    const { grow } = new WebAssembly.Instance(modules['compare.wasm'], {
      one: { memory: isShared ? shared : memory },
      two: { memory },
    }).exports;
    for (let round = 0; round < rounds; round++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      grow(MAILBOX, isShared ? SHARED : 0);
      while (!Atomics.load(mailbox, 1)) await new Promise((resolve) => setTimeout(resolve, 1));
      Atomics.store(mailbox, 1, 0n);
    }
    const [errors] = await result;
    console.log(`${isShared ? 'Shared' : 'Private'} memory: ${errors.length} of ${rounds} failed ${errors[0] ?? ''}`);
    failed ||= errors.length > 0;
  }
  process.exitCode = failed ? 1 : 0;
}

function run() {
  const { modules, memory, shared, isShared, rounds } = workerData;
  const trial = new Trial(modules, { memory, shared });
  new Uint32Array(memory.buffer, CODE, program.length).set(program);
  trial.install(trial.translate([CODE], CODE, CODE + 4 * program.length, isShared ? SHARED_MODE : 0));
  const mailbox = new BigInt64Array(memory.buffer, MAILBOX, 2);
  const errors = [];
  parentPort.postMessage('ready');
  for (let round = 0; round < rounds; round++) {
    trial.setX(0, BigInt(MAILBOX));
    trial.setX(6, 1n);
    try {
      while (trial.enter(CODE, 1 << 16).exit !== CALL);
    } catch (error) {
      errors.push(`round ${round}: ${error.message}`);
    }
    Atomics.store(mailbox, 0, 0n);
    Atomics.store(mailbox, 1, 1n);
  }
  parentPort.postMessage(errors);
}
