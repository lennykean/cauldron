// Runs a program with a limit on its time and memory. Both count for everything that the program
// starts, together: a test with Chrome and a server in it has one limit. When the program ends, for
// whatever reason, everything that it started ends too.
//
//   node tools/limit.ts --memory=1500 --time=60 node test/run.ts
//
// The memory is in MB and the time in seconds. The exit code is that of the program, or 124 if the time
// ran out, or 137 if it used too much memory.
//
// On Windows, a job object enforces the limit: the program does not get more. macOS has nothing like it,
// and on Linux it takes rights that a test does not have. There, this looks at the processes at least
// twice a second, and ends them all when they are over the limit. So a program can go over it for a
// moment.
//
// If .cache/places says "5 2", at most five programs run at once, including at most two
// with a time limit over 900 seconds or a memory limit of at least 5000 MB.
// Waiting for a place does not count against the time limit.

import { spawn, spawnSync, type ChildProcess, type ChildProcessByStdio, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeSync } from 'node:fs';
import { createServer } from 'node:net';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

export interface Limits {
  /** For all processes together. */
  megabytes?: number;
  seconds?: number;
}

export interface Ended {
  /** As in a shell: 128 + n after signal n. 124 after the time limit, 137 after the memory limit. */
  status: number;
  reason?: 'time' | 'memory';
  /** The most that all processes used together. 0 if it was too short to notice. */
  peakMegabytes: number;
}

export interface Limited {
  child: ChildProcess;
  ended: Promise<Ended>;
  /** Ends the program and everything that it started. */
  stop(): Promise<Ended>;
}

export function startLimited(program: string, args: readonly string[], { megabytes = Infinity, seconds = Infinity, ...options }: Limits & SpawnOptions = {}): Limited {
  return process.platform === 'win32' ? startInJob(program, args, { megabytes, seconds }, options) : startInTree(program, args, { megabytes, seconds }, options);
}

/**
 * Starts the current script again with a limit, and ends with its exit code. The script calls this first.
 * When it runs with the limit, this does nothing.
 */
export function limitThisScript(limits: Limits): void {
  if (process.env.CAULDRON_LIMITED === process.argv[1]) return;
  const options = [`--memory=${limits.megabytes ?? Infinity}`, `--time=${limits.seconds ?? Infinity}`];
  const { status } = spawnSync(process.execPath, [import.meta.filename, ...options, process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, CAULDRON_LIMITED: process.argv[1] },
  });
  process.exit(status ?? 1);
}

// --- macOS and Linux ---------------------------------------------------------------------------------

/**
 * Watches over a program and everything that it has started. If this process is killed itself, the watch
 * ends them.
 */
interface Watch {
  /** How much memory they use together, in MB. */
  look(): Promise<number>;
  /** Ends them all. */
  end(reportTimeout?: boolean): Promise<void>;
}

/** limit.pl does the work. Perl is part of macOS. */
class MacWatch implements Watch {
  readonly #helper: ChildProcessByStdio<Writable, Readable, null>;
  readonly #answers: AsyncIterator<string>;

  constructor(root: number) {
    const script = path.join(import.meta.dirname, 'limit.pl');
    this.#helper = spawn('/usr/bin/perl', [script, String(root)], { stdio: ['pipe', 'pipe', 'inherit'], detached: true });
    this.#helper.stdin.on('error', () => {}); // It has ended, and `look` says so.
    this.#answers = createInterface(this.#helper.stdout)[Symbol.asyncIterator]();
  }

  async look(): Promise<number> {
    this.#helper.stdin.write('\n');
    const { done, value } = await this.#answers.next();
    if (done) throw new Error('limit.pl has ended, so nobody watches over the memory');
    return Number(value) / 2 ** 20;
  }

  async end(): Promise<void> {
    this.#helper.stdin.end();
    if (this.#helper.exitCode === null && this.#helper.signalCode === null) await once(this.#helper, 'exit');
  }
}

interface Process {
  pid: number;
  parent: number;
  group: number;
  /** Tells a process from a later one with the same number. */
  started: string;
}

// The runner wants the last measured share, not the peak. Send it only from
// this outer CLI, without inheriting the channel in nested limiters.
function memoryReports(): ((stamp: bigint, used: number) => void) | undefined {
  if (!import.meta.main || process.platform !== 'linux') return;
  const channel = process.env.CAULDRON_USAGE_FD ?? '';
  const fd = Number(channel.replace(/:late$/, ''));
  delete process.env.CAULDRON_USAGE_FD;
  if (!(Number.isInteger(fd) && fd >= 3)) return;
  let next = 0n;
  return (stamp, used) => {
    if (stamp < next) return;
    next = stamp + 500_000_000n;
    try {
      writeSync(fd, `${stamp} ${Math.floor(used)}\n`);
    } catch (error) {
      reportMemory = undefined;
      console.error('Could not send current job memory to the runner:', error);
    }
  };
}

let reportMemory = memoryReports();

class LinuxWatch implements Watch {
  readonly #root: Pick<Process, 'pid' | 'started'>;
  readonly #guard: ChildProcessByStdio<Writable, null, null>;
  #members = new Map<number, Process>();

  constructor(root: number) {
    this.#root = readProcess(root) ?? { pid: root, started: '' };
    // The shell learns who is there, and the end of its input tells it to end them.
    this.#guard = spawn('sh', ['-c', `while read -r all; do last=$all; done; kill -9 -${root} $last`], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
    this.#guard.stdin.on('error', () => {});
  }

  async look(): Promise<number> {
    const stamp = reportMemory && process.hrtime.bigint();
    this.#find();
    let used = 0;
    let complete = true;
    const missing = () => { complete = false; };
    for (const pid of this.#members.keys()) used += megabytesOf(pid, missing);
    // VmRSS still enforces the local limit but would overstate shared pages.
    if (stamp !== undefined) reportMemory?.(stamp, complete ? used : 0);
    return used;
  }

  async end(reportTimeout = false): Promise<void> {
    let building = false;
    let unavailable = false;
    const missed = (error: unknown) => {
      // A process or descriptor can disappear between listing it and reading it.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ESRCH') unavailable = true;
      return false;
    };
    // More than once, because a process can start another one in the meantime.
    for (let tries = 0; tries < 50; tries++) {
      this.#find();
      if (this.#members.size === 0) break;
      if (reportTimeout && tries === 0) building = [...this.#members.keys()].some((pid) => runsBuild(pid, missed));
      for (const pid of this.#members.keys()) end(pid);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    this.#guard.kill('SIGKILL');
    if (building) console.error('The build used up the time.');
    else if (unavailable) console.error('Could not check whether a build was still running.');
  }

  /**
   * A process belongs to the program if its parent or its group does, and then it stays in `#members`. So
   * it is still known after its parent has ended, or after it has left the group.
   */
  #find(): void {
    const all = readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((pid) => readProcess(Number(pid)) ?? []);
    const { pid: root, started } = this.#root;
    const members = new Map(all.filter((p) => (p.pid === root ? started : this.#members.get(p.pid)?.started) === p.started).map((p) => [p.pid, p]));
    const groups = new Set([root, ...[...members.values()].map((p) => p.group)]);
    for (let size = -1; size !== members.size; ) {
      size = members.size;
      for (const p of all) {
        if (members.has(p.pid) || !(members.has(p.parent) || groups.has(p.group))) continue;
        members.set(p.pid, p);
        groups.add(p.group);
      }
    }
    this.#members = members;
    this.#guard.stdin.write(`${[...members.keys()].join(' ')}\n`);
  }
}

// Only a script still running in this checkout counts. A shell command can mention a build
// that finished long before the test ran out of time.
const builds = new Set([
  'tools/build.sh', 'kernel/build-kernel.sh', 'kernel/build-programs.sh', 'kernel/build-busybox.sh',
  'kernel/build.mjs', 'kernel/rust-std/build.sh', 'kernel/libc/build.sh',
  'kernel/busybox/build.sh', 'kernel/toolchain/build.sh', 'cpu/build.mjs', 'cpu/blink-web/scripts/build.sh',
  'bridge/build.mjs', 'bridge/client/build.sh', 'images/scripts/build.ts', 'core/scripts/build.ts',
  'cli/tools/build.ts', 'cli/tools/curl/build.sh', 'cli/tools/git/build.sh', 'cli/terminal/build.ts',
  'loader/scripts/build.mjs', 'loader/programs/build.sh', 'machine/build.ts', 'node/build.ts', 'node/native/build.sh',
  'node/host/build.ts', 'desktop/build.ts', 'editor/scripts/build.mjs', 'editor/web/build.ts',
  'extension/build.ts', 'debugger/build.ts', 'scry/scripts/build.ts',
].map((file) => path.join(import.meta.dirname, '..', file)));

function runsBuild(pid: number, missed: (error: unknown) => boolean): boolean {
  const proc = `/proc/${pid}`;
  try {
    const [program, ...args] = readFileSync(`${proc}/cmdline`, 'utf8').split('\0', 4);
    if (args[0] === '--disable-warning=ExperimentalWarning') args.shift();
    const [script, mode] = args;
    if (!program || !script || script.startsWith('-') || mode === 'check' || mode === 'check-macos') return false;
    if (script.endsWith('.sh')) {
      if (!['sh', 'dash', 'bash'].includes(path.basename(program))) return false;
      // Several build scripts change their own working directory. The shell keeps the script open.
      return readdirSync(`${proc}/fd`).some((fd) => {
        try {
          const file = readlinkSync(`${proc}/fd/${fd}`);
          return path.basename(file) === path.basename(script) && builds.has(file);
        } catch (error) {
          return missed(error);
        }
      });
    }
    return path.basename(program) === 'node' && builds.has(path.resolve(readlinkSync(`${proc}/cwd`), script));
  } catch (error) {
    return missed(error);
  }
}

/** Nothing if it has ended, also if its parent has not asked about it yet. */
function readProcess(pid: number): Process | undefined {
  try {
    // The name of the program is in brackets, and can contain anything.
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').split(' ');
    return fields[0] === 'Z' ? undefined : { pid, parent: Number(fields[1]), group: Number(fields[2]), started: fields[19]! };
  } catch {
    return undefined;
  }
}

function megabytesOf(pid: number, missing: () => void): number {
  const read = (file: string, field: string) => Number(new RegExp(`^${field}:\\s+(\\d+)`, 'm').exec(readFileSync(`/proc/${pid}/${file}`, 'utf8'))?.[1] ?? 0) / 1024;
  try {
    // Shared memory counts in parts here.
    const pss = read('smaps_rollup', 'Pss');
    if (!pss) missing();
    return pss;
  } catch {
    missing();
    // It has ended, or this is somebody else's program.
    try {
      return read('status', 'VmRSS');
    } catch {
      return 0;
    }
  }
}

function end(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // It has ended already.
  }
}

function startInTree(program: string, args: readonly string[], { megabytes, seconds }: Required<Limits>, options: SpawnOptions): Limited {
  // In a process group of its own, which has the same number.
  const child = spawn(program, args, { ...options, detached: true });
  let reason: Ended['reason'];
  let peakMegabytes = 0;
  let stopped: Promise<void> | undefined;
  let next: NodeJS.Timeout | undefined;
  const watch = child.pid ? new (process.platform === 'linux' ? LinuxWatch : MacWatch)(child.pid) : undefined;

  const stop = (why?: Ended['reason']): Promise<void> => {
    if (!stopped) {
      reason = why;
      stopped = watch?.end(import.meta.main && why === 'time') ?? Promise.resolve();
    }
    return stopped;
  };
  const look = async (): Promise<void> => {
    const used = await watch!.look();
    if (stopped) return;
    peakMegabytes = Math.max(peakMegabytes, used);
    if (used > megabytes) await stop('memory');
    else next = setTimeout(start, used > megabytes / 2 ? 100 : 500);
  };
  const time = seconds < Infinity ? setTimeout(() => stop('time'), seconds * 1000) : undefined;

  const { promise: ended, resolve, reject } = Promise.withResolvers<Ended>();
  // Without a watch, there is no limit. So the program must not go on.
  const start = () => void look().catch((error) => stopped || (reject(error), end(-child.pid!)));
  child.on('error', reject);
  child.on('exit', async (code, name) => {
    clearTimeout(time);
    await stop(reason);
    clearTimeout(next);
    const status = reason === 'time' ? 124 : reason === 'memory' ? 137 : (code ?? 128 + constants.signals[name!]);
    resolve({ status, reason, peakMegabytes: Math.round(peakMegabytes) });
  });
  if (watch) start();
  return { child, ended, stop: () => stop().then(() => ended) };
}

// --- Windows -----------------------------------------------------------------------------------------

function startInJob(program: string, args: readonly string[], { megabytes, seconds }: Required<Limits>, options: SpawnOptions): Limited {
  const folder = mkdtempSync(path.join(tmpdir(), 'cauldron-limit-'));
  const peakFile = path.join(folder, 'peak');
  const script = path.join(import.meta.dirname, 'limit.ps1');
  const limit = megabytes < Infinity ? String(megabytes) : '0';
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, limit, peakFile, program, ...args], options);
  let reason: Ended['reason'];
  const time = seconds < Infinity ? setTimeout(() => ((reason = 'time'), child.kill()), seconds * 1000) : undefined;
  const ended = new Promise<Ended>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(time);
      let peakMegabytes = 0;
      try {
        peakMegabytes = Number(readFileSync(peakFile, 'utf8'));
      } catch {
        // The script was ended before it could write it.
      }
      rmSync(folder, { recursive: true, force: true });
      resolve({ status: reason === 'time' ? 124 : (code ?? 1), reason, peakMegabytes });
    });
  });
  // The job ends together with the script.
  return { child, ended, stop: () => (child.kill(), ended) };
}

// --- Places ------------------------------------------------------------------------------------------

/** In seconds and MB. What may take longer or needs as much counts as heavy: only a few of them run at the same time. */
const LONG = 15 * 60;
const LARGE = 5000;

async function waitForPlace({ seconds = Infinity, megabytes = 0 }: Limits): Promise<void> {
  const main = process.env.CAULDRON_MAIN; // From env.sh.
  if (!main || process.env.CAULDRON_PLACE) return; // What runs inside of another one has a place already.
  for (let isWaiting = false; ; isWaiting = true) {
    const [all = 0, heavy = 0] = placesIn(main);
    if (all === 0) return;
    // Heavy ones only take the first places, and the others begin at the end. So the heavy ones never fill all.
    const isHeavy = seconds > LONG || megabytes >= LARGE;
    const places = Array.from({ length: isHeavy ? heavy : all }, (_, place) => place);
    for (const place of isHeavy ? places : places.reverse()) {
      if (!(await take(portOf(main) + place))) continue;
      process.env.CAULDRON_PLACE = String(place);
      return;
    }
    if (!isWaiting) console.error(`Waits until one of ${places.length} other tests on this PC ends.`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function placesIn(main: string): number[] {
  try {
    return readFileSync(path.join(main, '.cache', 'places'), 'utf8').trim().split(/\s+/).map(Number);
  } catch {
    return [];
  }
}

/** Another one for each folder, so that two copies of the project do not wait for each other. */
function portOf(main: string): number {
  return 20_000 + ([...main].reduce((hash, letter) => (hash * 31 + letter.codePointAt(0)!) >>> 0, 7) % 1_500) * 20;
}

/** Holds a port of this PC until this process ends. However it ends, the system gives the port back. */
function take(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const server = createServer().unref();
  server.on('error', () => resolve(false));
  server.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve(true));
  return promise;
}

// --- Command line ------------------------------------------------------------------------------------

if (import.meta.main) {
  const limits: Limits = {};
  const command = process.argv.slice(2);
  while (command[0]?.startsWith('--')) {
    const [, name, value] = /^--(memory|time)=(.+)$/.exec(command.shift()!) ?? [];
    if (!name || !(Number(value) > 0)) throw new Error('Usage: node limit.ts [--memory=MB] [--time=SECONDS] program [arguments]');
    limits[name === 'memory' ? 'megabytes' : 'seconds'] = Number(value);
  }
  const [program, ...args] = command;
  if (!program) throw new Error('Name a program to run');
  await waitForPlace(limits);
  const { ended, stop } = startLimited(program, args, { ...limits, stdio: 'inherit' });
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGALRM', 'SIGQUIT'] as const) {
    process.on(name, () => stop().then(() => process.exit(128 + (constants.signals[name] ?? 0))));
  }
  const { status, reason, peakMegabytes } = await ended;
  if (reason === 'time') console.error(`Stopped after ${limits.seconds} seconds.`);
  if (reason === 'memory') console.error('Stopped, because it used too much memory.');
  if (limits.megabytes && limits.megabytes < Infinity) console.error(`Memory: at most ${peakMegabytes} MB. The limit is ${limits.megabytes} MB.`);
  // Only stderr has a report of ours. Even if its reader has already
  // closed the pipe, the exit code still belongs to the command.
  await new Promise<void>((resolve) => {
    process.stderr.once('error', () => resolve());
    process.stderr.write('', () => resolve());
  });
  process.exit(status);
}
