// Finds what installed extensions have started and what computes for so long that somebody notices it. No VS Code in here.

import type { Machine, MachineProcess } from '@cauldron/api-client';
import { PROGRAM } from '../door/door.ts';

export interface Busy {
  /** With its arguments. */
  command: string;
  /** Milliseconds since it was started. */
  time: number;
  /** How many CPUs it uses together with what it has started itself. */
  cores: number;
  /** The program itself, which is the first one, and what it has started. */
  processes: MachineProcess[];
}

/** From here on, somebody sees it. Language servers compute for 10 to 15 seconds when they start. In milliseconds. */
const PATIENCE = 30_000;
/** So long can it wait for the network without being done. */
const PAUSE = 10_000;
/** How much of one CPU is work, and not only waiting. */
const WORK = 0.3;

interface Known {
  /** When its work began, and when it last did any. Undefined if it does none. */
  works?: { since: number; last: number };
}

export class BusyPrograms {
  readonly #container: string;
  #before: Machine | undefined;
  #known = new Map<string, Known>();

  constructor(container: string) {
    this.#container = container;
  }

  /** Takes what the engine says of the machine, one picture after the other. The one that uses most comes first. */
  next(machine: Machine): Busy[] {
    const before = this.#before;
    this.#before = machine;
    const known = this.#known;
    this.#known = new Map();
    const here = machine.processes.filter(({ container }) => container === this.#container);
    const past = new Map(before?.processes.filter(({ container }) => container === this.#container).map((process) => [keyOf(process), process.cpu]));
    const busy: Busy[] = [];
    for (const program of here.filter((process) => !isDoor(process) && here.some((other) => isDoor(other) && other.pid === process.parent))) {
      const all = withChildren(program, here);
      const used = all.reduce((sum, process) => sum + Math.max(0, process.cpu - (past.get(keyOf(process)) ?? 0)), 0);
      const cores = before && machine.time > before.time ? used / (machine.time - before.time) : 0;
      let { works } = known.get(keyOf(program)) ?? {};
      if (cores >= WORK) works = { since: works?.since ?? Math.max(before!.time, program.started), last: machine.time };
      else if (works && machine.time - works.last > PAUSE) works = undefined;
      this.#known.set(keyOf(program), { works });
      if (works && machine.time - works.since >= PATIENCE) busy.push({ command: program.command, time: machine.time - program.started, cores, processes: all });
    }
    return busy.sort((a, b) => b.cores - a.cores);
  }
}

/** Makes the Linux calls of an extension, so everything that it starts is a child of this. */
const isDoor = ({ command }: MachineProcess): boolean => command.split(' ', 1)[0] === PROGRAM;

/** Another process can have the number later. */
const keyOf = ({ pid, started }: MachineProcess): string => `${pid} ${started}`;
export const isSame = (one: MachineProcess, other: MachineProcess): boolean => one.container === other.container && keyOf(one) === keyOf(other);

function withChildren(process: MachineProcess, all: MachineProcess[]): MachineProcess[] {
  return [process, ...all.filter(({ parent }) => parent === process.pid).flatMap((child) => withChildren(child, all))];
}

/** `/usr/local/go/bin/go install -v golang.org/x/tools/gopls@latest` is `go install -v golang.org/x/tools/gopls@latest`. */
export function shortCommand(command: string, length: number): string {
  const [program = '', ...rest] = wordsOf(command);
  return cut([lastOf(program), ...rest].join(' '), length);
}

/** The same is `go install gopls@latest`, for where there is only room for what matters. */
export function nameOfCommand(command: string, length: number): string {
  return cut(wordsOf(command).filter((word) => !word.startsWith('-')).map(lastOf).join(' '), length);
}

const wordsOf = (command: string): string[] => command.trim().split(/\s+/);
const lastOf = (path: string): string => path.split('/').findLast((part) => part) ?? path;
const cut = (text: string, length: number): string => (text.length > length ? `${text.slice(0, length - 1)}…` : text);
