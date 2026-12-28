// Follows what runs in the machine: the live view of the network, the numbers next to containers and
// their small charts all come from here.

import { isUnsupported, type CauldronClient, type Machine, type MachineProcess } from '@cauldron/api-client';
import { Cell } from './cell.ts';
import { Series } from './series.ts';

export interface Load {
  /** 1 is one whole CPU. */
  cpu: number;
  /** In bytes. */
  memory: number;
}

export interface ContainerLoad extends Load {
  processes: number;
  /** Why its programs do not go on, if that is not their own doing. */
  waitsFor?: string;
}

/** One line from the machine, with the speeds that follow from the lines before it. */
export interface Picture {
  machine: Machine;
  /** All CPUs together. */
  cpu: number;
  containers: ReadonlyMap<string, ContainerLoad>;
  /** The CPUs that a process uses, by `processKey`. */
  processes: ReadonlyMap<string, number>;
}

export const processKey = ({ container, pid, started }: Pick<MachineProcess, 'container' | 'pid' | 'started'>): string => `${container}/${pid}/${started}`;

/** Speeds are the mean of this time. Shorter ones jump, because programs work in short bursts. */
const WINDOW = 1000;
const INTERVAL = 250;
/** While nobody looks at the page, history is enough. */
const HIDDEN_INTERVAL = 1000;
const RETRY_AFTER = 1000;
/** For text. Numbers that change four times per second cannot be read. */
const CALM = 1000;
/** How long to remember the numbers of a container that is gone. */
const FORGET_AFTER = 60 * 60_000;

/** When each container has started: its first process is the oldest. */
function startsOf({ processes }: Machine): Map<string, number> {
  const starts = new Map<string, number>();
  for (const { container, started } of processes) starts.set(container, Math.min(started, starts.get(container) ?? Infinity));
  return starts;
}

/** A container that starts again begins to count at 0, so it is another one here. */
const containerKey = (id: string, starts: ReadonlyMap<string, number>) => `${id}/${starts.get(id)}`;

export class MachineRecorder {
  /** Undefined until the first line and while disconnected. */
  readonly latest = new Cell<Picture | undefined>(undefined);
  /** Like `latest`, but it changes only once per second. */
  readonly calm = new Cell<Picture | undefined>(undefined);
  readonly supported = new Cell(true);
  readonly cpu = new Series();
  readonly memory = new Series();
  readonly #containers = new Map<string, { cpu: Series; memory: Series; seen: number }>();
  /** The CPU time of each process and of each container, for each line within the window. */
  #lines: { time: number; cpu: Map<string, number> }[] = [];

  seriesOf(container: string): { cpu: Series; memory: Series } | undefined {
    return this.#containers.get(container);
  }

  add(machine: Machine): void {
    const starts = startsOf(machine);
    const cpu = new Map([
      ...machine.processes.map((process) => [processKey(process), process.cpu] as const),
      ...machine.containers.map(({ id, cpu }) => [containerKey(id, starts), cpu] as const),
    ]);
    // After setting back, everything that counts up is lower than before.
    const last = this.#lines.at(-1);
    if (last && (machine.time <= last.time || [...cpu].some(([key, time]) => time < (last.cpu.get(key) ?? 0)))) this.#lines = [];
    this.#lines.push({ time: machine.time, cpu });
    while (this.#lines.length > 2 && this.#lines[1]!.time <= machine.time - WINDOW) this.#lines.shift();

    const picture = this.#develop(machine, starts);
    this.cpu.add(machine.time, picture.cpu);
    this.memory.add(machine.time, machine.memory.used);
    for (const [id, load] of picture.containers) {
      let series = this.#containers.get(id);
      if (!series) this.#containers.set(id, (series = { cpu: new Series(), memory: new Series(), seen: 0 }));
      series.cpu.add(machine.time, load.cpu);
      series.memory.add(machine.time, load.memory);
      series.seen = machine.time;
    }
    for (const [id, { seen }] of this.#containers) if (machine.time - seen > FORGET_AFTER) this.#containers.delete(id);
    this.latest.set(picture);
    if (machine.time - (this.calm.get()?.machine.time ?? 0) >= CALM - INTERVAL / 2 || machine.time < (this.calm.get()?.machine.time ?? 0)) this.calm.set(picture);
  }

  async follow(cauldron: CauldronClient, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const visibility = new AbortController();
      const changed = () => visibility.abort();
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', changed, { once: true });
      try {
        const lines = await cauldron.followMachine({ interval: hidden ? HIDDEN_INTERVAL : INTERVAL, signal: AbortSignal.any([signal, visibility.signal]) });
        this.supported.set(true);
        for await (const machine of lines) this.add(machine);
      } catch (error) {
        // An engine without this data, such as a real Docker, will not get it later.
        if (isUnsupported(error)) return this.supported.set(false);
      } finally {
        if (!visibility.signal.aborted) this.latest.set(undefined);
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', changed);
      }
      if (!visibility.signal.aborted && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
    }
  }

  /** Adds the speeds. */
  #develop(machine: Machine, starts: ReadonlyMap<string, number>): Picture {
    const first = this.#lines[0]!;
    const passed = machine.time - first.time;
    /** Something new has used all of its time since it started. */
    const speed = (key: string, cpu: number, started: number, most: number) => {
      const before = first.cpu.get(key);
      const time = before === undefined ? Math.max(INTERVAL, Math.min(machine.time - started, passed || INTERVAL)) : passed;
      return time > 0 ? Math.min(most, Math.max(0, cpu - (before ?? 0)) / time) : 0;
    };
    const processes = new Map(machine.processes.map((process) => [processKey(process), speed(processKey(process), process.cpu, process.started, process.threads)]));
    const containers = new Map<string, ContainerLoad>();
    for (const { id, cpu, memory, waitsFor } of machine.containers) {
      // This has the time of programs that have ended, too. A script with many short ones has nothing else.
      containers.set(id, { cpu: speed(containerKey(id, starts), cpu, starts.get(id) ?? machine.time, machine.cpus), memory, processes: 0, ...(waitsFor && { waitsFor }) });
    }
    for (const { container } of machine.processes) {
      const load = containers.get(container);
      if (load) load.processes++;
    }
    const total = [...containers.values()].reduce((sum, { cpu }) => sum + cpu, 0);
    return { machine, cpu: Math.min(total, machine.cpus), containers, processes };
  }
}
