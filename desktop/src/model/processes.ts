// The processes of one container, as rows below their parents.

import type { ContainerProcesses } from '@cauldron/api-client';
import { processKey, type Picture } from './machine.ts';

export interface ProcessRow {
  key: string;
  pid: number;
  parent: number;
  /** Which lines of the tree pass by or lead to this row, from the left: for each parent whether more rows follow below it. */
  rails: boolean[];
  command: string;
  user: string;
  /** Milliseconds since 1970. */
  started?: number;
  // Docker's own list does not have these.
  cpu?: number;
  memory?: number;
  threads?: number;
  ports?: string[];
  /** It has ended, and nobody has asked for its exit code yet. */
  zombie?: boolean;
}

export function fromMachine({ machine, processes }: Picture, container: string): ProcessRow[] {
  return asTree(
    machine.processes
      .filter((process) => process.container === container)
      .map((process) => ({
        key: processKey(process),
        pid: process.pid,
        parent: process.parent,
        rails: [],
        command: process.command || process.name,
        user: process.user,
        started: process.started,
        cpu: processes.get(processKey(process)) ?? 0,
        memory: process.memory,
        threads: process.threads,
        ports: [...new Set(process.listening.map(({ protocol, port }) => (protocol === 'tcp' ? String(port) : `${port}/${protocol}`)))],
        zombie: process.state === 'zombie',
      })),
  );
}

/** `top` has the columns of `ps -ef`. */
export function fromTop({ Titles, Processes }: ContainerProcesses): ProcessRow[] {
  const [user, pid, parent, command] = ['UID', 'PID', 'PPID', 'CMD'].map((title) => Titles.indexOf(title)) as [number, number, number, number];
  return asTree(Processes.map((texts) => ({ key: texts[pid]!, pid: Number(texts[pid]), parent: Number(texts[parent]), rails: [], command: texts[command] ?? '', user: texts[user] ?? '' })));
}

function asTree(rows: ProcessRow[]): ProcessRow[] {
  const known = new Set(rows.map(({ pid }) => pid));
  const children = Map.groupBy(rows, ({ parent, pid }) => (known.has(parent) && parent !== pid ? parent : 0));
  const sorted: ProcessRow[] = [];
  const add = (parent: number, rails: boolean[]) => {
    const own = (children.get(parent) ?? []).sort((a, b) => a.pid - b.pid);
    own.forEach((row, i) => {
      // Nothing leads to the first processes.
      const lines = parent === 0 ? [] : [...rails, i < own.length - 1];
      sorted.push({ ...row, rails: lines });
      if (row.pid !== 0) add(row.pid, lines);
    });
  };
  add(0, []);
  return sorted;
}
