// The kernel with the functions of checks.rs, for tests that need threads but no programs.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The size of `Start` in host.rs. */
const START_SIZE = 104;

export function buildKernel() {
  const folder = fileURLToPath(new URL('..', import.meta.url));
  execFileSync('./build-kernel.sh', ['checks'], { cwd: folder, stdio: ['ignore', 'inherit', 'inherit'] });
  return new WebAssembly.Module(readFileSync(`${folder}/build/checks.wasm`));
}

/** An instance of the kernel for one thread. What it imports is not needed here. */
export function instantiate(module, memory) {
  const imports = {};
  const other = new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true });
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    imports[from] ??= {};
    if (kind === 'memory') imports[from][name] = from === 'env' ? memory : other;
    else imports[from][name] = () => 0;
  }
  imports.host.now = () => Date.now();
  imports.host.panic = (address, length) => {
    throw new Error(`kernel: ${Buffer.from(new Uint8Array(memory.buffer, address, length).slice())}`);
  };
  return new WebAssembly.Instance(module, imports).exports;
}

/** Makes a process without a program. Returns what each of its threads needs for `host.attach`. */
export function startThreads(kernel, memory, count) {
  kernel['check.start'](count);
  const start = kernel['check.alloc'](START_SIZE, 8);
  const threads = Array.from({ length: count }, () => {
    if (!kernel['host.next_start'](start)) throw new Error('A thread is missing');
    const [, thread, pass, stack] = new Uint32Array(memory.buffer, start, 4);
    return { thread, pass, stack };
  });
  kernel['check.dealloc'](start, START_SIZE, 8);
  return threads;
}
