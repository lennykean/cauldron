// `vscode` as js-debug sees it: the real one, except for what the web version of VS Code does in another way.

import * as vscode from 'vscode';
import { change, forget, getHost, remember } from '@cauldron/node-api';
import { SocketAdapter } from './adapter.ts';
import { bringBootloader } from './container.ts';
import { isType } from './folder.ts';
import { hiddenTerminal, onDidCloseTerminal, withOptions } from './hidden-terminal.ts';
import { insideWindow } from './inspectors.ts';
import { here } from './tools.ts';

const debug = change(vscode.debug, {
  registerDebugAdapterDescriptorFactory(type, factory) {
    // VS Code only takes those that package.json has.
    if (!isType(type)) return new vscode.Disposable(() => {});
    return vscode.debug.registerDebugAdapterDescriptorFactory(type, {
      async createDebugAdapterDescriptor(session, executable) {
        await Promise.all([bringBootloader(getHost()), fetchVariables(session.configuration)]);
        const descriptor = await insideWindow(() => factory.createDebugAdapterDescriptor(session, executable));
        if (!(descriptor instanceof vscode.DebugAdapterNamedPipeServer)) return descriptor;
        const adapter = new SocketAdapter(descriptor.path, ({ title = session.name, cwd, args, env = {} }) => here!.terminals.run({ name: title, cwd: cwd || undefined, command: args, env: variables(env) }));
        return new vscode.DebugAdapterInlineImplementation(adapter);
      },
    });
  },
});

const window = change(vscode.window, {
  // The terminals of a web page belong to extensions.
  createTerminal: ((options: vscode.TerminalOptions) =>
    hiddenTerminal(options) ??
    here!.environment.openTerminal({
      name: options.name ?? 'JavaScript Debug Terminal',
      cwd: typeof options.cwd === 'string' ? options.cwd : options.cwd?.fsPath,
      env: variables(options.env ?? {}),
    })) as typeof vscode.window.createTerminal,
  onDidCloseTerminal,
});

const workspace = change(vscode.workspace, { getConfiguration: (section, scope) => withOptions(vscode.workspace.getConfiguration(section, scope)) });

/** js-debug reads this file without waiting for it, which nobody can do with the files of a container. */
async function fetchVariables({ envFile }: vscode.DebugConfiguration): Promise<void> {
  if (typeof envFile !== 'string') return;
  try {
    remember(envFile, await vscode.workspace.fs.readFile(vscode.Uri.file(envFile)));
  } catch {
    forget(envFile);
  }
}

/** VS Code writes null for a variable that a program does not get. */
const variables = (env: Readonly<Record<string, string | null | undefined>>) => Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value ?? undefined]));

// Nothing about anybody's work goes to Microsoft. Without this, js-debug also asks there which experiments to take part in.
const env = change(vscode.env, { isTelemetryEnabled: false });

export const facade = change(vscode, { debug, env, window, workspace });
