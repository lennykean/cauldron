#!/usr/bin/env node
// Runs containers on the machine from the command line. `node machine/cli.ts help`
// shows how. It is meant for people who work on the machine, so it can also show
// what happens inside.
import { createWriteStream, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { readVolume } from './cli/folders.ts';
import { openImage, listImages, type ImageConfig } from './cli/images.ts';
import { HELP, parseOptions, type RunOptions, UsageError } from './cli/options.ts';
import { describe, type Times } from './cli/statistics.ts';
import { connect, terminalSize } from './cli/terminal.ts';
import type { CliMachine } from './chrome/machine.ts';
import {
  type ContainerSpec,
  Machine,
  type MachineEvents,
  type MachineOptions,
  type Program,
  type RuntimeError,
} from './src/machine.ts';

/** Docker uses these exit codes too. */
const FAILED = 125;
const CANNOT_RUN = 126;
const NOT_FOUND = 127;
/** As for `timeout`. */
const TIMED_OUT = 124;

const DEFAULT_PATH = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

const say = (text: string) => writeText(`${text}\n`);

/** Writes everything to stderr, also if whoever reads it is slow. Node only says EAGAIN then. */
function writeText(text: string): void {
  let bytes: Uint8Array = Buffer.from(text);
  while (bytes.length) {
    try {
      bytes = bytes.subarray(writeSync(2, bytes));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}

/** What the container runs: the image's settings, changed by the options. */
function programFor(options: RunOptions, config: ImageConfig, hostname: string): Program {
  const entrypoint = options.entrypoint === undefined ? config.Entrypoint ?? [] : [options.entrypoint].filter(Boolean);
  // Another entry point does not go with the image's arguments.
  const command = options.command.length || options.entrypoint !== undefined ? options.command : config.Cmd ?? [];
  const args = [...entrypoint, ...command];
  if (!args.length) throw new UsageError('This image has no program of its own. Which one?');
  const env = new Map<string, string>();
  const set = (entry: string) => {
    const at = entry.indexOf('=');
    const value = at < 0 ? process.env[entry] : entry.slice(at + 1);
    if (value !== undefined) env.set(at < 0 ? entry : entry.slice(0, at), value);
  };
  set(DEFAULT_PATH);
  set(`HOSTNAME=${hostname}`);
  if (options.terminal) set('TERM=xterm');
  for (const entry of [...(config.Env ?? []), ...options.env]) set(entry);
  return {
    args,
    env: [...env].map(([name, value]) => `${name}=${value}`),
    workingDir: options.workingDir ?? (config.WorkingDir || '/'),
    user: options.user ?? config.User ?? '',
    terminal: options.terminal ? terminalSize() : null,
    input: options.input,
  };
}

function containerFor(options: RunOptions, config: ImageConfig, index: number): ContainerSpec {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const hostname = options.hostname ?? id.slice(0, 12);
  // Where Docker puts the containers that nobody has given a network.
  const address = options.network ? `172.17.0.${2 + index}` : '127.0.0.1';
  return {
    id,
    image: '',
    program: programFor(options, config, hostname),
    hostname,
    domainname: '',
    files: [
      { path: '/etc/hostname', text: `${hostname}\n` },
      { path: '/etc/hosts', text: `127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n${address}\t${hostname}\n` },
      { path: '/etc/resolv.conf', text: 'nameserver 127.0.0.11\noptions ndots:0\n' },
    ],
    mounts: [],
    networks: options.network ? [{
      network: 'bridge',
      address,
      prefixLength: 16,
      gateway: '172.17.0.1',
      mac: `02:42:ac:11:00:${(2 + index).toString(16).padStart(2, '0')}`,
      names: [hostname],
    }] : [],
    ports: options.ports,
    limits: {},
    shmSize: 64 << 20,
    init: false,
  };
}

async function startMachine({ chrome, disk }: RunOptions, options: MachineOptions & MachineEvents): Promise<CliMachine> {
  if (chrome && disk) throw new UsageError('--disk only works in Node');
  if (chrome) return (await import('./chrome/machine.ts')).startInChrome(options);
  if (disk) return (await import('./cli/disk.ts')).startOnDisk(options);
  const machine = await Machine.start(options);
  return Object.assign(machine, {
    createFrom: async (container: ContainerSpec, archive: string) =>
      machine.create(container, new Uint8Array(await readFile(archive))),
  });
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Shows the processes of a container, and which of them are getting anywhere. */
async function sayWhatRuns(machine: CliMachine, container: string): Promise<void> {
  const times = new Map((await machine.processes(container)).map(({ pid, cpuTime }) => [pid, cpuTime]));
  await delay(100);
  const seconds = (time: number) => `${(time / 1e9).toFixed(1)} s`;
  const rows = (await machine.processes(container)).map(({ pid, parent, state, threads, cpuTime, args, name }) => {
    const isBusy = cpuTime > (times.get(pid) ?? 0);
    const command = args.join(' ').replace(/\s+/g, ' ') || `[${name}]`;
    return [pid, parent, state, threads, seconds(cpuTime) + (isBusy ? ', and runs' : ''), command.slice(0, 100)].map(String);
  });
  const table = [['PID', 'PARENT', 'STATE', 'THREADS', 'CPU TIME', 'COMMAND'], ...rows];
  const widths = table[0].map((_, index) => Math.max(...table.map((row) => row[index].length)));
  say(table.map((row) => row.map((cell, index) => cell.padEnd(widths[index])).join('  ').trimEnd()).join('\n'));
}

/** The milliseconds of CPU time since then. */
function cpuTime(since: NodeJS.CpuUsage): number {
  const { user, system } = process.cpuUsage(since);
  return (user + system) / 1000;
}

/** Returns the exit code. */
async function run(args: string[]): Promise<number> {
  const options = parseOptions(args);
  const { archive, config } = await openImage(options.image);
  const volumes = (await Promise.all(options.volumes.map(readVolume))).flat();
  // A mistake in the command line should show before anything starts.
  programFor(options, config, '');
  const trace = await openTrace(options);
  const start = performance.now();
  const machine = await startMachine(options, {
    strace: Boolean(trace),
    traceJit: options.traceJit,
    stats: options.stats,
    ...(options.memoryLimit && { pool: { memoryLimit: options.memoryLimit * 2 ** 20 } }),
    onLog: say,
    onBroken: options.debug ? (text) => say(`The program broke: ${text}`) : undefined,
    onTrace: trace?.add,
  });
  const times: Times = { machine: performance.now() - start, files: 0, programs: [], cpu: [], own: [] };
  let timer;
  let running: string | undefined;
  const over = Promise.withResolvers<number>();
  if (options.timeout) {
    timer = setTimeout(async () => {
      say(`The program did not end within ${options.timeout} s.`);
      const answer = running ? sayWhatRuns(machine, running) : undefined;
      await Promise.race([answer, delay(1000)]).catch((error) => say(`It is not known what still runs: ${error}`));
      over.resolve(TIMED_OUT);
    }, options.timeout * 1000);
  }
  try {
    let code = 0;
    for (let index = 0; index < options.repeat; index++) {
      const container = containerFor(options, config, index);
      const before = performance.now();
      await machine.createFrom(container, archive);
      if (volumes.length) await machine.addFiles(container.id, volumes);
      const ready = performance.now();
      const cpu = process.cpuUsage();
      times.files += ready - before;
      const program = await machine.start(container);
      running = container.id;
      const finish = async () => {
        await connect(program, options, () => over.resolve(FAILED));
        return (await program.exit()).code;
      };
      code = await Promise.race([finish(), over.promise, machine.broken]);
      times.programs.push(performance.now() - ready);
      // Chrome has processes of its own.
      if (!options.chrome) times.cpu.push(cpuTime(cpu));
      if (options.stats) {
        // The workers report what they have counted a little later than the kernel reports the exit.
        await delay(100);
        const before = times.own.reduce((sum, time) => sum + time, 0);
        times.own.push((await machine.statistics()).counts.cpuTime - before);
      }
      if (code === TIMED_OUT) break;
      await machine.remove(container.id);
    }
    await trace?.flush();
    if (options.stats) say(`\n${describe(times, await machine.statistics())}`);
    return code;
  } finally {
    clearTimeout(timer);
    await trace?.flush();
    await machine.stop();
  }
}

/** The log for --strace. */
async function openTrace({ strace }: RunOptions): Promise<{ add(event: unknown): void; flush(): Promise<void> } | undefined> {
  if (strace === undefined) return undefined;
  const { TraceLog } = await import('./src/strace.ts');
  const file = strace ? createWriteStream(strace) : undefined;
  const log = new TraceLog(
    (text) => {
      if (file) file.write(text);
      else writeText(text);
    },
    { color: !file && process.stderr.isTTY, times: Boolean(file) },
  );
  return {
    add: (event) => log.add(event as never),
    flush: async () => {
      log.flush();
      if (file) await new Promise<void>((resolve) => file.write('', () => resolve()));
    },
  };
}

async function main([command, ...args]: string[]): Promise<number> {
  switch (command) {
    case 'run':
      return run(args);
    case 'images':
      for (const { name, megabytes } of listImages()) console.log(`${name.padEnd(20)}${megabytes.toFixed(0).padStart(5)} MB`);
      return 0;
    case undefined:
    case 'help':
    case '--help':
    case '-h':
      console.log(HELP);
      return 0;
    default:
      throw new UsageError(`Unknown command ${command}. Try: node machine/cli.ts help`);
  }
}

const EXIT_CODES: Partial<Record<RuntimeError['kind'], number>> = { programNotFound: NOT_FOUND, cannotRun: CANNOT_RUN };

const code = await main(process.argv.slice(2)).catch((error: Error & { kind?: RuntimeError['kind'] }) => {
  say(`machine: ${error instanceof UsageError || error.kind ? error.message : error.stack}`);
  return (error.kind && EXIT_CODES[error.kind]) ?? FAILED;
});
// `exit` would throw away what a pipe has not taken yet.
await new Promise((resolve) => process.stdout.write('', resolve));
process.exit(code);
