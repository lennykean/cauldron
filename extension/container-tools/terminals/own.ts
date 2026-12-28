// Cauldron's own terminal: a shell with the commands `cauldron` and `docker`. Each one is a container, from an
// image that comes with the engine: see cli/terminal/README.md.

import { ApiError, type ContainerSummary } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';
import type { Clients } from '../place.ts';
import { bringHome } from './home.ts';
import type { Program, Size } from './session.ts';

const IMAGE = 'cauldron/terminal';

/** What makes a container one of these. The value is the window that it belongs to. */
const LABEL = 'cauldron.terminal';
const NUMBER = 'cauldron.terminal.number';

const BINDS = [
  // The way of `cauldron` to the engine.
  '/var/run/docker.sock:/var/run/docker.sock',
  // The home folder of Cauldron itself. So `~/.aws` is what `-v ~/.aws:/root/.aws` means, and the next terminal knows
  // what somebody has typed before.
  '/root:/root',
];

export const isOwnTerminal = ({ Labels }: ContainerSummary): boolean => LABEL in Labels;

/** The container behind a terminal. */
interface Shell {
  container: string;
  name: string;
}

/** A folder of a volume. */
export interface VolumeFolder {
  volume: string;
  path: string;
}

export interface OwnTerminalOptions {
  /** Where another page finds it. */
  id: number;
  /** As `NAME=value`. */
  env(): Promise<string[]>;
  /** They are in `/volumes/NAME`, and the terminal begins in the first one. So `cauldron compose` finds the files that somebody edits. */
  folders: readonly VolumeFolder[];
}

export class OwnTerminals {
  readonly #clients: () => Clients;
  readonly #window: string;
  /** Those of the last page of this window, by their number. */
  readonly #left = new Map<number, Shell>();

  constructor(clients: () => Clients, window: string) {
    this.#clients = clients;
    this.#window = window;
  }

  create(options: OwnTerminalOptions): Program {
    return this.#programOf((size) => this.#create(size, options), options.id);
  }

  /** What went on without its page, for example after somebody closed the editor's tab in the Chrome extension. The oldest comes first. */
  async left(): Promise<{ id: number; container: string; name: string }[]> {
    const running = await this.#clients().docker.containers.list({ filters: { label: [`${LABEL}=${this.#window}`] } });
    const areFree = await Promise.all(running.map(({ Id }) => claim(Id)));
    const found = running.filter((_, i) => areFree[i]).map((container) => ({ id: Number(container.Labels[NUMBER]), container: container.Id, name: nameOf(container) }));
    for (const { id, ...shell } of found) this.#left.set(id, shell);
    return found.reverse();
  }

  attach(id: number): Program | undefined {
    const shell = this.#left.get(id);
    this.#left.delete(id);
    return shell && this.#programOf(async () => shell, id, true);
  }

  /** The main program of such a container. When it ends, the engine removes the container. */
  #programOf(find: (size: Size) => Promise<Shell>, number: number, isOld = false): Program {
    const { containers } = this.#clients().docker;
    let id = '';
    let ended = Promise.resolve(0);
    const remove = async () => void (id && (await containers.remove(id, { force: true, volumes: true })));
    return {
      id: number,
      title: 'Cauldron',
      async start(size, signal) {
        ({ container: id, name: this.title } = await find(size));
        try {
          signal.throwIfAborted();
          const session = await containers.attach(id, { logs: isOld, signal });
          ended = containers.wait(id, { condition: 'removed', signal }).then(({ StatusCode }) => StatusCode);
          ended.catch(() => {});
          if (!isOld) await containers.start(id, { signal });
          return session;
        } catch (error) {
          remove().catch(() => {});
          throw error;
        }
      },
      pid: async () => (await containers.inspect(id)).State.Pid,
      folder: () => '/root',
      resize: (size) => containers.resize(id, size),
      exitCode: () => ended,
      signal: (killSignal) => containers.kill(id, { killSignal }),
      close: remove,
    };
  }

  /** Its name is the first free one of `cauldron-terminal`, `cauldron-terminal-2` and so on. So lists, tabs and `docker ps` say the same. */
  async #create({ width, height }: Size, { id: number, env, folders }: OwnTerminalOptions): Promise<Shell> {
    const { docker } = this.#clients();
    // Before the shell creates the first files there. If it fails, a terminal is still of use.
    await bringHome(this.#clients()).catch(() => {});
    const variables = await env();
    // The engine would create a volume that somebody has removed.
    const existing = folders.length > 0 ? new Set((await docker.volumes.list()).map(({ Name }) => Name)) : undefined;
    const opened = folders.filter(({ volume }) => existing!.has(volume));
    const volumes = new Set(opened.map(({ volume }) => volume));
    const first = opened[0];
    for (let count = 1; ; count++) {
      try {
        const name = count === 1 ? 'cauldron-terminal' : `cauldron-terminal-${count}`;
        const { Id } = await docker.containers.create({
          name,
          Image: IMAGE,
          Env: variables,
          Labels: { [LABEL]: this.#window, [NUMBER]: String(number) },
          WorkingDir: first && `/volumes/${first.volume}${first.path === '/' ? '' : first.path}`,
          Tty: true,
          OpenStdin: true,
          HostConfig: { AutoRemove: true, Binds: [...BINDS, ...Array.from(volumes, (name) => `${name}:/volumes/${name}`)], ConsoleSize: [height, width] },
        });
        await claim(Id);
        return { container: Id, name };
      } catch (error) {
        const isTaken = error instanceof ApiError && error.status === 409;
        if (!isTaken) throw error;
      }
    }
  }
}

/** Whether no other page shows this one. From then on, this page does, until it goes away. */
function claim(container: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const hold = (lock: Lock | null) => {
      resolve(!!lock);
      return lock ? new Promise<never>(() => {}) : undefined;
    };
    navigator.locks.request(`terminal ${container}`, { ifAvailable: true }, hold).catch(reject);
  });
}
