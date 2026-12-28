// The tests that need a browser. scripts/test.mjs starts them.
// Every program is rewritten live in Chrome by build/loader.wasm (no Binaryen).
import { Kernel } from './kernel.js';
import { changeProgram } from './library.js';
import { load } from './loader.js';
import { report, reportErrors } from './report.js';

reportErrors();

const program = (name) => `/build/programs/${name}.wasm`;
const bytes = async (url) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const equal = (actual, expected, what) => {
  if (actual !== expected) throw new Error(`${what}: expected ${expected}, got ${actual}`);
};
const limit = (promise, ms, what) => Promise.race([
  promise, sleep(ms).then(() => { throw new Error(`${what} took more than ${ms} ms`); })]);

/** The calculation of the loop in the demo programs, done independently. */
function xorshift(rounds) {
  let x = 2463534242;
  for (let i = 0; i < rounds; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
  }
  return x >>> 0;
}

/** Runs a program to its end, and saves and restores it up to 30 times on the way. */
async function disturb(kernel, module, { args, minSaves = 5 } = {}) {
  let process = kernel.start(module, { args });
  let output = '';
  const saves = [];
  for (;;) {
    await process.started;
    await Promise.race([sleep(2 + Math.random() * 8), process.exited]);
    const start = performance.now();
    const snapshot = saves.length < 30 ? await limit(process.save(), 5000, 'saving') : null;
    if (!snapshot) {
      equal(await limit(process.exited, 10000, 'the end'), 0, 'exit code');
      if (saves.length < minSaves) throw new Error(`only ${saves.length} saves`);
      return { output: output + process.output, saves };
    }
    output += process.output;
    saves.push({ ms: performance.now() - start, stack: snapshot.stack.byteLength, memory: snapshot.memory.byteLength });
    process = kernel.restore(module, snapshot);
  }
}

const tests = {
  async 'an endless loop is interrupted, runs its handler and continues'(kernel, { checks }) {
    const { module } = await load(program('demo_interrupt'), { checks });
    const process = kernel.start(module);
    await process.printed('started');
    for (let i = 1; i <= 3; i++) {
      await sleep(50);
      process.signal(10);
      await limit(process.printed(`handler: signal 10, number ${i}`), 1000, 'the handler');
    }
    equal(await limit(process.exited, 1000, 'the end'), 0, 'exit code');
    const [, rounds, x] = process.output.match(/after (\d+) rounds with (\d+)/);
    equal(Number(x), xorshift(Number(rounds)), 'result of the loop');
    return `3 handlers, ${Number(rounds).toLocaleString('en')} rounds, result correct`;
  },

  async 'a signal that arrives before the program starts is not lost'(kernel, { checks }) {
    const { module } = await load(program('demo_recursion'), { checks });
    const process = kernel.start(module);
    process.signal(10);
    // The program has no handler yet, or just got one. Both end it.
    const code = await limit(process.exited, 5000, 'the end');
    if (code !== 138 && code !== 0) throw new Error(`exit code ${code}`);
  },

  async 'without check-ins the handler never runs'(kernel) {
    const { module } = await load(program('demo_interrupt'), { checks: 'entry=none,loops=none' });
    const process = kernel.start(module);
    await process.printed('started');
    process.signal(10);
    await sleep(500);
    equal(process.output, 'started\n', 'output');
    process.kill();
    return 'the program ignores the signal, as expected';
  },

  async 'Ctrl-C ends an empty endless loop through its handler'(kernel, { checks }) {
    const { module } = await load(program('demo_stuck'), { checks });
    const process = kernel.start(module);
    await process.printed('stuck');
    process.signal(2);
    equal(await limit(process.exited, 1000, 'the end'), 130, 'exit code');
    equal(process.output, 'stuck\ninterrupted by signal 2\n', 'output');
  },

  async 'long recursion without loops is interrupted'(kernel, { checks }) {
    const { module } = await load(program('demo_recursion'), { checks });
    for (const kind of ['direct', 'indirect']) {
      const process = kernel.start(module, { args: ['recursion', kind] });
      await process.printed('started');
      process.signal(10);
      equal(await limit(process.exited, 1000, `the end (${kind})`), 0, `exit code (${kind})`);
    }
    return 'through direct calls and through function pointers';
  },

  async 'checks in loops alone are not enough for that'(kernel) {
    const { module } = await load(program('demo_recursion'), { checks: 'entry=none,loops=all' });
    const process = kernel.start(module);
    await process.printed('started');
    process.signal(10);
    await sleep(500);
    equal(process.output, 'started\n', 'output');
    process.kill();
  },

  async 'a handler does not overwrite the red zone of a leaf function'(kernel, { checks }) {
    const run = async (options) => {
      const { module } = await load(program('demo_redzone'), { checks: [checks, options].filter(Boolean).join(',') });
      const process = kernel.start(module);
      await process.printed('started');
      process.signal(10);
      await limit(process.exited, 1000, 'the end');
      return process.output.match(/array is (\w+)/)[1];
    };
    equal(await run('red-zone=0'), 'DAMAGED', 'without skipping the red zone');
    equal(await run(''), 'intact', 'with skipping it');
    return 'damaged without the 128-byte gap, intact with it';
  },

  async 'fork inside nested calls: both copies continue'(kernel, { checks }) {
    const { module, times } = await load(program('demo_fork_nested'), { checks });
    const process = kernel.start(module);
    equal(await limit(process.exited, 5000, 'the end'), 0, 'exit code of the parent');
    const child = [...kernel.processes.values()].find((p) => p.parent === process.pid);
    equal(child.output, 'child: sorted 123579, sum 21, damaged 0, counter 1100\n', 'output of the child');
    equal(process.output, 'parent: sorted 123579, sum 21, damaged 0, counter 101\n'
      + 'parent: child exited with 7\n', 'output of the parent');
    const [fork] = process.forks;
    return `saved stack ${fork.stackBytes} bytes, fork returned after ${process.forkTimes[0].ms.toFixed(1)} ms`
      + ` in the parent and ${child.forkTimes[0].ms.toFixed(1)} ms in the child`
      + ` (memory ${fork.memoryBytes / 1024} KiB; loader took ${times.load.toFixed(1)} ms)`;
  },

  async 'three forks in a loop make eight processes'(kernel, { checks }) {
    const { module } = await load(program('demo_fork_tree'), { checks });
    const first = kernel.start(module);
    equal(await limit(first.exited, 10000, 'the end'), 8, 'number of processes');
    const paths = [...kernel.processes.values()].map((p) => p.output.trim()).sort();
    equal(paths.join(), 'ccc ccp cpc cpp pcc pcp ppc ppp'.split(' ').map((p) => `path ${p}`).join(), 'paths');
  },

  async 'a Lua script forks inside a sort inside a protected call'(kernel, { checks }) {
    const { module, times } = await load(program('lua'), { checks, save: 'fork' });
    const process = kernel.start(module, {
      args: ['lua', `
        local pid
        local list = {5, 3, 9, 1, 7}
        local ok, sum = pcall(function(a, b)
          table.sort(list, function(x, y)
            pid = pid or fork()
            return x < y
          end)
          return a + b
        end, 20, 22)
        local text = table.concat(list) .. " " .. tostring(ok) .. " " .. sum
        if pid == 0 then print("child " .. text) return end
        local dead, status = wait()
        print("parent " .. text .. " " .. tostring(dead == pid) .. " " .. status)`],
    });
    equal(await limit(process.exited, 5000, 'the end'), 0, 'exit code');
    const child = [...kernel.processes.values()].find((p) => p.parent === process.pid);
    equal(child?.output, 'child 13579 true 42\n', 'output of the child');
    equal(process.output, 'parent 13579 true 42 true 0\n', 'output of the parent');
    return `saved stack ${process.forks[0].stackBytes} bytes (loader ${times.load.toFixed(0)} ms)`;
  },

  async 'a Lua script forks, and both copies then raise and catch an error'(kernel, { checks }) {
    // Older wasm exceptions (try/catch), automatically converted to try_table by our loader.
    const { module } = await load(program('lua_sjlj_old'), { checks, save: 'fork' });
    const process = kernel.start(module, {
      args: ['lua', `
        local pid
        local ok, message = pcall(function()
          pid = fork()
          error(pid == 0 and "from the child" or "from the parent", 0)
        end)
        if pid ~= 0 then wait() end
        print(tostring(ok) .. " " .. message)`],
    });
    equal(await limit(process.exited, 5000, 'the end'), 0, 'exit code');
    const child = [...kernel.processes.values()].find((p) => p.parent === process.pid);
    equal(child?.output, 'false from the child\n', 'output of the child');
    equal(process.output, 'false from the parent\n', 'output of the parent');
  },

  async 'Lua and SQLite are saved and restored many times while they work'(kernel, { checks }) {
    const details = [];
    for (const name of ['lua', 'sqlite']) {
      const { module, times } = await load(program(name), { checks, save: 'anywhere' });
      const undisturbed = kernel.start(module);
      equal(await limit(undisturbed.exited, 10000, `${name}`), 0, 'exit code');
      const { output, saves } = await disturb(kernel, module);
      equal(output, undisturbed.output, `output of ${name} after ${saves.length} saves`);
      const most = (key) => Math.max(...saves.map((save) => save[key]));
      details.push(`${name}: ${saves.length} saves, up to ${most('stack')} bytes of stack`
        + ` and ${(most('memory') / 2 ** 20).toFixed(1)} MiB of memory,`
        + ` median ${saves.map((s) => s.ms).sort((a, b) => a - b)[saves.length >> 1].toFixed(1)} ms`
        + ` (loader ${times.load.toFixed(0)} ms)`);
    }
    return details.join('\n');
  },

  async 'a large Rust program: the loader itself, processed by itself'(kernel, { checks }) {
    const original = await bytes('/build/loader.wasm');
    const input = await bytes(program('sqlite'));
    const tool = await WebAssembly.compile(original);
    const { wasm, report: { meta } } = changeProgram(tool, original, checks);
    const memory = new WebAssembly.Memory({
      initial: meta.memory.min, maximum: meta.memory.max ?? 65536, shared: meta.memory.shared });
    // The flag stays set, so every check calls us.
    let calls = 0;
    const flags = kernel.flags;
    new Uint8Array((meta.flag === 'flags' ? flags : memory).buffer)[0] = 1;
    const imports = { env: { memory }, cauldron: { flags, flag: 0, checkin: () => { calls++; } } };
    const again = changeProgram(await WebAssembly.compile(wasm), input, 'save=anywhere', imports).wasm;
    const expected = changeProgram(tool, input, 'save=anywhere').wasm;
    equal(again.length, expected.length, 'length of the output');
    equal(again.every((byte, i) => byte === expected[i]), true, 'same bytes');
    return `same output after ${calls.toLocaleString('en')} check-ins`;
  },

  async 'stop and continue inside a loop'(kernel, { checks }) {
    const { module } = await load(program('demo_interrupt'), { checks });
    const process = kernel.start(module);
    await process.printed('started');
    await limit(process.stop(), 1000, 'stopping');
    process.signal(10);
    await sleep(200);
    equal(process.output, 'started\n', 'output while stopped');
    await limit(process.continue(), 1000, 'continuing');
    for (let i = 1; i <= 3; i++) {
      process.signal(10);
      await limit(process.printed(`number ${i}`), 1000, 'the handler');
    }
    equal(await limit(process.exited, 1000, 'the end'), 0, 'exit code');
    const [, rounds, x] = process.output.match(/after (\d+) rounds with (\d+)/);
    equal(Number(x), xorshift(Number(rounds)), 'result of the loop');
  },

  async 'a loop is saved, its worker ends, and it continues in a new one'(kernel, { checks }) {
    const { module } = await load(program('demo_interrupt'), { checks, save: 'anywhere' });
    let process = kernel.start(module);
    await process.printed('started');
    process.signal(10);
    await limit(process.printed('number 1'), 1000, 'the handler');
    const snapshot = await limit(process.save(), 1000, 'saving');
    const size = snapshot.stack.byteLength;
    // Through JSON-like plain data, to be sure that nothing alive is left in it.
    const stored = structuredClone(snapshot);
    process = kernel.restore(module, stored);
    for (let i = 2; i <= 3; i++) {
      await sleep(20);
      process.signal(10);
      await limit(process.printed(`number ${i}`), 1000, 'the handler');
    }
    equal(await limit(process.exited, 1000, 'the end'), 0, 'exit code');
    const [, rounds, x] = process.output.match(/after (\d+) rounds with (\d+)/);
    equal(Number(x), xorshift(Number(rounds)), 'result of the loop');
    return `saved stack ${size} bytes`;
  },

  async 'a signal handler calls fork'(kernel, { checks }) {
    const { module } = await load(program('demo_fork_in_handler'), { checks, save: 'anywhere' });
    const process = kernel.start(module);
    await process.printed('started');
    await sleep(20);
    process.signal(10);
    equal(await limit(process.exited, 5000, 'the end'), 0, 'exit code');
    const child = [...kernel.processes.values()].find((p) => p.parent === process.pid);
    for (const [name, { output }] of Object.entries({ parent: process, child })) {
      const [, rounds, x] = output.match(new RegExp(`${name}: (\\d+) rounds, (\\d+)`)) ?? [];
      equal(Number(x), xorshift(Number(rounds)), `result of the loop in the ${name}: ${output}`);
    }
  },

  // --- New tests: tail calls and wasm exceptions (which Asyncify refuses)

  async 'tail calls: interrupted by a signal and saved while running'(kernel, { checks }) {
    const { module } = await load(program('demo_tail_calls'), { checks, save: 'anywhere' });
    const args = ['tail_calls', '4000000'];
    const undisturbed = kernel.start(module, { args });
    equal(await limit(undisturbed.exited, 10000, 'undisturbed'), 0, 'exit code');
    const [, expectedResult] = undisturbed.output.match(/tail calls (\d+), signal 0/);

    // Signal interruption inside a tail-call-only interpreter (no loops)
    const signalled = kernel.start(module, { args });
    await signalled.printed('started');
    signalled.signal(10);
    equal(await limit(signalled.exited, 10000, 'signalled'), 0, 'exit code');
    equal(signalled.output.trim(), `started\ntail calls ${expectedResult}, signal 10`, 'signal in tail calls');

    // Save and restore multiple times while running
    const { output, saves } = await disturb(kernel, module, { args, minSaves: 2 });
    equal(output, undisturbed.output, `tail calls output after ${saves.length} saves`);
    return `signal handled + ${saves.length} saves with identical result (${expectedResult})`;
  },

  async 'tail calls: direct and indirect tail-call fork'(kernel, { checks }) {
    const { module } = await load(program('demo_tail_fork'), { checks, save: 'fork' });
    const process = kernel.start(module);
    equal(await limit(process.exited, 5000, 'the end'), 0, 'exit code');
    const children = [...kernel.processes.values()]
      .filter((p) => p.parent === process.pid)
      .map((p) => p.output.trim())
      .sort();
    equal(children.join(', '), 'child1 42, child2 43', 'children output');
    equal(process.output.trim(), 'parent 1 11 1 12', 'parent output');
  },

  async 'newer wasm exceptions: a Lua script forks and raises an error'(kernel, { checks }) {
    // Newer try_table wasm exceptions for setjmp/longjmp (Asyncify refuses this).
    const { module } = await load(program('lua_sjlj_new'), { checks, save: 'fork' });
    const process = kernel.start(module, {
      args: ['lua', `
        local pid
        local ok, message = pcall(function()
          pid = fork()
          error(pid == 0 and "from the child" or "from the parent", 0)
        end)
        if pid ~= 0 then wait() end
        print(tostring(ok) .. " " .. message)`],
    });
    equal(await limit(process.exited, 5000, 'the end'), 0, 'exit code');
    const child = [...kernel.processes.values()].find((p) => p.parent === process.pid);
    equal(child?.output, 'false from the child\n', 'output of the child');
    equal(process.output, 'false from the parent\n', 'output of the parent');
  },

  async 'newer wasm exceptions: C++ exceptions saved and restored while running'(kernel, { checks }) {
    const { module } = await load(program('demo_exceptions_new'), { checks, save: 'anywhere' });
    const undisturbed = kernel.start(module);
    equal(await limit(undisturbed.exited, 10000, 'undisturbed'), 0, 'exit code');
    const { output, saves } = await disturb(kernel, module, { minSaves: 1 });
    equal(output, undisturbed.output, `C++ new EH output after ${saves.length} saves`);
    return `${saves.length} saves, ${output.trim()}`;
  },

  async 'older wasm exceptions: C++ exceptions saved and restored while running'(kernel, { checks }) {
    const { module } = await load(program('demo_exceptions_old'), { checks, save: 'anywhere' });
    const undisturbed = kernel.start(module);
    equal(await limit(undisturbed.exited, 10000, 'undisturbed'), 0, 'exit code');
    const { output, saves } = await disturb(kernel, module, { minSaves: 1 });
    equal(output, undisturbed.output, `C++ old EH output after ${saves.length} saves`);
    return `${saves.length} saves, ${output.trim()}`;
  },

  async 'invalid modules and reserved names are refused'(kernel, { checks }) {
    const tool = await WebAssembly.compile(await bytes('/build/loader.wasm'));
    const mustFail = (wasm, expectText, what) => {
      try {
        changeProgram(tool, wasm, checks);
      } catch (error) {
        if (String(error).includes(expectText)) return;
        throw new Error(`${what}: expected "${expectText}", got "${error}"`);
      }
      throw new Error(`${what}: should have been refused`);
    };
    // Invalid wasm bytes
    mustFail(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 99]), 'not valid', 'invalid module');
    // Multiple memories: (module (memory 1) (memory 1))
    mustFail(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x05, 0x05, 0x02, 0x00, 0x01, 0x00, 0x01]),
      'more than one memory', 'multi-memory');
    // Reserved import: (module (import "cauldron" "x" (memory 1)))
    mustFail(new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x02, 0x0f, 0x01, 0x08, 0x63, 0x61, 0x75, 0x6c, 0x64, 0x72, 0x6f, 0x6e, 0x01, 0x78, 0x02, 0x00, 0x01,
    ]), 'reserved', 'reserved import');
    // Reserved export: (module (memory (export "cauldron.x") 1))
    mustFail(new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x05, 0x03, 0x01, 0x00, 0x01,
      0x07, 0x0e, 0x01, 0x0a, 0x63, 0x61, 0x75, 0x6c, 0x64, 0x72, 0x6f, 0x6e, 0x2e, 0x78, 0x02, 0x00,
    ]), 'reserved', 'reserved export');
    return 'invalid, multi-memory, reserved import and reserved export refused';
  },
};

// Every test runs with the flag in the program's memory and in the separate flags memory.
const PLACES = {
  'program memory': { checks: 'entry=cycles,loops=all,flag=program:0' },
  'flags memory': { checks: 'entry=cycles,loops=all,flag=flags' },
};
const only = new URLSearchParams(location.search).get('only');
for (const [place, options] of Object.entries(PLACES)) {
  for (const [name, test] of Object.entries(tests)) {
    if (only && !name.includes(only)) continue;
    const kernel = new Kernel();
    const start = performance.now();
    try {
      const detail = await test(kernel, options);
      await report({ test: name, place, ok: true, detail, ms: performance.now() - start });
    } catch (error) {
      const outputs = [...kernel.processes.values()].filter((p) => p.output)
        .map((p) => `process ${p.pid}: ${p.output}`).join('');
      await report({ test: name, place, ok: false, detail: `${error?.stack ?? error}\n${outputs}` });
    }
    kernel.stopAll();
  }
}
report({ done: true });
