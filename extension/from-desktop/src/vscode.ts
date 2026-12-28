// `vscode` as these extensions see it. On a desktop, they belong to the person who sits there. Here, a project says what
// they do, and the page that they are in has more than the project may use.

import * as vscode from 'vscode';
import { change } from '@cauldron/node-api';
import { betweenQuotes, onlyListed, type Manifest } from './rules.ts';

type Word = string | vscode.ShellQuotedString;

function asWord(word: Word): Word {
  const text = typeof word === 'string' ? word : word.value;
  const value = betweenQuotes(text);
  return value === undefined ? text : { value, quoting: vscode.ShellQuoting.Strong };
}

class ShellExecution extends vscode.ShellExecution {
  constructor(command: Word, args?: Word[] | vscode.ShellExecutionOptions, options?: vscode.ShellExecutionOptions) {
    if (Array.isArray(args)) super(command, args.map(asWord), options);
    else super(command as string, args);
  }
}

let listed = (_name: string, value: unknown): unknown => value;
/** Has to be called before the extension reads its settings. */
export const setManifest = (manifest: Manifest): void => void (listed = onlyListed(manifest));

const workspace = change(vscode.workspace, {
  getConfiguration(section, scope) {
    const configuration = vscode.workspace.getConfiguration(section, scope);
    const get = (name: string, otherwise?: unknown) => listed(section ? `${section}.${name}` : name, configuration.get(name, otherwise));
    return Object.create(configuration, { get: { value: get } });
  },
});

/** Pages of the project open, others ask, and Cauldron's own never do, as for installed extensions. */
const openPage = async (address: string) => (await vscode.commands.executeCommand<boolean>('_cauldron.openPage', address)) ?? false;
const env = change(vscode.env, { openExternal: (address) => openPage(address.toString(true)) });

const commands = change(vscode.commands, {
  // The browser inside of VS Code for the desktop.
  executeCommand: <T>(command: string, ...rest: unknown[]) =>
    command === 'workbench.action.browser.open' ? (openPage(String(rest[0])) as Promise<T>) : vscode.commands.executeCommand<T>(command, ...rest),
});

export const facade = change(vscode, { commands, env, workspace, ShellExecution });
