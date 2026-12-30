// A project shell belongs to one editor window. Its exec and screen survive the client's engine connection.
import { ApiError, type Terminal } from '@cauldron/api-client';
import type { Clients, Place } from '../place.ts';
import { variables } from '../src/programs.ts';
import { PROJECT_SHELL } from './addresses.ts';
import { hasStopped, KILLED, TERMINAL, type ExecOptions } from './programs.ts';
import type { Program } from './session.ts';

const PROJECT = 'cauldron.shell.project';
const WINDOW = 'cauldron.shell.window';
const FOLDER = 'cauldron.shell.folder';

export interface Shell {
  id: string;
  container: string;
  window: string;
  folder: string;
  number: number;
}

/** Each browser window holds a distinct lock on this project. */
export function shellOfWindow(terminal: Terminal, project: string, container: string, window: string): Shell | undefined {
  const { labels, id, state } = terminal;
  const number = Number(labels[PROJECT_SHELL]);
  const folder = labels[FOLDER];
  if (!Number.isInteger(number) || number < 1 || number >= 2 ** 31 || !folder) return;
  if (state !== 'running' || labels[PROJECT] !== project || terminal.container !== container || labels[WINDOW] !== window) return;
  return { id, container, window, folder, number };
}

interface Options {
  clients(): Clients;
  place: Place;
  number: number;
  find(): Promise<ExecOptions & { window: string }>;
  whenBack(signal: AbortSignal): Promise<void>;
  previous?: Shell;
}

export function projectShell({ clients, place, number, find, whenBack, previous }: Options): Program {
  let shell = previous;
  let current = clients();
  let began = Date.now();
  let attached = false;
  let checking: Promise<boolean> | undefined;
  const codeOf = async () => {
    try {
      return (await current.docker.exec.inspect(shell!.id)).ExitCode;
    } catch (error) {
      // The container and its exec can already be gone after a rebuild.
      if (error instanceof ApiError && error.status === 404) return KILLED;
      throw error;
    }
  };
  return {
    id: number,
    mark: String(number),
    title: place.containerName,
    engine: clients,
    async start(size, signal, resumed) {
      attached = false;
      checking = undefined;
      current = clients();
      const { terminals } = current.cauldron;
      if (shell || resumed) {
        // Attaching to a 'created' terminal would run its command. Never start anything on Resume.
        const before = shell;
        // Closing the terminal cancels the attachment, but still needs the answer to remove the right exec.
        checking = terminals.list({ signal: current.gone }).then((records) => {
          if (!before || (place.container && place.container !== before.container)) return false;
          const record = records.find((one) => one.id === before.id);
          return !!record && shellOfWindow(record, place.name, before.container, before.window)?.number === number;
        });
        if (!(await checking)) throw Object.assign(new Error('Environment shell unavailable.'), { code: 1 });
      } else {
        const { container, command, env, user, folder = place.folder, window } = await find();
        signal.throwIfAborted();
        const id = await terminals.create({
          container,
          exec: { Cmd: command, Env: variables({ ...TERMINAL, ...env }), WorkingDir: folder, User: user, ConsoleSize: [size.height, size.width] },
          labels: { [PROJECT_SHELL]: String(number), [PROJECT]: place.name, [WINDOW]: window, [FOLDER]: folder },
          signal,
        });
        shell = { id, container, number, window, folder };
        began = Date.now();
      }
      signal.throwIfAborted();
      attached = true;
      const { input, output } = await terminals.attach(shell!.id, { size, signal });
      const chunks = new TransformStream<Uint8Array, { stream: 'stdout'; data: Uint8Array }>({ transform: (data, controller) => controller.enqueue({ stream: 'stdout', data }) });
      return { input, output: output.pipeThrough(chunks) };
    },
    pid: async () => (await current.docker.exec.inspect(shell!.id)).Pid,
    folder: () => shell!.folder,
    resize: (size) => current.docker.exec.resize(shell!.id, size),
    exitCode: codeOf,
    async pause(signal) {
      if ((await codeOf()) !== KILLED || !(await hasStopped(current.docker, shell!.container, began, true))) return;
      // A real restart or rebuild ends the old process. Only this path may launch another shell.
      const ready = whenBack(signal).then(() => { shell = undefined; });
      return { text: `${place.containerName} stopped`, ready };
    },
    signal: async (name) => {
      if (attached && shell && !current.gone?.aborted) await current.cauldron.kill(shell.id, name);
    },
    close: async () => {
      const owner = current;
      const target = shell;
      if (target && (attached || await checking) && !owner.gone?.aborted) await owner.cauldron.terminals.remove(target.id);
    },
  };
}
