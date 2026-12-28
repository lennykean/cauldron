// Where interactive programs run: in real Docker, and on our machine.
import { randomBytes } from 'node:crypto';
import type { Socket } from 'node:net';
import { readFile } from 'node:fs/promises';
import type { CliMachine } from '../../machine/chrome/machine.ts';
import type { NewFile } from '../../machine/src/files.ts';
import type { ProcessHandle, Program as Start } from '../../machine/src/machine.ts';
import { call, connect } from '../src/docker.ts';
import { openImage } from '../src/image-settings.ts';
import { getImage } from '../src/images.ts';
import { specFor } from '../src/machine-job.ts';
import { type Kind, startMachine } from '../src/machines.ts';
import type { Size } from './screen.ts';

export interface Command {
  image: string;
  args: string[];
  env: string[];
  /** Files of this PC, by the paths where the container has them. */
  files: Record<string, string>;
}

/** A program in a terminal. */
export interface Program {
  type(text: string): void;
  resize(size: Size): Promise<void>;
  /** Calls `add` for each piece of output, until there is no more. Then returns the exit code. */
  follow(add: (output: Uint8Array) => Promise<void>): Promise<number>;
}

export interface Container {
  program: Program;
  /** The same as `docker exec -it`. */
  exec(args: string[], env: string[], size: Size): Promise<Program>;
  /** Do all programs in it wait for something? Or has it ended? */
  state(): Promise<'busy' | 'idle' | 'ended'>;
  /** Ends everything in it. */
  close(): Promise<void>;
}

export interface Place {
  start(command: Command, size: Size): Promise<Container>;
  close(): Promise<void>;
}

const TERM = 'TERM=xterm-256color';

// --- Real Docker ----------------------------------------------------------------------------

/** `path` is the container or the `exec` in Docker's API. */
function inDocker(socket: Socket, path: string): Program {
  return {
    type: (text) => void socket.write(text),
    resize: async ({ width, height }) => void (await call('POST', `${path}/resize?h=${height}&w=${width}`)),
    async follow(add) {
      for await (const chunk of socket) await add(chunk as Buffer);
      if (path.startsWith('/exec')) return ((await call('GET', `${path}/json`)) as { ExitCode: number }).ExitCode;
      return ((await call('POST', `${path}/wait`)) as { StatusCode: number }).StatusCode;
    },
  };
}

const PREFIX = 'cauldron-screens-';
let cleaned: Promise<void> | undefined;

/** Removes containers of runs that somebody has killed. Their names have the number of the process. */
async function removeOld(): Promise<void> {
  const filters = encodeURIComponent(JSON.stringify({ name: [PREFIX] }));
  const found = (await call('GET', `/containers/json?all=1&filters=${filters}`)) as { Names: string[] }[];
  for (const name of found.flatMap(({ Names }) => Names)) {
    const pid = Number(name.slice(1).match(/^cauldron-screens-(\d+)-/)?.[1]);
    if (pid && !isAlive(pid)) await call('DELETE', `/containers${name}?force=1&v=1`).catch(() => {});
  }
}

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

export const docker: Place = {
  async start({ image, args, env, files }, { width, height }) {
    await (cleaned ??= removeOld());
    const path = `/containers/${PREFIX}${process.pid}-${randomBytes(4).toString('hex')}`;
    const body = {
      Image: (await getImage(image)).reference,
      Entrypoint: args,
      Cmd: [],
      Env: [TERM, ...env],
      Hostname: 'test',
      Tty: true,
      OpenStdin: true,
      HostConfig: { NetworkMode: 'none', ConsoleSize: [height, width], Binds: Object.entries(files).map(([to, from]) => `${from}:${to}:ro`) },
    };
    await call('POST', `/containers/create?name=${path.split('/').at(-1)}&platform=linux/arm64`, body);
    const close = async (): Promise<void> => void (await call('DELETE', `${path}?force=1&v=1`).catch(() => {}));
    try {
      const program = inDocker(await connect(`${path}/attach?stream=1&stdin=1&stdout=1&stderr=1`), path);
      await call('POST', `${path}/start`);
      return {
        program,
        async exec(args, env, { width, height }) {
          const wanted = { Cmd: args, Env: [TERM, ...env], AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true };
          const { Id } = (await call('POST', `${path}/exec`, wanted)) as { Id: string };
          const socket = await connect(`/exec/${Id}/start`, { Tty: true, ConsoleSize: [height, width] });
          return inDocker(socket, `/exec/${Id}`);
        },
        async state() {
          // It has ended if this fails, or if there are no processes.
          const answer = await call('GET', `${path}/top?ps_args=-eo%20pid,stat`).catch(() => null);
          const processes = (answer as { Processes: string[][] | null } | null)?.Processes;
          if (!processes?.length) return 'ended';
          return processes.some(([, state]) => /^[RD]/.test(state)) ? 'busy' : 'idle';
        },
        close,
      };
    } catch (error) {
      await close();
      throw error;
    }
  },
  async close() {},
};

// --- Our machine ----------------------------------------------------------------------------

const encoder = new TextEncoder();

function here(process: ProcessHandle): Program {
  return {
    type: (text) => void process.input(encoder.encode(text)).catch(() => {}),
    resize: (size) => process.resize(size),
    async follow(add) {
      for (let output; (output = await process.output()); ) await add(output.data);
      return (await process.exit()).code;
    },
  };
}

/** Containers run one after the other on the same machine. After an error, call `close`. */
export function ourMachine(kind: Kind, log: (text: string) => void): Place {
  let started: Promise<CliMachine> | undefined;
  return {
    async start({ image, args, env, files }, size) {
      started ??= startMachine(kind, { onLog: log, onBroken: (text) => log(`A program broke: ${text}`) });
      const machine = await started;
      const { archive, configuration } = await openImage(image);
      const base = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOSTNAME=test', TERM];
      const variables = [...new Map([...base, ...(configuration.Env ?? []), ...env].map((entry) => [entry.split('=', 1)[0], entry])).values()];
      const program = (args: string[], env: string[], size: Size): Start =>
        ({ args, env, workingDir: configuration.WorkingDir || '/', user: configuration.User ?? '', terminal: size, input: true });
      const job = { args, env: variables, workingDir: '/', user: '', terminal: true, input: '', internet: false, limitSeconds: 0 };
      const spec = { ...specFor(job), program: program(args, variables, size) };
      await machine.createFrom(spec, archive);
      const read = async ([to, from]: [string, string]): Promise<[string, NewFile]> => [to, { mode: 0o755, content: new Uint8Array(await readFile(from)) }];
      await machine.addFiles(spec.id, await Promise.all(Object.entries(files).map(read)));
      const first = await machine.start(spec);
      return {
        program: here(first),
        async state() {
          // The fourth number says how many threads run.
          const load = await machine.readFile(spec.id, '/proc/loadavg').catch(() => null);
          if (load === null) return 'ended';
          return / 0\//.test(new TextDecoder().decode(load)) ? 'idle' : 'busy';
        },
        exec: async (args, env, size) => here(await machine.exec(spec.id, program(args, [...variables, ...env], size))),
        close: async () => {
          await machine.kill(spec.id, 1, 9);
          await first.exit();
          await machine.remove(spec.id);
        },
      };
    },
    async close() {
      const machine = started;
      started = undefined;
      await (await machine)?.stop();
    },
  };
}
