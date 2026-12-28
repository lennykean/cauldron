// js-debug gives a session to each program that somebody starts in its own terminal. The variables of that terminal
// are all that such a program needs. So for programs that run already, there is a terminal that nobody sees.

import * as vscode from 'vscode';
import { randomText } from '../../container-tools/src/random.ts';

/** What js-debug wants programs to have. */
export type Variables = Readonly<Record<string, string>>;

export interface HiddenTerminal {
  variables: Variables;
  /** The debugger does not wait for programs any more. */
  close(): void;
}

const PREFIX = 'cauldron-hidden-';
const waiting = new Map<string, (terminal: HiddenTerminal) => void>();
/** For the terminal that opens just now. */
let options: object = {};
let last: Promise<unknown> = Promise.resolve();
const closed = new vscode.EventEmitter<vscode.Terminal>();

/** `wanted` are options of a launch.json with the type `node-terminal`, such as `localRoot`, for the sessions of its programs. */
export function openHiddenTerminal(folder: vscode.WorkspaceFolder | undefined, wanted: object): Promise<HiddenTerminal> {
  // One after the other, because of `options`.
  const opened = last.then(async () => {
    const name = PREFIX + randomText();
    const opened = new Promise<HiddenTerminal>((resolve) => waiting.set(name, resolve));
    options = wanted;
    try {
      await vscode.commands.executeCommand('extension.js-debug.createDebuggerTerminal', undefined, folder, { name });
      return await opened;
    } finally {
      options = {};
    }
  });
  last = opened.catch(() => {});
  return opened;
}

/** js-debug reads the options for the sessions of a terminal from this setting, and from nowhere else. */
export function withOptions(configuration: vscode.WorkspaceConfiguration): vscode.WorkspaceConfiguration {
  return Object.create(configuration, {
    get: { value: (name: string, otherwise?: unknown) => (name === 'debug.javascript.terminalOptions' ? { ...configuration.get<object>(name), ...options } : configuration.get(name, otherwise)) },
  }) as vscode.WorkspaceConfiguration;
}

/** For `createTerminal`. Undefined if this one is for the user. */
export function hiddenTerminal({ name, env }: vscode.TerminalOptions): vscode.Terminal | undefined {
  const resolve = name === undefined ? undefined : waiting.get(name);
  if (!resolve) return undefined;
  waiting.delete(name!);
  const terminal = {
    name,
    creationOptions: {},
    processId: Promise.resolve(undefined),
    exitStatus: undefined,
    // js-debug leaves out programs that something starts before the user has typed anything.
    state: { isInteractedWith: true, shell: undefined },
    shellIntegration: undefined,
    sendText() {},
    show() {},
    hide() {},
    dispose: () => closed.fire(terminal),
  } as unknown as vscode.Terminal;
  const variables = Object.fromEntries(Object.entries(env ?? {}).flatMap(([name, value]) => (value ? [[name, value]] : [])));
  resolve({ variables, close: () => terminal.dispose() });
  return terminal;
}

/** Also for the hidden ones. */
export const onDidCloseTerminal: typeof vscode.window.onDidCloseTerminal = (listener, self, disposables) => {
  const both = vscode.Disposable.from(closed.event(listener, self), vscode.window.onDidCloseTerminal(listener, self));
  disposables?.push(both);
  return both;
};
