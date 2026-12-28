// Says in the status bar what an installed extension computes, since when, and ends it if somebody wants that. Some build
// their tools from source, which takes a minute on a desktop and many in a browser, and say nothing about it.

import * as vscode from 'vscode';
import type { CauldronClient, MachineProcess } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { duration } from '../../../desktop/src/model/format.ts';
import type { Environment } from '../api.ts';
import { showError } from './messages.ts';
import { BusyPrograms, isSame, nameOfCommand, shortCommand, type Busy } from './busy-programs.ts';

/** Between two looks, in milliseconds. */
const LOOK_EVERY = 4000;
/** Whoever does not end by then is ended for sure. */
const LAST_MOMENT = 3000;
/** The names of programs come from strangers, and `$(name)` would be a picture. */
const asText = (text: string): string => text.replaceAll('$(', '$\u200b(');

export class BusyWatch implements vscode.Disposable {
  readonly #cauldron: CauldronClient;
  readonly #environment: Environment;
  readonly #item = vscode.window.createStatusBarItem('cauldron.busy', vscode.StatusBarAlignment.Left);
  readonly #command = vscode.commands.registerCommand('cauldron.showBusy', () => this.#choose());
  readonly #closing = new AbortController();
  #busy: Busy[] = [];

  constructor(cauldron: CauldronClient, environment: Environment) {
    this.#cauldron = cauldron;
    this.#environment = environment;
    this.#item.name = 'Programs of Extensions';
    this.#item.command = 'cauldron.showBusy';
    // It ends with the engine. When there is another one, VS Code starts its extensions again.
    this.#follow().catch(() => {});
  }

  dispose(): void {
    this.#closing.abort();
    this.#item.dispose();
    this.#command.dispose();
  }

  async #follow(): Promise<void> {
    const programs = new BusyPrograms(this.#environment.container);
    const { signal } = this.#closing;
    for await (const machine of await this.#cauldron.followMachine({ interval: LOOK_EVERY, signal })) this.#show(programs.next(machine));
  }

  #show(busy: Busy[]): void {
    this.#busy = busy;
    const [first] = busy;
    if (!first) return this.#item.hide();
    this.#item.text = `$(loading~spin) ${asText(nameOfCommand(first.command, 40))} · ${duration(first.time)}${busy.length > 1 ? ` +${busy.length - 1}` : ''}`;
    this.#item.tooltip = `${shortCommand(first.command, 300)}\n\nAn extension has started this in ${this.#environment.name}, and it keeps the processor busy. Click to end it.`;
    this.#item.show();
  }

  async #choose(): Promise<void> {
    const items = this.#busy.map((busy) => ({ busy, label: `$(debug-stop) End ${asText(shortCommand(busy.command, 80))}`, detail: `Runs for ${duration(busy.time)}, on ${coresOf(busy)}` }));
    const chosen = await vscode.window.showQuickPick(items, { title: 'Programs that extensions have started', placeHolder: 'What an extension wanted from it does not work then, until the extension starts it again' });
    if (chosen) await this.#end(chosen.busy).catch((error) => showError(`Cannot end ${shortCommand(chosen.busy.command, 40)}: ${messageOf(error)}`));
  }

  async #end(chosen: Busy): Promise<void> {
    // The list could have been open for a while, and it has started others since.
    const { processes } = this.#busy.find((busy) => isSame(busy.processes[0]!, chosen.processes[0]!)) ?? chosen;
    await this.#signal('TERM', processes);
    await new Promise((resolve) => setTimeout(resolve, LAST_MOMENT));
    await this.#signal('KILL', processes);
  }

  /** Only to those that are still there: another program can have the number by now. */
  async #signal(name: string, processes: MachineProcess[]): Promise<void> {
    const now = await this.#cauldron.machine();
    const left = processes.filter((process) => now.processes.some((other) => isSame(process, other))).map(({ pid }) => String(pid));
    if (left.length) await this.#environment.spawn('sh', ['-c', `kill -${name} "$@"`, 'kill', ...left], { cwd: '/' }).ended;
  }
}

const coresOf = ({ cores }: Busy): string => (cores < 1.5 ? 'one processor core' : `${Math.round(cores)} processor cores`);
