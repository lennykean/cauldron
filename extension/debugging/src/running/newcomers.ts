// What has started since somebody set a breakpoint.

import type { Machine, MachineProcess } from '@cauldron/api-client';

/** Milliseconds. A program that has just started is not there completely, and many only run for a moment. */
const AGE = 1000;

/** `pid` alone can come again. */
export const keyOf = ({ container, pid, started }: Pick<MachineProcess, 'container' | 'pid' | 'started'>) => `${container}:${pid}:${started}`;

/** Finds in one look after the other what is new since the first one. Each process only comes once. */
export class Newcomers {
  /** Undefined before the first look. */
  #known: Set<string> | undefined;

  in({ time, processes }: Pick<Machine, 'time' | 'processes'>): MachineProcess[] {
    const isFirst = this.#known === undefined;
    const known = this.#known ?? new Set();
    const old = processes.filter((process) => isFirst || known.has(keyOf(process)));
    const grown = isFirst ? [] : processes.filter((process) => !known.has(keyOf(process)) && time - process.started >= AGE && process.state !== 'zombie');
    // Those that have ended are left out.
    this.#known = new Set([...old, ...grown].map(keyOf));
    return grown;
  }
}
