// The terminals of a window. They belong to the page and not to the extension, so they go on when VS Code
// starts its extensions again.

import type { Terminal } from '@cauldron/api-client';
import type { LeftProgram, TerminalOrder, TerminalProfile, TerminalProgram, TerminalPrograms } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/terminal-programs.ts';
import { ANY_SHELL } from '../../shared/src/inside.ts';
import { enterPlace, OPENER, STARTERS, type Clients, type Place, type Surroundings } from '../place.ts';
import { whenStarted } from '../project.ts';
import { HERE, MAIN, OWN, placeIn } from './addresses.ts';
import { OwnTerminals, type VolumeFolder } from './own.ts';
import { variables as asList } from '../src/programs.ts';
import { randomText } from '../src/random.ts';
import { execIn, mainProgramOf } from './programs.ts';
import { projectShell, shellOfWindow, type Shell } from './project-shell.ts';
import { TerminalSession, type Program, type Size } from './session.ts';
import { failureOf, Starts, type Start } from './start.ts';

export interface TerminalsOptions {
  /** There is a new one after the engine has started again. */
  clients(): Clients;
  place?: Place;
  /** Waits until the container of the window runs. */
  look(): Promise<Surroundings>;
  /** The same, with what the person's shell adds. That can take longer. */
  enter(): Promise<Surroundings>;
  /** The programs that have a place of their own, in the panel for agents. */
  agents?: { attach(id: number): TerminalProgram | undefined };
  /** Behind the port is a real Docker. It does not have Cauldron's own terminal. */
  usesProxy: boolean;
}

/** What a window keeps in the browser, to look the same after the page was loaded again. */
interface Kept {
  arrangement?: unknown;
  /** By the number of the terminal. */
  looks?: Record<number, { name?: string; icon?: string }>;
}

/** How long a closing reload may still hold the project's socket lock before a second window takes its own. */
const SOCKET_LOCK_WAIT = 150;
const newSocket = () => `/tmp/cauldron-${randomText()}.sock`;

async function hold(name: string): Promise<boolean> {
  const claimed = Promise.withResolvers<boolean>();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOCKET_LOCK_WAIT);
  void navigator.locks.request(name, { signal: controller.signal }, () => {
    claimed.resolve(true);
    // Hold the lock until this page closes or reloads.
    return new Promise<void>(() => {});
  }).catch(() => claimed.resolve(false));
  return claimed.promise.finally(() => clearTimeout(timer));
}

export class Terminals extends EventTarget implements TerminalPrograms {
  readonly starts = new Starts();
  readonly #options: TerminalsOptions;
  readonly #own: OwnTerminals;
  readonly #storage: string;
  readonly #shells = new Map<number, { shell: Shell; size: Size }>();
  /** See addresses.ts. Only the container tools of this page know it. */
  readonly key = randomText();
  /** Remains stable if editor-link has to bind another address after a shell has already started. */
  #window = randomText();
  /** In the container of the window. Programs in its terminals reach the editor there: see src/open-page.ts. */
  #socket: string | undefined;
  #remember?: (socket: string) => void;
  readonly #socketClaim: Promise<string>;
  #others: { id: string; name: string }[] = [];
  variables: Readonly<Record<string, string>> | undefined;

  constructor(options: TerminalsOptions) {
    super();
    this.#options = options;
    const window = options.place?.name ?? '';
    this.#own = new OwnTerminals(options.clients, window);
    this.#storage = `terminals of ${window}`;
    this.#socketClaim = options.place && !options.place.isOff && !options.usesProxy ? this.#claimSocket(options.place.name) : Promise.resolve(newSocket());
  }

  /** A second window remembers its own address across reloads. A duplicated tab copies sessionStorage but cannot copy a lock. */
  async #claimSocket(project: string): Promise<string> {
    const fallback = newSocket();
    if (typeof navigator === 'undefined' || !navigator.locks) return fallback;
    try {
      const key = `editor socket of ${project}`;
      const window = `editor window of ${project}`;
      let other = sessionStorage.getItem(window);
      const primary = `cauldron:editor-socket:${project}`;
      const lock = (id: string) => `cauldron:editor-window:${id}`;
      const claimed = await hold(other ? lock(other) : primary);
      if (!claimed) {
        other = randomText();
        if (!(await hold(lock(other)))) return fallback;
        sessionStorage.setItem(window, other);
      }
      this.#window = other ?? localStorage.getItem(window) ?? this.#window;
      if (!other) localStorage.setItem(window, this.#window);
      const storage = other ? sessionStorage : localStorage;
      const previous = claimed ? storage.getItem(key) : null;
      const socket = this.#socket ?? previous ?? fallback;
      storage.setItem(key, socket);
      this.#remember = (address) => storage.setItem(key, address);
      return socket;
    } catch {
      // An address is still needed if the page cannot use browser storage.
      return fallback;
    }
  }

  /** Where editor-link should listen for this window. */
  async socket(): Promise<string> {
    const claimed = await this.#socketClaim;
    return this.#socket ?? claimed;
  }

  /** If editor-link had to bind another socket, new terminals switch to it. */
  offerEditor(socket?: string): void {
    if (!socket) return;
    this.#socket = socket;
    this.#remember?.(socket);
  }

  get profiles(): TerminalProfile[] {
    const { place, usesProxy } = this.#options;
    const own = usesProxy ? [] : [{ id: placeIn(OWN, this.key), title: 'Cauldron' }];
    const others = this.#others.map(({ id, name }) => ({ id: placeIn(id, this.key), title: name, icon: 'package' }));
    return place ? [{ id: HERE, title: place.containerName, takesSettings: true }, ...others, ...own] : [...own, ...others];
  }

  /** The containers that run now, without the one of this window. */
  offer(containers: { id: string; name: string }[]): void {
    if (JSON.stringify(containers) === JSON.stringify(this.#others)) return;
    this.#others = containers;
    this.dispatchEvent(new Event('change'));
  }

  start(order: TerminalOrder): TerminalProgram {
    const { place, clients } = this.#options;
    const start = order.profile === HERE ? order.takeRequest?.((id) => this.starts.take(id)) : undefined;
    try {
      if (place?.isOff) throw new Error(`${place.name} is off. Start it to open a terminal.`);
      if (start && place) start.reportExit = (code, problem) => order.reportExit?.(code, failureOf(start.text, place.name, problem), 'Run Again');
      return new TerminalSession(this.#programFor(order, start), { width: order.columns, height: order.rows }, clients().gone, { text: this.#whyNothing(order) });
    } catch (error) {
      start?.failed(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** What a terminal says instead of nothing, as long as its program is not there. */
  #whyNothing({ profile: address = this.profiles[0]?.id }: TerminalOrder): string {
    const profile = address && this.#containerOf(address);
    if (profile === HERE && this.#options.place) return `The shell opens here as soon as ${this.#options.place.name} runs.`;
    if (profile === OWN) return 'Cauldron’s own terminal is starting, and the first time takes longer. You can type already.';
    return `Opening a terminal in ${this.#titleOf(profile?.startsWith(MAIN) ? profile.slice(MAIN.length) : (profile ?? ''))}. You can type already.`;
  }

  #programFor({ profile: address = this.profiles[0]?.id, command, args, folder, folders, variables, isTask }: TerminalOrder, start?: Start): Program {
    const { clients, place } = this.#options;
    const profile = address && this.#containerOf(address);
    const id = (crypto.getRandomValues(new Uint32Array(1))[0]! >>> 1) || 1;
    if (profile === HERE && place) return this.#here(place, id, { command, args, folder, variables, isTask }, start);
    const number = { CAULDRON_TERMINAL: String(id) };
    // Without a command, these are for the shell.
    const program = command ? [command, ...args] : args.length > 0 ? ['sh', ...args] : undefined;
    if (profile === OWN) {
      // It has the way to the engine. What a folder says, in its settings or tasks, must not run there.
      if (isTask) throw new Error('This window has no environment in which a task could run. Open the environment, and run it there.');
      return this.#own.create({ id, folders: folders.flatMap(volumeFolderOf), env: async () => asList({ COLORTERM: 'truecolor', ...number }) });
    }
    if (profile?.startsWith(MAIN)) return mainProgramOf(clients(), this.#titleOf(profile.slice(MAIN.length)), profile.slice(MAIN.length));
    if (!profile) throw new Error('There is no container that runs.');
    return execIn(clients(), this.#titleOf(profile), async () => ({ container: profile, command: program ?? ANY_SHELL, folder: folder || undefined, env: { ...(await variables({})), ...number } }));
  }

  #here(place: Place, id: number, { command, args, folder, variables, isTask }: Pick<TerminalOrder, 'command' | 'args' | 'folder' | 'variables' | 'isTask'>, start?: Start, previous?: Shell): Program {
    const { clients, enter, look, usesProxy } = this.#options;
    const number = { CAULDRON_TERMINAL: String(id) };
    let isBack = false;
    const whenBack = async (signal: AbortSignal) => {
      await whenStarted(clients().cauldron, place.name, signal);
      isBack = true;
    };
    const find = async () => {
      // The window can still know the container from before. A shell reads the person's files itself, and a task does not.
      const around = await (isBack ? enterPlace(clients(), place) : command || start || isTask ? enter() : look());
      const { container, env, runAs, shell } = around;
      if (!around.login) this.variables = env;
      const socket = await this.socket();
      const editor: Record<string, string> = env.PATH?.includes(STARTERS) ? { CAULDRON_EDITOR: socket, BROWSER: env.BROWSER ?? OPENER } : {};
      return { container, window: this.#window, command: start?.command ?? [command || shell, ...args], folder: folder || place.folder, env: { ...env, ...editor, ...(await variables(env)), ...number }, user: runAs };
    };
    // A command, such as a task, has done its work or not. Nobody wants it a second time without a question.
    const ordinary = place.isEnvironment && !command && !start && !isTask && !args.length;
    if (ordinary && !usesProxy) return projectShell({ clients, place, number: id, find, whenBack, previous });
    return { ...execIn(clients(), place.containerName, find, ordinary ? whenBack : undefined, start), mark: String(id) };
  }

  #containerOf(address: string): string {
    if (address === HERE) return HERE;
    const [key, container] = address.split(':');
    if (key !== this.key || !container) throw new Error('Settings and tasks can only start programs in the container of their environment.');
    return container;
  }

  #titleOf(container: string): string {
    return this.#others.find(({ id }) => id === container)?.name ?? container.slice(0, 12);
  }

  attach(id: number, screen?: Size): TerminalProgram | undefined {
    const agent = this.#options.agents?.attach(id);
    if (agent) return agent;
    const previous = this.#shells.get(id);
    const { place } = this.#options;
    if (place && previous) {
      this.#shells.delete(id);
      const { shell, size } = previous;
      const order = { args: [], folder: shell.folder, variables: async () => ({}), isTask: false };
      return new TerminalSession(this.#here(place, id, order, undefined, shell), screen ?? size);
    }
    const program = this.#own.attach(id);
    return program && new TerminalSession(program, { width: 80, height: 24 }, this.#options.clients().gone);
  }

  async left(): Promise<{ arrangement: unknown; programs: LeftProgram[]; failed?: boolean } | undefined> {
    if (this.#options.usesProxy || this.#options.place?.isOff) return undefined;
    const { arrangement, looks = {} } = this.#kept;
    // Without the engine, there is nothing to go on with.
    const own = await this.#own.left().catch(() => []);
    const programs = own.map(({ id, name }) => ({ id, pid: 0, title: name, folder: '/root', ...looks[id] }));
    const { place, clients } = this.#options;
    this.#shells.clear();
    if (place?.isEnvironment && place.container) {
      await this.#socketClaim;
      let terminals: Terminal[];
      const first = clients();
      try {
        terminals = await first.cauldron.terminals.list({ signal: first.gone }).catch((error) => {
          const next = clients();
          if (!first.gone?.aborted || next.gone === first.gone) throw error;
          return next.cauldron.terminals.list({ signal: next.gone });
        });
      } catch {
        // The workbench must still connect and show the Cauldron terminals it did find.
        return { arrangement, programs, failed: true };
      }
      for (const terminal of terminals) {
        const shell = shellOfWindow(terminal, place.name, place.container, this.#window);
        if (!shell || programs.some(({ id }) => id === shell.number)) continue;
        const { number: id, folder } = shell;
        this.#shells.set(id, { shell, size: { width: terminal.columns, height: terminal.rows } });
        programs.push({ id, pid: terminal.pid, title: place.containerName, folder, ...looks[id] });
      }
    }
    return { arrangement, programs };
  }

  arrange(arrangement: unknown): void {
    this.#kept = { ...this.#kept, arrangement };
  }

  change(id: number, change: { name?: string; icon?: string }): void {
    const { looks, ...kept } = this.#kept;
    this.#kept = { ...kept, looks: { ...looks, [id]: { ...looks?.[id], ...change } } };
  }

  get #kept(): Kept {
    return JSON.parse(localStorage.getItem(this.#storage) ?? '{}');
  }

  set #kept(value: Kept) {
    localStorage.setItem(this.#storage, JSON.stringify(value));
  }
}

/** `volume:/data/src` is the folder `/src` of the volume `data`, see src/folders.ts. */
function volumeFolderOf(address: string): VolumeFolder[] {
  const { protocol, pathname } = new URL(address);
  if (protocol !== 'volume:') return [];
  const [, volume, ...path] = decodeURIComponent(pathname).split('/');
  return volume ? [{ volume, path: `/${path.join('/')}` }] : [];
}
