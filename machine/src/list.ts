// What is in the kernel right now. The structures are in docs/machine.md, under
// "Pausing".
import type { Kernel } from './kernel.ts';

export interface ContainerState {
  number: number;
  state: 'created' | 'running' | 'ended';
  processes: number;
  status: number;
}

export interface ProcessState {
  number: number;
  /** The kernel's number of the container. */
  container: number;
  pid: number;
  parent: number;
  memory: number;
  /** As `e_machine` of its program, or 0 for wasm. */
  machine: number;
  state: 'running' | 'ending' | 'ended';
  threads: number;
}

export interface ThreadState {
  slot: number;
  /** The number of the process. */
  process: number;
  tid: number;
  /** Where its registers are, in the memory of the process. */
  cpu: number;
  state: 'running' | 'waiting' | 'held';
  /** The address of the instruction that it is at, or was at some time ago. */
  pc: number;
}

export interface RunState {
  number: number;
  container: number;
  pid: number;
  status: number;
}

export interface Everything {
  containers: ContainerState[];
  processes: ProcessState[];
  threads: ThreadState[];
  runs: RunState[];
}

const CONTAINERS = 0;
const PROCESSES = 1;
const THREADS = 2;
const RUNS = 3;

export function listAll(kernel: Kernel, memoryOf: (process: number) => WebAssembly.Memory | undefined): Everything {
  const processes = list(kernel, PROCESSES, 8).map(
    ([number, container, pid, parent, memory, machine, state, threads]): ProcessState =>
      ({ number, container, pid, parent, memory, machine, state: pick(['running', 'ending', 'ended'], state), threads }));
  const memories = new Map(processes.map(({ number, memory }) => [number, memoryOf(memory)]));
  return {
    containers: list(kernel, CONTAINERS, 4).map(([number, state, processes, status]) =>
      ({ number, state: pick(['created', 'running', 'ended'], state), processes, status })),
    processes,
    threads: list(kernel, THREADS, 8).map(([slot, process, tid, cpu, state]) =>
      ({ slot, process, tid, cpu, state: pick(['running', 'waiting', 'held'], state), pc: pcOf(memories.get(process), cpu) })),
    runs: list(kernel, RUNS, 4).map(([number, container, pid, status]) => ({ number, container, pid, status })),
  };
}

const pick = <T>(names: T[], number: number): T => names[number - 1];

/** Reads a list of structures, each with this many 32-bit numbers. */
function list(kernel: Kernel, what: number, words: number): number[][] {
  for (let limit = 64; ; ) {
    const found = kernel.with(4 * words * limit, (address) => {
      const count = kernel.host.list(what, address, limit);
      if (count > limit) return count;
      const all = new Int32Array(kernel.memory.buffer, address, words * count).slice();
      return Array.from({ length: count }, (_, index) => [...all.subarray(words * index, words * (index + 1))]);
    });
    if (typeof found === 'object') return found;
    limit = found + 16; // There can be more by then.
  }
}

/** The state of the CPU begins with the address of the instruction. */
function pcOf(memory: WebAssembly.Memory | undefined, cpu: number): number {
  if (!memory || !cpu || (cpu >>> 0) + 8 > memory.buffer.byteLength) return 0;
  return Number(new BigUint64Array(memory.buffer, cpu >>> 0, 1)[0]);
}
