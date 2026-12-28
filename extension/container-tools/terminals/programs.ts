// What can run in a terminal.

import { ApiError } from '@cauldron/api-client';
import type { Clients } from '../place.ts';
import { variables } from '../src/programs.ts';
import type { Program } from './session.ts';
import type { Start } from './start.ts';

/** What programs ask for before they use colors and so on. VS Code sets the same. */
export const TERMINAL = { TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'vscode' };

export interface ExecOptions {
  /** The ID. */
  container: string;
  command: string[];
  folder?: string;
  env?: Readonly<Record<string, string>>;
  user?: string;
}

/** The exit code of whatever still runs when its container stops. */
export const KILLED = 137;
/** The programs of a container end a moment before it does, in milliseconds. */
const LAST_MOMENT = 1000;

/**
 * Whoever stops a container knows why its terminals close, and VS Code would show an error for each. After a restart it
 * runs again already, but it has ended since the program `began`.
 */
export async function hasStopped({ containers }: Clients['docker'], container: string, began: number, strict = false): Promise<boolean> {
  for (const end = performance.now() + LAST_MOMENT; performance.now() < end; ) {
    const info = await containers.inspect(container).catch((error) => {
      if (!strict || (error instanceof ApiError && error.status === 404)) return null;
      throw error;
    });
    if (!info?.State.Running || Date.parse(info.State.FinishedAt) > began) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/**
 * Another program in a container that runs, as with `docker exec`. The options can wait for the container. With
 * `whenBack`, the program starts again when the container has stopped and runs again, or another one in its place.
 */
export function execIn({ docker, cauldron }: Clients, title: string, find: (signal: AbortSignal) => Promise<ExecOptions>, whenBack?: (signal: AbortSignal) => Promise<void>, start?: Start): Program {
  let id = '';
  let container = '';
  let began = 0;
  let folder: string | undefined;
  // After a rebuild, there is not even the container any more.
  const codeOf = () => docker.exec.inspect(id).then(({ ExitCode }) => ExitCode, () => KILLED);
  return {
    title,
    beforeShell: start,
    async start(size, signal) {
      const { command, env, user, ...options } = await find(signal);
      signal.throwIfAborted();
      container = options.container;
      folder = options.folder;
      const created = await docker.exec.create(container, {
        Cmd: command,
        Env: variables({ ...TERMINAL, ...env }),
        WorkingDir: folder,
        User: user,
        Tty: true,
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        ConsoleSize: [size.height, size.width],
        signal,
      });
      id = created.Id;
      began = Date.now();
      return docker.exec.start(id, { tty: true, signal });
    },
    pid: async () => (await docker.exec.inspect(id)).Pid,
    folder: () => folder ?? '/',
    resize: (size) => docker.exec.resize(id, size),
    async exitCode() {
      // A shell can wait for a rebuilt container, but a start command needs its true status.
      const code = this.beforeShell ? (await docker.exec.inspect(id)).ExitCode : await codeOf();
      return code === KILLED && (await hasStopped(docker, container, began, !!this.beforeShell)) ? 0 : code;
    },
    async pause(signal) {
      if (!whenBack || (await codeOf()) !== KILLED || !(await hasStopped(docker, container, began))) return undefined;
      return { text: `${title} has stopped. A new shell opens here as soon as it runs again.`, ready: whenBack(signal) };
    },
    signal: (name) => cauldron.kill(id, name),
    // As from a terminal that is gone. Docker lets the program run.
    close: async () => void (id && (await cauldron.kill(id, 'SIGHUP'))),
  };
}

/** The program that the container was made for, as with `docker attach`. Starts with what it has already printed. */
export function mainProgramOf({ docker: { containers } }: Clients, title: string, container: string): Program {
  return {
    title,
    start: (size, signal) => {
      void containers.resize(container, size).catch(() => {});
      return containers.attach(container, { logs: true, signal });
    },
    pid: async () => (await containers.inspect(container)).State.Pid,
    folder: () => '/',
    resize: (size) => containers.resize(container, size),
    exitCode: async () => (await containers.inspect(container)).State.ExitCode,
    signal: (killSignal) => containers.kill(container, { killSignal }),
    // The container goes on, because it was there before the terminal.
    close: () => Promise.resolve(),
  };
}
