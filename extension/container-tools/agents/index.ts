// The coding agents of all projects. Each one is a program in a terminal of the engine, which stays when nobody
// looks at it: see "Terminals" in docs/docker-api.md. VS Code's side of it is in
// editor/overlay/src/vs/code/browser/chromeExtension/agents.ts.

import type { ProgramStatus, Terminal } from '@cauldron/api-client';
import type { AgentChanges, AgentDocker, AgentKind, AgentPrograms, AgentSession } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import type { TerminalProgram } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/terminal-programs.ts';
import { isPlainEnter } from '../../agents/src/changes.ts';
import type { OpenQuestion, OpenQuestions } from '../../logins/src/open-questions.ts';
import { validateAgentCommandText, type AgentPreferenceSource } from '../../../editor/web/agent-preferences-model.ts';
import { ENVIRONMENT, FOLDER, OPENER, STARTERS, type Clients, type Place, type Surroundings, type Wanted } from '../place.ts';
import { variables } from '../src/programs.ts';
import { randomText } from '../src/random.ts';
import { PROJECT_SHELL } from '../terminals/addresses.ts';
import { TERMINAL } from '../terminals/programs.ts';
import { TerminalSession, type Program } from '../terminals/session.ts';
import { choices, connectAgent, executableName, launchEnvironment, prepareCommand, words } from './launch.ts';
import { AGENTS, editorVariables, integrated, type EditorAddress } from './kinds.ts';
import { AGENT, AGENT_NAME, PROMPT_HOOK, SESSION } from './labels.ts';

const SHELL: AgentKind = { id: 'terminal', name: 'Terminal', icon: 'terminal' };
const CUSTOM: AgentKind = { id: 'custom', name: 'Another Command…', icon: 'terminal', askForCommand: true };
type PanelSession = AgentSession & { isShell: boolean };

/** Followed by the ID of a project: somebody there knows that agents can use Docker. */
const KNOWS_DOCKER = 'knows docker ';
const ORDINAL = 'cauldron.agent.ordinal';
const DOCKER = 'containers/docker';
/** Until the panel has been open once. Its first measures are 64 columns. */
const SIZE = { columns: 64, rows: 48 };
/** The numbers of VS Code's terminals are only unique in this page, and those of others begin anywhere below. */
const FIRST_NUMBER = 2 ** 31;
const PATIENCE = 500;
/** An agent also works without the editor, so it does not wait for it any longer. */
const EDITOR_PATIENCE = 5000;

export interface AgentsOptions {
  /** There are new ones after the engine has started again. */
  clients(): Clients;
  place: Place;
  agentPreferences?: AgentPreferenceSource;
  loadPreferences?(): Promise<{ error?: string }>;
  /** Waits until the container of the window runs. */
  enter(): Promise<Surroundings>;
  /** Shows the project or container where the session runs. */
  open(wanted: Wanted, options?: { apart: boolean }): unknown;
  /** What Cauldron asks right now. */
  questions?: OpenQuestions;
  onWarning?(message: string): void;
  /** Called before sending Enter for agents that do not report prompts via hooks. */
  onPrompt?(session: string, timeoutMs: number): Promise<unknown> | undefined;
  /** Called when an agent session in this project changes state. */
  onState?(session: string, state: AgentSession['state']): Promise<unknown> | undefined;
  /** Called when an agent session in this project is gone. */
  onForget?(session: string): Promise<unknown> | undefined;
  /** Called with the live session IDs in this project to remove stale change folders left behind across reloads. */
  onPrune?(liveSessions: string[]): Promise<unknown> | undefined;
  /** Called when the person opens Review for a session's changes. */
  onReview?(session: string): Promise<unknown> | undefined;
}

/** What people know about the container of a terminal. */
interface Home {
  container: string;
  environment?: string;
  folder: string;
}

export class Agents extends EventTarget implements AgentPrograms {
  readonly #options: AgentsOptions;
  #terminals: Terminal[] = [];
  /** By the ID of the container. */
  #homes = new Map<string, Home>();
  #local?: { container: string; folder: string; engine?: AbortSignal };
  #engine?: AbortSignal;
  #subscription = 0;
  #observed = 0;
  /** By the ID of the terminal. */
  readonly #numbers = new Map<string, { number: number; session?: string; engine?: AbortSignal }>();
  #nextNumber = FIRST_NUMBER;
  /** Only a panel that attached has a screen to keep after the engine forgets a finished command. */
  readonly #attached = new Set<number>();
  readonly #screens = new Map<number, PanelSession>();
  sessions: PanelSession[] = [];
  offer: { agent: string; project: string } | undefined;
  /** The ID of its project. */
  #offered: string | undefined;
  /** The session that somebody has started last. */
  #started: number | undefined;
  /** Latest change summary by stable session ID. */
  readonly #changes = new Map<string, Omit<AgentChanges, 'sharedProject'>>();
  /** Last reported state by stable session ID in this project. */
  readonly #states = new Map<string, AgentSession['state']>();
  /** Whether we have pruned stale `/tmp/cauldron-agent-changes` dirs once after both engine and editor connected. */
  #pruned = false;
  #editorReady = false;
  #seenTerminals = false;

  #loaded = true;

  constructor(options: AgentsOptions) {
    super();
    this.#options = options;
    options.questions?.addEventListener('change', () => this.#update());
    const changed = () => {
      this.#loaded = true;
      this.dispatchEvent(new Event('change'));
    };
    options.agentPreferences?.addEventListener('change', changed);
    // Keep the shell and one-off commands available during the initial read.
    if (options.loadPreferences) {
      this.#loaded = false;
      void options.loadPreferences().then(({ error }) => {
        if (error) console.warn(error);
        else if (!this.#loaded) changed();
      }, () => console.warn('Agent preferences unreadable.'));
    }
    void this.#follow();
  }

  #choices() {
    return this.#loaded ? choices(this.#options.agentPreferences?.current) : [];
  }

  get kinds(): readonly AgentKind[] {
    return [SHELL, ...this.#choices().map(({ kind }) => kind), CUSTOM];
  }

  commandError(text: string): string | undefined {
    if (text.includes('\0')) return 'Invalid command.';
    const checked = validateAgentCommandText(text);
    return checked.ok ? undefined : checked.error;
  }

  async start(id: string, size: { columns: number; rows: number } = SIZE, onProgress: (text: string) => void, command?: string): Promise<number> {
    const { clients, enter, place } = this.#options;
    const standalone = id === CUSTOM.id || id === SHELL.id;
    const choice = standalone ? undefined : this.#choices().find(({ kind }) => kind.id === id);
    if (!standalone && !choice) throw new Error('Command unavailable.');
    const line = [choice ? choice.settings.command : command, choice?.settings.arguments] as const;
    // Reports wrong quotes before the wait for the container, which has the variables.
    let cmd = id === SHELL.id ? [] : words(...line);
    const name = choice?.kind.name ?? (cmd.length ? executableName(cmd[0]!) : SHELL.name);
    onProgress(`Starting ${name}`);
    const surroundings = await enter();
    const { container, runAs, shell } = surroundings;
    const folder = surroundings.folder ?? place.folder;
    const target = clients();
    const { cauldron, gone } = target;
    const session = randomText();
    const env = launchEnvironment(surroundings, id === SHELL.id);
    cmd = id === SHELL.id ? [shell] : words(...line, env);
    let promptHook = false;
    let claude = false;
    if (choice) {
      const { settings } = choice;
      const program = cmd[0]!;
      const check = () => {
        const current = this.#choices().find(({ kind }) => kind.id === id);
        if (JSON.stringify(current) !== JSON.stringify(choice)) throw new Error('Command settings changed.');
        gone?.throwIfAborted();
      };
      check();
      cmd[0] = await prepareCommand(target, { ...surroundings, env }, folder, program, choice, check, onProgress);
      check();
      if (integrated(id, settings.command ?? '', cmd[0], surroundings.home)) {
        claude = id === 'claude';
        // The program can still prompt for its own login.
        if (claude) await cauldron.logins.prepareProgram(id, container).catch(() => console.warn('Login unavailable.'));
        if (settings.connectMcp && !this.#editorReady) await Promise.race([this.#editor.promise, sleep(EDITOR_PATIENCE)]);
        check();
        const editor = settings.connectMcp ? this.#currentEditor : undefined;
        // Every program can read arguments, so the MCP install command must not get the token.
        const envWithoutToken = { ...env };
        if (editor) Object.assign(env, editorVariables(editor, session, name));
        if (claude) {
          const agent = AGENTS.find((one) => one.id === id)!;
          Object.assign(env, agent.variables(surroundings, editor));
          if (editor) {
            cmd.splice(1, 0, ...agent.arguments(session));
            promptHook = true;
          }
        }
        if (editor && settings.mcpInstallCommand) {
          onProgress(`Connecting ${name}`);
          try {
            await connectAgent(target, surroundings, folder, id, cmd[0], settings.mcpInstallCommand, envWithoutToken);
          } catch (error) {
            gone?.throwIfAborted();
            this.#options.onWarning?.(`${name}: ${error instanceof Error ? error.message : String(error)}`);
          }
          check();
        }
      }
    }
    this.#started = undefined;
    void this.#offerDocker(name).catch(() => {});
    const socket = this.#currentEditor?.socket;
    const editorLink = socket && surroundings.env.PATH?.includes(STARTERS) ? { CAULDRON_EDITOR: socket, BROWSER: env.BROWSER ?? OPENER } : {};
    // The terminal can appear in the feed before create returns, even during the first project build.
    this.#local = { container, folder, engine: gone };
    const terminal = await cauldron.terminals.create({
      container,
      exec: {
        Cmd: cmd,
        Env: variables({ ...TERMINAL, TERM_PROGRAM: 'cauldron', ...env, ...editorLink }),
        WorkingDir: folder,
        User: runAs,
        ConsoleSize: [size.rows, size.columns],
      },
      labels: { [AGENT]: id, [AGENT_NAME]: name, [SESSION]: session, ...(promptHook && { [PROMPT_HOOK]: '1' }) },
    });
    gone?.throwIfAborted();
    const subscription = this.#subscription;
    const number = this.#numberOf(terminal, session, gone);
    this.#started = number;
    // Only integrated agents promise a prompt event. Other commands use normal terminal readiness.
    if (claude) this.#fresh.add(number);
    await this.#when(() => {
      if (this.sessions.some((one) => one.id === number)) return true;
      // A fresh subscription started after creation receives the complete list.
      if (this.#observed > subscription) {
        this.#fresh.delete(number);
        throw new Error('Session closed.');
      }
      return false;
    }, gone);
    return number;
  }

  async #offerDocker(agent: string): Promise<void> {
    const { project, lines } = await this.#options.clients().cauldron.access.get(this.#options.place.name);
    const state = lines.find(({ id }) => id === DOCKER)?.state;
    if (state !== 'always' || localStorage.getItem(KNOWS_DOCKER + project.id) || this.offer) return;
    this.#offered = project.id;
    this.offer = { agent, project: project.name };
    this.dispatchEvent(new Event('change'));
  }

  async chooseDocker(state: AgentDocker): Promise<void> {
    const project = this.#offered;
    if (!project) return;
    if (state !== 'always') await this.#options.clients().cauldron.access.change(project, { id: DOCKER, state });
    this.#endOffer(true);
  }

  #endOffer(isKnown: boolean): void {
    if (this.#offered && isKnown) localStorage.setItem(KNOWS_DOCKER + this.#offered, 'yes');
    this.offer = this.#offered = undefined;
    this.dispatchEvent(new Event('change'));
  }

  /** Whoever has sent a prompt has gone on working. */
  #lookAtOffer(): void {
    if (!this.offer || this.#started === undefined) return;
    const now = this.sessions.find(({ id }) => id === this.#started);
    if (!now || now.state === 'ended') this.#endOffer(false);
    else if (now.state === 'working' || now.state === 'done') this.#endOffer(true);
  }

  /** Without an address, there is no editor for them. */
  offerEditor(address?: EditorAddress): void {
    this.#currentEditor = address;
    this.#editor.resolve(address);
    this.#editorReady = true;
    this.#maybePrune();
  }
  #currentEditor: EditorAddress | undefined;
  readonly #editor = Promise.withResolvers<EditorAddress | undefined>();

  #maybePrune(): void {
    if (this.#pruned || !this.#editorReady || !this.#seenTerminals) return;
    this.#pruned = true;
    void this.#options.onPrune?.([...this.#states.keys()])?.catch(() => {});
  }

  /** Started here, and nobody has seen their terminal yet. */
  readonly #fresh = new Set<number>();

  async end(id: number): Promise<void> {
    const terminal = this.#terminalOf(id);
    // The removal event can arrive before the acknowledgement.
    const attached = this.#attached.delete(id);
    try {
      if (terminal) await this.#options.clients().cauldron.terminals.remove(terminal);
    } catch (error) {
      if (attached) this.#attached.add(id);
      throw error;
    }
    if (this.#screens.delete(id)) this.#update();
  }

  open(id: number, options?: { apart: boolean }): void {
    const session = this.sessions.find((one) => one.id === id);
    if (!session) return;
    const { standaloneContainer, project } = session;
    this.#options.open(standaloneContainer ? { container: standaloneContainer } : { environment: project }, options);
  }

  /** Updates the change summary for one session, called from the extension host. */
  setChanges(session: string, changes: Omit<AgentChanges, 'sharedProject'> | undefined): void {
    if (changes && changes.files > 0) this.#changes.set(session, changes);
    else this.#changes.delete(session);
    this.#update();
  }

  async review(id: number): Promise<void> {
    const session = this.sessions.find((one) => one.id === id);
    if (!session) return;
    if (!session.isHere) {
      this.open(id);
      return;
    }
    if (!session.isShell && session.session) await this.#options.onReview?.(session.session);
  }

  attach(id: number): TerminalProgram | undefined {
    const terminal = this.#terminalOf(id);
    if (terminal === undefined) return undefined;
    this.#attached.add(id);
    return new TerminalSession(this.#programIn(terminal, id), { width: SIZE.columns, height: SIZE.rows }, this.#options.clients().gone);
  }

  #programIn(id: string, number: number): Program {
    const { docker, cauldron, gone } = this.#options.clients();
    const ready = () => {
      const record = this.#terminals.find((terminal) => terminal.id === id);
      if (!record || this.#terminalOf(number) !== id || record.state === 'ended') throw new Error('Session closed.');
      return rootOf(record)?.state === 'idle';
    };
    const isFresh = this.#fresh.delete(number);
    return {
      id: number,
      title: this.sessions.find((session) => session.id === number)?.agent ?? 'Agent',
      ...(isFresh && { isReady: this.#when(ready, gone) }),
      // It keeps the size that it has, until the panel says another one. So it only draws once.
      async start(_size, signal) {
        const { input, output } = await cauldron.terminals.attach(id, { signal });
        const chunks = new TransformStream<Uint8Array, { stream: 'stdout'; data: Uint8Array }>({ transform: (data, controller) => controller.enqueue({ stream: 'stdout', data }) });
        return { input, output: output.pipeThrough(chunks) };
      },
      pid: async () => (await docker.exec.inspect(id)).Pid,
      folder: () => this.#options.place.folder,
      resize: (size) => docker.exec.resize(id, size),
      exitCode: async () => (await docker.exec.inspect(id)).ExitCode,
      signal: (name) => cauldron.kill(id, name),
      beforeInput: async (bytes) => {
        const terminal = this.#terminals.find((one) => one.id === id);
        const session = this.sessions.find((one) => one.id === number);
        if (!shouldSnapshotOnEnter(terminal, session, bytes)) return;
        // Enter is never held up: wait at most ~200 ms for the snapshot, then always let Enter through.
        await Promise.race([this.#options.onPrompt?.(session!.session!, 200)?.catch(() => {}), sleep(220)]);
      },
      close: async () => {
        if (this.#terminalOf(number) === id) await cauldron.terminals.remove(id);
      },
    };
  }

  #terminalOf(number: number): string | undefined {
    if (this.#engine?.aborted || this.#engine !== this.#options.clients().gone) return undefined;
    return this.#terminals.find(({ id }) => this.#numbers.get(id)?.number === number)?.id;
  }

  #numberOf(terminal: string, session: string | undefined, engine = this.#engine): number {
    const old = this.#numbers.get(terminal);
    if (old && old.session === session && old.engine === engine) return old.number;
    const number = this.#nextNumber++;
    this.#numbers.set(terminal, { number, session, engine });
    return number;
  }

  async #when(check: () => boolean, signal?: AbortSignal): Promise<void> {
    while (true) {
      signal?.throwIfAborted();
      if (check()) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.removeEventListener('change', wake);
          signal?.removeEventListener('abort', wake);
          resolve();
        };
        this.addEventListener('change', wake);
        signal?.addEventListener('abort', wake);
      });
    }
  }

  /** A lost subscription is not a list of closed sessions. Keep their tabs and drafts until a complete list arrives. */
  async #follow(): Promise<never> {
    while (true) {
      const { cauldron, gone } = this.#options.clients();
      const subscription = ++this.#subscription;
      try {
        for await (const terminals of await cauldron.terminals.follow({ signal: gone })) {
          const known = terminals.filter((terminal) => agentOf(terminal));
          const homes = gone === this.#engine ? this.#homes : new Map<string, Home>();
          const { place } = this.#options;
          for (const { container } of known) {
            // A failed inspect must not make a session in this window look like another project's.
            const local = this.#local;
            const launched = local?.container === container && local.engine === gone;
            if (launched || container === place.container) {
              homes.set(container, {
                container: place.containerName,
                environment: place.isEnvironment ? place.name : undefined,
                folder: launched ? local.folder : place.folder,
              });
            } else if (!homes.has(container)) homes.set(container, await this.#homeOf(container));
          }
          if (gone?.aborted || gone !== this.#options.clients().gone) break;
          this.#engine = gone;
          this.#homes = homes;
          this.#terminals = known;
          if (this.#observed !== subscription) this.#writes.clear();
          this.#observed = subscription;
          this.#seenTerminals = true;
          this.#update(true);
        }
      } catch {
        // There is no engine now.
      }
      await sleep(PATIENCE);
    }
  }

  #update(fromList = false): void {
    if (this.#engine?.aborted) return;
    const current = this.#terminals.map((terminal) => this.#sessionOf(terminal));
    const present = new Set(current.map(({ id }) => id));
    for (const previous of this.sessions) {
      if (present.has(previous.id)) {
        if (this.#screens.delete(previous.id)) this.#attached.add(previous.id);
        continue;
      }
      this.#fresh.delete(previous.id);
      if (this.#attached.delete(previous.id) && previous.state === 'ended') this.#screens.set(previous.id, previous);
    }
    this.sessions = [...current, ...this.#screens.values()];
    this.#nameSessions(current, fromList);
    const hereSessions = new Set<string>();
    for (const session of this.sessions) {
      if (session.isShell || !session.isHere || !session.session) continue;
      hereSessions.add(session.session);
      if (this.#states.get(session.session) !== session.state) {
        this.#states.set(session.session, session.state);
        void this.#options.onState?.(session.session, session.state)?.catch(() => {});
      }
    }
    for (const old of [...this.#states.keys()]) {
      if (!hereSessions.has(old)) {
        this.#states.delete(old);
        this.#changes.delete(old);
        void this.#options.onForget?.(old)?.catch(() => {});
      }
    }
    this.#maybePrune();
    this.#lookAtOffer();
    this.dispatchEvent(new Event('change'));
  }

  /** Numbers belong to the session. Preserve the program name, arguments and unrelated terminal labels. */
  readonly #ordinals = new Map<number, number>();

  readonly #writes = new Map<number, { attempts: number; pending: boolean }>();

  #nameSessions(current: AgentSession[], fromList: boolean): void {
    const records = new Map(current.map((item, index) => [item.id, this.#terminals[index]!]));
    const groups = new Map<string, AgentSession[]>();
    for (const item of this.sessions) {
      const key = JSON.stringify([item.project, item.agent]);
      const group = groups.get(key) ?? [];
      group.push(item);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      // The engine gives every terminal a unique creation time. Different windows can discover them in different orders.
      group.sort((a, b) => (records.get(a.id)?.created ?? 0) - (records.get(b.id)?.created ?? 0));
      const used = new Set<number>();
      for (const item of group) {
        const n = Number(records.get(item.id)?.labels[ORDINAL]) || this.#ordinals.get(item.id);
        if (n && Number.isSafeInteger(n) && n > 0 && !used.has(n)) {
          used.add(n);
          this.#ordinals.set(item.id, n);
        } else this.#ordinals.delete(item.id);
      }
      let next = 1;
      for (const item of group) {
        let n = this.#ordinals.get(item.id);
        if (!n && group.length > 1) {
          while (used.has(next)) next++;
          n = next++;
          this.#ordinals.set(item.id, n);
        }
        const record = records.get(item.id);
        if (n && fromList && record?.labels[SESSION] && record.labels[AGENT]) this.#saveNumber(record, item.id, n);
        item.label = n ? `${item.agent} ${n}` : item.agent;
      }
    }
    for (const id of this.#ordinals.keys()) {
      if (records.has(id) || this.#screens.has(id)) continue;
      this.#ordinals.delete(id);
      this.#writes.delete(id);
    }
  }

  #saveNumber(record: Terminal, id: number, ordinal: number): void {
    if (record.labels[ORDINAL] === String(ordinal)) {
      this.#writes.delete(id);
      return;
    }
    // One retry on the next complete list, then only after a reconnect. A metadata error never starts another program.
    const write = this.#writes.get(id) ?? { attempts: 0, pending: false };
    if (write.pending || write.attempts >= 2) return;
    this.#writes.set(id, write);
    write.attempts++;
    write.pending = true;
    void this.#options.clients().cauldron.terminals.label(record.id, { [ORDINAL]: String(ordinal) }).catch(() => {
      write.pending = false;
      if (write.attempts === 1) console.warn('Could not save agent tab number.');
    });
  }

  async #homeOf(container: string): Promise<Home> {
    try {
      const { Config, Name } = await this.#options.clients().docker.containers.inspect(container);
      const name = Name.replace(/^\//, '');
      return { container: name, environment: Config.Labels?.[ENVIRONMENT], folder: Config.Labels?.[FOLDER] || Config.WorkingDir || '/' };
    } catch {
      return { container: '', folder: '/' };
    }
  }

  #sessionOf(terminal: Terminal): PanelSession {
    const { container, environment, folder } = this.#homes.get(terminal.container)!;
    const agent = agentOf(terminal)!;
    const same = this.#terminals.filter((one) => one.container === terminal.container && agentOf(one) === agent);
    const others = same.filter((one) => one !== terminal);
    const question = this.#options.questions?.list.find((question) => isFrom(question, { agent, container, terminal, others }));
    const work = workOf(terminal, agent, folder);
    const session = terminal.labels[SESSION];
    const isShell = terminal.labels[AGENT] === SHELL.id;
    const untracked = !terminal.labels[PROMPT_HOOK] && !rootOf(terminal);
    const { place } = this.#options;
    const isHere = environment ? place.isEnvironment && place.name === environment : !place.isEnvironment && place.container === terminal.container;
    const rawChanges = !isShell && isHere && session ? this.#changes.get(session) : undefined;
    const sharedProject = this.#terminals.filter((one) => one.state !== 'ended' && one.container === terminal.container).length > 1;
    const changes = rawChanges && rawChanges.files > 0 ? { ...rawChanges, sharedProject } : undefined;
    return {
      id: this.#numberOf(terminal.id, session),
      session,
      isShell,
      agent,
      project: environment || container || terminal.container.slice(0, 12),
      standaloneContainer: environment ? undefined : terminal.container,
      isHere,
      ...work,
      ...(terminal.state === 'ended' && typeof terminal.exitCode === 'number' && { exitCode: terminal.exitCode }),
      ...(terminal.state !== 'ended' && (work.state === 'error' || untracked) && { needsEndConfirmation: true }),
      ...(changes && { changes }),
      ...(question && work.state !== 'ended' && waiting(question)),
    };
  }
}

/** Decides whether pressing Enter in an agent terminal should trigger a pre-prompt snapshot fallback. */
export function shouldSnapshotOnEnter(
  terminal: Pick<Terminal, 'labels'> | undefined,
  session: Pick<AgentSession, 'isHere' | 'session' | 'state'> | undefined,
  bytes: Uint8Array,
): boolean {
  if (!terminal || terminal.labels[AGENT] === SHELL.id || terminal.labels[PROMPT_HOOK] === '1') return false;
  if (!isPlainEnter(bytes)) return false;
  return !!session?.isHere && !!session.session && session.state !== 'asks' && session.state !== 'ended';
}

function agentOf(terminal: Terminal): string | undefined {
  if (PROJECT_SHELL in terminal.labels) return undefined;
  // A dedicated terminal stays in the panel even if this page has no integration for its program.
  const id = terminal.labels[AGENT];
  if (id) return terminal.labels[AGENT_NAME] || AGENTS.find((agent) => agent.id === id)?.name || id;
  const app = rootOf(terminal)?.app;
  return AGENTS.find((agent) => agent.app === app)?.name;
}

/** Whether this agent waits for the answer. What it does with Docker's socket does not say in which session it is. */
export function isFrom({ asker }: OpenQuestion, { agent, container, terminal, others }: { agent: string; container: string; terminal: Terminal; others: readonly Terminal[] }): boolean {
  if (asker.session) return asker.session === terminal.labels[SESSION];
  const isWorking = (one: Terminal) => one.state !== 'ended' && rootOf(one)?.state === 'working';
  return asker.agent === agent && asker.container === container && (isWorking(terminal) || !others.length) && !others.some(isWorking);
}

/** The agent itself would say that it works. */
const waiting = ({ title, since }: OpenQuestion): Pick<AgentSession, 'state' | 'text' | 'since'> => ({ state: 'asks', text: title || 'Pending question', since });

/** The status of the program as a whole. */
const rootOf = (terminal: Terminal | undefined): ProgramStatus | undefined => terminal?.status.find(({ id }) => id === '');

/** What a terminal says about the work in it. */
export function workOf({ state, exitCode, status, title: ofWindow }: Pick<Terminal, 'state' | 'exitCode' | 'status' | 'title'>, agent: string, folder: string): Pick<AgentSession, 'state' | 'title' | 'text' | 'since' | 'took'> {
  const root = status.find(({ id }) => id === '');
  // Without a better one, some give their own name.
  const title = [root?.title, ofWindow].find((name) => name && name !== agent) ?? '';
  if (state === 'ended') return { state: 'ended', title, text: typeof exitCode !== 'number' ? 'Exited' : `Exit code ${exitCode}` };
  if (!root) return { state: 'new', title, text: '' };
  const { since, began, message } = root;
  const text = message ?? '';
  switch (root.state) {
    case 'working':
      return { state: 'working', title, text, since: began ?? since };
    case 'blocked':
      return { state: 'asks', title, text: questionIn(root, folder), since };
    case 'error':
      return { state: 'error', title, text, since };
    default:
      return began === null ? { state: 'new', title, text } : { state: 'done', title, text, since, took: since - began };
  }
}

const CHANGES = ['Update', 'Edit', 'MultiEdit', 'Write', 'Create', 'NotebookEdit'];

/** `approve Bash: node greeting.js` is how Claude Code says it. */
function questionIn({ kind, message }: ProgramStatus, folder: string): string {
  if (kind === 'auth') return 'Sign in';
  const [, tool, what] = /^approve ([\w-]+)(?:: (.*))?$/s.exec(message ?? '') ?? [];
  if (!tool) return kind === 'permission' && message ? message : 'Question';
  if (what && tool === 'Bash') return `Run ${what}`;
  if (what && CHANGES.includes(tool)) return `Change ${what.startsWith(`${folder}/`) ? what.slice(folder.length + 1) : what}`;
  return `Use ${tool}`;
}

const sleep = (time: number) => new Promise<undefined>((resolve) => setTimeout(resolve, time, undefined));
