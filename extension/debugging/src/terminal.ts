// Programs that somebody debugs in a terminal. When one has ended, its output stays, and there is a shell.

import * as vscode from 'vscode';
import { CauldronClient } from '@cauldron/api-client';
import { containerHost } from '@cauldron/node-api/container-host';
import type { ContainerTools, Environment } from '../../container-tools/api.ts';
import { randomText } from '../../container-tools/src/random.ts';
import type { Hello, Pipes } from './pipes.ts';

/**
 * Runs in the terminal. Its arguments are the pipe where it says that it is there and how the program has ended, and
 * the program. Ctrl-C only ends the program.
 */
const WRAPPER = `
trap : INT QUIT
pipe=$1
shift
tell() { [ -p "$pipe" ] && printf '{"pipe":"%s","pid":%d%s}\\n' "$pipe" "$$" "$1" 1<>"$pipe"; }
tell
"$@"
code=$?
tell ",\\"ended\\":$code"
trap - INT QUIT
for shell in "$SHELL" bash sh; do
  command -v "$shell" >/dev/null && exec "$shell"
done
`;

export interface TerminalProgram {
  /** On the tab. */
  name: string;
  cwd?: string;
  command: readonly string[];
  /** Only for the program, and not for the shell that comes after it. */
  env?: Readonly<Record<string, string | undefined>>;
}

export interface TerminalRun {
  /** The exit code. Undefined if somebody has closed the terminal. */
  readonly ended: Promise<number | undefined>;
  /** Ends the program and everything that it has started, and leaves the terminal. */
  kill(signal?: string): void;
}

interface Tab {
  terminal: vscode.Terminal;
  /** The shell around the program. It keeps this number when it becomes the shell for the user. */
  shell: number | undefined;
  isOver: boolean;
}

export class Terminals {
  readonly #environment: Environment;
  readonly #pipes: Pipes;
  readonly #killTree: (pid: number, signal: string) => Promise<void>;
  readonly #childrenOf: (pid: number) => Promise<number[]>;
  /** The last one with each name. */
  readonly #tabs = new Map<string, Tab>();

  constructor({ connection }: ContainerTools, environment: Environment, pipes: Pipes) {
    this.#environment = environment;
    this.#pipes = pipes;
    this.#killTree = containerHost(connection, environment).killTree;
    const cauldron = new CauldronClient(connection);
    this.#childrenOf = async (pid) =>
      (await cauldron.machine()).processes.filter(({ container, parent }) => container === environment.container && parent === pid).map(({ pid }) => pid);
  }

  async run({ name, cwd, command, env = {} }: TerminalProgram): Promise<TerminalRun> {
    const pipe = `/tmp/cauldron-terminal-${randomText().slice(0, 8)}`;
    const ended = Promise.withResolvers<number | undefined>();
    const last = this.#tabs.get(name);
    const variables = Object.entries(env).flatMap(([name, value]) => (value === undefined ? ['-u', name] : [`${name}=${value}`]));
    const args = ['-c', WRAPPER, 'sh', pipe, ...(variables.length > 0 ? ['env', ...variables] : []), ...command];
    let tab: Tab | undefined;
    await this.#pipes.open<Hello & { ended?: number }>(pipe, ({ pid, ended: code }) => {
      tab!.shell = pid;
      if (code !== undefined) ended.resolve(code);
    });
    tab = { terminal: this.#environment.openTerminal({ name, cwd, command: 'sh', args }), shell: undefined, isOver: false };
    this.#tabs.set(name, tab);
    const { terminal } = tab;
    const closed = vscode.window.onDidCloseTerminal((one) => {
      if (one === terminal) ended.resolve(undefined);
    });
    void ended.promise.then(() => {
      tab.isOver = true;
      closed.dispose();
      this.#pipes.close(pipe);
    });
    if (last) void this.#closeUnused(last);
    return { ended: ended.promise, kill: (signal = 'SIGKILL') => void this.#kill(tab, signal).catch(() => {}) };
  }

  /** Each run has a terminal of its own, but nobody wants a row of old ones. */
  async #closeUnused({ terminal, shell, isOver }: Tab): Promise<void> {
    if (isOver && (shell === undefined || (await this.#childrenOf(shell)).length === 0)) terminal.dispose();
  }

  async #kill({ terminal, shell }: Tab, signal: string): Promise<void> {
    // Without a number, it has only just started.
    if (shell === undefined) terminal.dispose();
    else await Promise.all((await this.#childrenOf(shell)).map((pid) => this.#killTree(pid, signal)));
  }
}
