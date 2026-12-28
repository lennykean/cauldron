// What somebody has started by hand in a container, and what ends with it. A stop asks first if there is anything.

import { ApiError, type CauldronClient, type ContainerProcesses, type DockerClient, type Terminal } from '@cauldron/api-client';

export interface Inside {
  /** The ID of the container. */
  container: string;
  kind: 'agent' | 'program';
  /** `npm test -- --watch`, or what people call the agent. */
  what: string;
  /** What it does now, if it says that. */
  doing?: string;
}

interface Process {
  pid: number;
  parent: number;
  terminal: string;
  command: string;
}

/** Starts the best shell of a container that nobody knows more about. For a moment, this is what runs. */
export const ANY_SHELL = ['sh', '-c', 'if [ -x /bin/bash ]; then exec /bin/bash; else exec /bin/sh; fi'];

const SHELLS = new Set(['sh', 'ash', 'bash', 'dash', 'fish', 'ksh', 'zsh']);

/** A shell that waits for a command is nothing to lose. One that runs a script is a program like any other. */
function isWaitingShell(command: string): boolean {
  if (command === ANY_SHELL.join(' ')) return true;
  const [first = '', ...more] = command.trim().split(/\s+/);
  const words = first.endsWith('busybox') ? more : [first, ...more];
  const name = words[0]?.replace(/^-/, '').split('/').at(-1) ?? '';
  return SHELLS.has(name) && words.slice(1).every((word) => /^-[il]+$|^--login$/.test(word));
}

/** With the columns of `ps -ef`. */
function readProcesses({ Titles, Processes }: ContainerProcesses): Process[] {
  const [pid, parent, terminal, command] = ['PID', 'PPID', 'TTY', 'CMD'].map((title) => Titles.indexOf(title)) as [number, number, number, number];
  return Processes.map((texts) => ({ pid: Number(texts[pid]), parent: Number(texts[parent]), terminal: texts[terminal] ?? '?', command: texts[command] ?? '' }));
}

/**
 * The programs in terminals, without what they have started themselves. The main program is not one of them, because it
 * is what somebody wants to stop.
 */
export function programsIn(processes: ContainerProcesses): { pid: number; command: string }[] {
  const all = readProcesses(processes);
  const known = new Map(all.map((process) => [process.pid, process]));
  const main = all.filter(({ parent }) => !known.has(parent)).sort((a, b) => a.pid - b.pid)[0];
  const isStarted = (process: Process): boolean => process !== main && /\d/.test(process.terminal) && !isWaitingShell(process.command);
  const hasOneAbove = ({ parent }: Process): boolean => {
    const above = known.get(parent);
    return !!above && (isStarted(above) || hasOneAbove(above));
  };
  return all.filter((process) => isStarted(process) && !hasOneAbove(process));
}

/** The labels of a terminal with an agent: `claude`, and `Claude Code` for people. */
export const AGENT = 'cauldron.agent';
export const AGENT_NAME = 'cauldron.agent.name';

/** A failed lookup blocks the action. A view showing partial results can report each failure itself. */
export async function insideOf(
  { docker, cauldron }: { docker: DockerClient; cauldron?: CauldronClient },
  containers: readonly string[],
  onFailure?: (container: string, error: unknown) => void,
): Promise<Inside[]> {
  const terminals = (await cauldron?.terminals.list().catch(() => [])) ?? [];
  const found = await Promise.all(
    containers.map(async (container): Promise<Inside[]> => {
      const processes = await docker.containers.top(container).catch((error) => {
        if (error instanceof ApiError && error.status === 404 && /^No such container: /i.test(error.message)) return;
        if (error instanceof ApiError && error.status === 409 && /^container .+ is not running$/i.test(error.message)) return;
        if (!onFailure) throw error;
        onFailure(container, error);
      });
      if (!processes) return [];
      return programsIn(processes).map(({ pid, command }) => describe(container, command, terminals.find((terminal) => terminal.container === container && terminal.state === 'running' && terminal.pid === pid)));
    }),
  );
  return found.flat();
}

function describe(container: string, command: string, terminal: Terminal | undefined): Inside {
  const agent = terminal?.labels[AGENT];
  if (!agent) return { container, kind: 'program', what: command };
  const status = terminal!.status.at(-1);
  const doing = status?.message ?? status?.title ?? terminal!.title;
  return { container, kind: 'agent', what: terminal!.labels[AGENT_NAME] ?? agent, ...(doing && { doing }) };
}
