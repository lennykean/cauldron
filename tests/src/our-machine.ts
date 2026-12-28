// Our machine, in Node or in a page of Chrome. Each process has one machine, and is used
// again until something goes wrong in it.
import { type ChildProcess, fork } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lastCalls, type Traced } from './calls.ts';
import { argumentsFor, openImage } from './image-settings.ts';
import type { Order, Reply } from './machine-host.ts';
import type { Kind } from './machines.ts';
import { tree } from './paths.ts';
import { withSlot } from './slots.ts';
import type { Command, Outcome, Target } from './types.ts';

/** After this many containers, a process is replaced, so that a leak does not fill the PC. */
const MAX_USES = 100;
/** How long the machine may take on top of the program, for unpacking the image and cleaning up. */
const EXTRA_SECONDS = 60;

interface Host {
  process: ChildProcess;
  uses: number;
}

export class OurMachine implements Target {
  /** On `disk` it is the one in Node too, but the files of containers are not in memory. */
  readonly name: Kind;
  readonly #idle: Host[] = [];
  readonly #all = new Set<ChildProcess>();
  /** A new machine for every container. Slower, but finds out whether machines wear out. */
  readonly #isFresh: boolean;
  readonly #rewind: number | undefined;
  readonly #asleep: boolean;
  /** How many times a process has given up its memory, with `asleep`. */
  sleeps = 0;

  constructor(name: OurMachine['name'], { fresh = false, asleep = false, rewind }: { fresh?: boolean; asleep?: boolean; rewind?: number } = {}) {
    this.name = name;
    this.#isFresh = fresh;
    this.#rewind = rewind;
    this.#asleep = asleep;
    checkBuild();
    process.on('exit', () => this.#killAll());
  }

  async run(command: Command, limitSeconds: number): Promise<Outcome> {
    const order = { ...(await orderFor(command, limitSeconds)), rewind: this.#rewind };
    return withSlot('machine', async () => {
      const host = this.#idle.pop() ?? this.#start(this.#asleep ? 'asleep' : '');
      host.uses++;
      const reply = await this.#send(host, order, limitSeconds);
      if (reply.broken || reply.timedOut || this.#isFresh || host.uses >= MAX_USES) this.#kill(host);
      else this.#idle.push(host);
      this.sleeps += reply.sleeps ?? 0;
      const outcome = outcomeOf(reply);
      if (!reply.hangs) return outcome;
      // Again, to find out what it waits for.
      const { calls } = await this.#trace(order, limitSeconds);
      return { ...outcome, log: [outcome.log, ...lastCalls(calls)].filter(Boolean).join('\n') };
    });
  }

  /** The same, and what the programs have called. */
  async trace(command: Command, limitSeconds: number): Promise<Traced> {
    const order = await orderFor(command, limitSeconds);
    return withSlot('machine', () => this.#trace(order, limitSeconds));
  }

  async #trace(order: Order, limitSeconds: number): Promise<Traced> {
    const host = this.#start('strace');
    const reply = await this.#send(host, order, limitSeconds);
    this.#kill(host);
    return { outcome: outcomeOf(reply), calls: new Map(reply.calls) };
  }

  async close(): Promise<void> {
    this.#killAll();
  }

  #start(mode = ''): Host {
    const child = fork(fileURLToPath(new URL('./machine-host.ts', import.meta.url)), [this.name, mode], {
      execArgv: ['--max-old-space-size=3000', '--disable-warning=ExperimentalWarning'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.#all.add(child);
    return { process: child, uses: 0 };
  }

  #send({ process: child }: Host, order: Order, limitSeconds: number): Promise<Reply> {
    return new Promise((resolve) => {
      let output = '';
      const onOutput = (data: Buffer): void => void (output = (output + data).slice(-5000));
      const finish = (reply: Reply): void => {
        clearTimeout(timer);
        child.removeAllListeners('message').removeAllListeners('exit');
        child.stdout?.off('data', onOutput);
        child.stderr?.off('data', onOutput);
        resolve(output ? { ...reply, log: `${reply.log}\n${output}`.trim() } : reply);
      };
      const failed = (broken: string): Reply => ({ code: null, stdout: '', stderr: '', ms: 0, timedOut: false, log: '', broken });
      const timer = setTimeout(() => finish(failed('The machine did not answer any more.')), (limitSeconds + EXTRA_SECONDS) * 1000);
      child.stdout?.on('data', onOutput);
      child.stderr?.on('data', onOutput);
      child.once('message', (reply) => finish(reply as Reply));
      child.once('exit', (code, signal) => finish(failed(`The machine's process ended with ${signal ?? code}.\n${output}`.trim())));
      child.send(order);
    });
  }

  /** A machine in Node can be stopped at any time. Chrome has to be closed, and a disk deleted. */
  #kill({ process: child }: Host): void {
    this.#all.delete(child);
    if (this.name === 'node' || !child.connected) child.kill('SIGKILL');
    else child.send('stop');
  }

  #killAll(): void {
    for (const child of this.#all) this.#kill({ process: child, uses: 0 });
  }
}

async function orderFor(command: Command, limitSeconds: number): Promise<Order> {
  const { archive, configuration } = await openImage(command.image);
  return {
    archive,
    files: command.files ?? [],
    args: argumentsFor(command, configuration),
    env: environmentFor(command, configuration.Env ?? []),
    workingDir: command.workingDir ?? (configuration.WorkingDir || '/'),
    user: command.user ?? configuration.User ?? '',
    terminal: command.terminal ?? false,
    input: command.input ?? '',
    typing: command.typing,
    internet: command.internet ?? false,
    limitSeconds,
  };
}

const outcomeOf = ({ calls: _calls, sleeps: _sleeps, ...outcome }: Reply): Outcome => outcome;

/** The variables that Docker sets, those of the image, and those of the command. */
function environmentFor(command: Command, ofImage: string[]): string[] {
  const all = new Map<string, string>();
  const base = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOSTNAME=test'];
  if (command.terminal) base.push('TERM=xterm');
  // As in Docker, a home folder is set by who starts the program.
  for (const entry of [...base, ...ofImage, ...(command.env ?? [])]) all.set(entry.split('=', 1)[0], entry);
  return [...all.values()];
}

/** The newest change in a folder with sources, in milliseconds since 1970. */
function newest(folder: string): number {
  let time = 0;
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /\.(rs|wat|toml|sh|mjs)$/.test(entry.name)) {
      time = Math.max(time, statSync(join(entry.parentPath, entry.name)).mtimeMs);
    }
  }
  return time;
}

/** Tests of an old kernel lead to wrong conclusions, so this says when one is used. */
function checkBuild(): void {
  const parts = [
    { file: 'kernel/build/babayaga.wasm', sources: ['kernel/babayaga/src'], command: 'kernel/build-kernel.sh' },
    { file: 'cpu/dist/emulator.wasm', sources: ['cpu/crates'], command: 'node cpu/build.mjs' },
  ];
  for (const { file, sources, command } of parts) {
    const path = join(tree, file);
    if (!existsSync(path)) throw new Error(`${file} does not exist. Build it: ${command}`);
    if (sources.some((folder) => newest(join(tree, folder)) > statSync(path).mtimeMs)) {
      console.error(`Careful: ${file} is older than its sources. Build it: ${command}`);
    }
  }
}
