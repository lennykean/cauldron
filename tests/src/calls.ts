// Compares the system calls of a program on real Linux and on our machine. Where a test only
// says that something is different, this shows which call has answered differently.
//
// Real Linux: strace 7.2 writes a file for each process. Our machine: `machine/src/strace.ts`
// prints calls in the same way.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { difference } from './difference.ts';
import { argumentsFor, openImage } from './image-settings.ts';
import { getImage } from './images.ts';
import { cacheFolder } from './paths.ts';
import { mustRun } from './processes.ts';
import type { Command, Outcome, Target } from './types.ts';

/** What each process or thread has called, by its number. */
export type Calls = Map<number, string>;

export interface Traced {
  outcome: Outcome;
  calls: Calls;
}

let strace: Promise<string> | undefined;

/** The folder with strace, for all containers. */
async function exportStrace(): Promise<string> {
  const { reference } = await getImage('strace');
  const folder = join(cacheFolder, reference.replace(/.*:/, 'strace-'));
  if (existsSync(folder)) return folder;
  const unfinished = `${folder}.${process.pid}`;
  mkdirSync(unfinished, { recursive: true });
  await mustRun('docker', ['run', '--rm', '--network', 'none', '-v', `${unfinished}:/to`, reference, 'cp', '-r', '/strace/.', '/to/'],
    { limitSeconds: 120 });
  renameSync(unfinished, folder);
  return folder;
}

/** Only for arm64: QEMU, which runs amd64 in the VM, does not let strace look into programs. */
export async function traceOnLinux(docker: Target, command: Command, limitSeconds: number): Promise<Traced> {
  const { configuration } = await openImage(command.image);
  const folder = join(cacheFolder, 'traces', randomBytes(6).toString('hex'));
  mkdirSync(folder, { recursive: true });
  chmodSync(folder, 0o777); // For programs of other users.
  const tools = await (strace ??= exportStrace());
  const start = ['/strace/ld.so', '--library-path', '/strace/lib', '--', '/strace/strace', '-ff', '-o', '/trace/calls'];
  try {
    const outcome = await docker.run({
      ...command,
      entrypoint: false,
      args: [...start, ...argumentsFor(command, configuration)],
      folders: [{ from: tools, path: '/strace' }, { from: folder, path: '/trace', writable: true }],
    }, limitSeconds);
    const files = readdirSync(folder).filter((name) => name.startsWith('calls.'));
    const calls = new Map(files.map((name) => [Number(name.slice('calls.'.length)), readFileSync(join(folder, name), 'utf8')]));
    return { outcome, calls };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The last call of each process that has not ended: what a program waits for that hangs. */
export function lastCalls(calls: Calls, most = 12): string[] {
  const lines = [...calls].flatMap(([pid, text]) => {
    // At the end, our strace adds in its own words which processes are left.
    const last = text.trimEnd().split('\n').findLast((line) => !line.startsWith('strace: ')) ?? '+++';
    if (last.startsWith('+++')) return [];
    const program = [...text.matchAll(/^execve\("(?:[^"]*\/)?([^"]+)"/gm)].at(-1)?.[1];
    return [`${pid}${program ? ` (${program})` : ''} is in ${last}`];
  });
  if (lines.length > most) lines.splice(most, Infinity, `and ${lines.length - most} more`);
  return lines;
}

/**
 * Numbers of processes depend on who was faster. So each one gets its place in the tree as its
 * name: P1.2 is the second one that P1 has started.
 */
function nameProcesses(calls: Calls): Map<number, string> {
  const names = new Map<number, string>();
  const add = (pid: number, name: string): void => {
    names.set(pid, name);
    let count = 0;
    for (const [, child] of calls.get(pid)!.matchAll(/^(?:clone3?|v?fork)\(.*\)\s+= (\d+)/gm)) {
      count++;
      if (calls.has(Number(child)) && !names.has(Number(child))) add(Number(child), `${name}.${count}`);
    }
  };
  // Normally, all of them come from the first one.
  let roots = 0;
  for (const pid of [...calls.keys()].sort((a, b) => a - b)) if (!names.has(pid)) add(pid, `P${++roots}`);
  return names;
}

function rename(line: string, names: Map<number, string>): string {
  const name = (pid: string): string => names.get(Number(pid)) ?? pid;
  return line
    .replace(/^((?:clone3?|v?fork|get(?:p|t|pp|pg|s)id|getpgrp|setsid|set_tid_address|wait4|waitid)\(.*\) = )(\d+)/, (_, call, pid) => call + name(pid))
    .replace(/^((?:wait4|kill|tkill|tgkill|setpgid|getpgid|getsid|pidfd_open|rt_t?g?sigqueueinfo)\()(\d+)/, (_, call, pid) => call + name(pid))
    .replace(/^((?:tgkill|setpgid|rt_tgsigqueueinfo)\([\w.]+, )(\d+)/, (_, call, pid) => call + name(pid))
    .replace(/(si_pid=|parent_tid=\[|TIOC[SG]PGRP, \[|"\/proc\/)(\d+)/g, (_, before, pid) => before + name(pid));
}

/** Takes out what is different in every run, also on the same Linux. */
function normalize(line: string): string {
  return line
    // strace starts all results in the same column.
    .replace(/\)\s+= /, ') = ')
    .replace(/0x[0-9a-f]{5,}/g, 'ADDRESS')
    .replace(/^(getrandom\()".*?"(\.\.\.)?/, '$1RANDOM')
    // Times of day and since the start. Short ones are waiting times, which have to be the same.
    .replace(/\{tv_sec=\d{4,}, tv_([nu])sec=\d+\}/g, 'TIME')
    .replace(/^((?:clock_gettime|gettimeofday)\(.*?)\{tv_sec=\d+, tv_[nu]sec=\d+\}/, '$1TIME')
    // What is left of a timer that runs.
    .replace(/^((?:[gs]etitimer|timer(?:fd)?_[gs]ettime)\(.*it_value=)\{tv_sec=\d+, tv_[nu]sec=[1-9]\d*\}/, '$1LEFT')
    .replace(/(ru_[us]time=)\{[^}]*\}/g, '$1TIME')
    .replace(/(si_[us]time=)\d+(?: \/\*.*?\*\/)?/g, '$1TIME')
    .replace(/ <\d+\.\d+>$/, '');
}

/** The calls of each process by its name, ready to be compared. */
function prepare(calls: Calls): Map<string, string> {
  const names = nameProcesses(calls);
  const prepared = [...names].map(([pid, name]): [string, string] => {
    const lines = calls.get(pid)!.split('\n').filter((line) => line && !line.startsWith('strace: '))
      .map((line) => rename(normalize(line), names));
    // Nobody can say between which calls a child ends, or whether two of them end so quickly that
    // they are only one signal. That it was noticed at all has to be the same.
    const isLoose = (line: string): boolean => /^--- SIGCHLD |^rt_sigreturn\(|ERESTART/.test(line);
    const noticed = lines.some((line) => line.startsWith('--- SIGCHLD ')) ? ['--- SIGCHLD ---'] : [];
    return [name, [...lines.filter((line) => !isLoose(line)), ...noticed].join('\n')];
  });
  return new Map(prepared);
}

/** The first differences of some processes, at most `maxLines` of each. Empty if there are none. */
export function compareCalls(linux: Calls, ours: Calls, maxLines: number, maxProcesses: number): string {
  const [expected, actual] = [prepare(linux), prepare(ours)];
  const lines: string[] = [];
  const missing = [...expected.keys()].filter((name) => !actual.has(name));
  const added = [...actual.keys()].filter((name) => !expected.has(name));
  if (missing.length) lines.push(`Not on our machine: ${missing.join(' ')}`);
  if (added.length) lines.push(`Only on our machine: ${added.join(' ')}`);
  let count = 0;
  for (const [name, calls] of expected) {
    const different = difference(calls, actual.get(name) ?? calls, maxLines);
    if (different && ++count <= maxProcesses) lines.push(`${name}:`, different);
  }
  if (count > maxProcesses) lines.push(`... and ${count - maxProcesses} more processes with differences. --full shows all.`);
  return lines.join('\n');
}
