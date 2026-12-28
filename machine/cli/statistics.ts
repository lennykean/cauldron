// Writes down what --stats shows.
import type { Statistics } from '../src/machine.ts';

export interface Times {
  /** Milliseconds for each step. */
  machine: number;
  files: number;
  programs: number[];
  /** The CPU time of this whole process while each program ran, with what compiles its code. */
  cpu: number[];
  /** What of that the program's own threads have used. */
  own: number[];
}

const count = (value: number) => Math.round(value).toLocaleString('en-US');
const ms = (value: number) => (value < 10 ? `${value.toFixed(1)} ms` : value < 10_000 ? `${count(value)} ms` : `${(value / 1000).toFixed(1)} s`);
const size = (bytes: number) => (bytes < 1e6 ? `${(bytes / 1e3).toFixed(0)} KB` : `${(bytes / 1e6).toFixed(1)} MB`);

export function describe(times: Times, { pool, counts, translations, kernel, kernelMemory, disk }: Statistics): string {
  const { cpuTime, jit, interpreted, lookups } = counts;
  const total = times.programs.reduce((sum, time) => sum + time, 0);
  const used = cpuTime ? ` (${ms(cpuTime)} of CPU time)` : '';
  const lines: [string, string][] = [
    ['time', `${ms(total)} for the program${used}, ${ms(times.machine)} to start the machine, ${ms(times.files)} for the files`],
    ['threads', `${count(pool.startedThreads)} started, on ${count(pool.createdWorkers)} workers with ` +
      `${count(pool.createdSpaces)} memories`],
    ['interpreted', `${count(interpreted)} times up to the next jump`],
    ['translated', `${count(jit.regions)} regions in ${count(jit.modules)} modules with ${size(jit.bytes)}, compiled in ` +
      `${ms(jit.time)}. ${count(jit.reused)} modules used again`],
    ['lookups', `${count(lookups)} times a program went on somewhere else, and translated code was looked for`],
    ['library', `${count(pool.modules)} modules with ${size(pool.moduleBytes)}`],
    ['for all', `${count(jit.shared)} regions used that were translated for all containers. There are ` +
      `${count(translations.regions)} for ${count(translations.files)} files, in ${count(translations.modules)} modules with ` +
      `${size(translations.bytes)}, translated in ${ms(translations.time)}`],
    ['kernel', `${size(kernelMemory)} of memory, ${size(kernel.heap ?? 0)} in use, ${count(kernel.processes ?? 0)} processes left`],
  ];
  if (disk) {
    lines.push(['disk', `${size(disk.read)} read in ${count(disk.reads)} pieces and ${size(disk.written)} written in ` +
      `${count(disk.writes)}, ${count(disk.flushes)} times made safe, ${size(disk.inUse)} in memory. Programs waited for ` +
      `${count(disk.misses)} of ${count(disk.hits + disk.misses)} pages, and ${count(disk.waits)} times for something else`]);
  }
  const { programs } = times;
  if (programs.length > 1) {
    const sorted = [...programs].sort((a, b) => a - b);
    lines.splice(1, 0, ['each', programs.length <= 6 ? programs.map(ms).join(', ') :
      `${ms(programs[0])} the first time, then ${ms(sorted[0])} to ${ms(sorted.at(-1)!)}, ` +
      `${ms(sorted[Math.floor(sorted.length / 2)])} in the middle`]);
  }
  // On a busy PC, this says more than the time.
  const share = (all: number, index: number) => (times.own[index] ? `${count(times.own[index])} of ${ms(all)}` : ms(all));
  if (times.cpu.length) lines.splice(1, 0, ['CPU time', `${times.cpu.slice(0, 10).map(share).join(', ')}. The rest is the compiler and the kernel`]);
  return lines.map(([name, text]) => `${`${name}:`.padEnd(13)}${text}`).join('\n');
}
