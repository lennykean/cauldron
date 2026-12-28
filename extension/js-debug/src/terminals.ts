// js-debug's programs in terminals.

import type { TerminalProgram, TerminalRun, Terminals } from '@cauldron/debugging/terminal';
import type { Host } from '@cauldron/node-api';

/**
 * js-debug knows such a program by the number of its process. It asks every second whether that is still there, and
 * gives the number to `kill`. These numbers stand for the programs, and are higher than those of real processes.
 */
export class NumberedTerminals {
  readonly #terminals: Terminals;
  readonly #runs = new Map<number, TerminalRun>();
  readonly #first = 200_000_000;
  #next = this.#first;

  constructor(terminals: Terminals) {
    this.#terminals = terminals;
  }

  async run(program: TerminalProgram): Promise<number> {
    const run = await this.#terminals.run(program);
    const pid = this.#next++;
    this.#runs.set(pid, run);
    void run.ended.then(() => this.#runs.delete(pid));
    return pid;
  }

  /** The same computer, which also knows these numbers. */
  on(host: Host): Host {
    return {
      ...host,
      isAlive: async (pid) => (pid < this.#first ? host.isAlive(pid) : this.#runs.has(pid)),
      killTree: async (pid, signal) => (pid < this.#first ? host.killTree(pid, signal) : this.#runs.get(pid)?.kill(signal)),
    };
  }
}
