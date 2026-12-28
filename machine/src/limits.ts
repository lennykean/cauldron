// What a container may use. The kernel shows it to programs in /sys/fs/cgroup. Java, Go,
// Node and .NET decide by it how many threads to start and how much memory to take.

import type { Kernel } from './kernel.ts';
import type { Limits, Ulimit } from './types.ts';

/** How long the period of `--cpus` is, in microseconds. */
const PERIOD = 100_000;

/** Tells the kernel the limits of a container, before it starts or while it runs. */
export function setLimits(kernel: Kernel, container: number, limits: Limits): void {
  const { memory, memoryReservation, memorySwap, nanoCpus, cpuShares, threads, processors = [] } = limits;
  // The places in this list are the numbers that `set_limit` has for them.
  const values = [
    memory ?? Infinity,
    memoryReservation ?? 0,
    // Docker's number is for memory and swap space together.
    (memorySwap ?? Infinity) - (memory ?? 0),
    Math.round(((nanoCpus ?? Infinity) / 1e9) * PERIOD),
    weightOf(cpuShares ?? 1024),
    threads ?? Infinity,
    // One bit for each.
    processors.reduce((set, processor) => set | (1 << processor), 0),
  ];
  for (const [which, value] of values.entries()) kernel.check(kernel.host.set_limit(container, which, value), 'The limits');
}

/** What Linux calls the limits of `--ulimit`. */
const ULIMITS: Record<string, number> = {
  cpu: 0,
  fsize: 1,
  data: 2,
  stack: 3,
  core: 4,
  rss: 5,
  nproc: 6,
  nofile: 7,
  memlock: 8,
  locks: 10,
  sigpending: 11,
  msgqueue: 12,
  nice: 13,
  rtprio: 14,
  rttime: 15,
};

/** Entries for the kernel's `start`: which limit, 0, and two 64-bit numbers. */
export function encodeUlimits(ulimits: Ulimit[]): Uint8Array {
  const view = new DataView(new ArrayBuffer(24 * ulimits.length));
  ulimits.forEach(({ name, soft, hard }, index) => {
    if (!(name in ULIMITS)) throw new Error(`There is no limit ${name}`);
    view.setUint32(24 * index, ULIMITS[name], true);
    // -1 becomes the largest number, which means that there is no limit.
    view.setBigInt64(24 * index + 8, BigInt(soft), true);
    view.setBigInt64(24 * index + 16, BigInt(hard), true);
  });
  return new Uint8Array(view.buffer);
}

/** What runc makes of `--cpu-shares`: numbers from 1 to 10000, and 100 for the usual 1024. */
function weightOf(shares: number): number {
  const exponent = Math.log2(Math.min(Math.max(shares, 2), 262_144));
  return Math.ceil(10 ** ((exponent ** 2 + 125 * exponent) / 612 - 7 / 34));
}
