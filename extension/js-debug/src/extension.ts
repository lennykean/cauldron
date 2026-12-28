// VS Code's JavaScript debugger, with a container as its computer. build.ts puts the original in the place of
// `js-debug:extension`, without a change.

import * as vscode from 'vscode';
import { CauldronClient } from '@cauldron/api-client';
import { MEMORY, containerHost } from '@cauldron/node-api';
import chromehash from 'js-debug:chromehash';
import { attach, watchPorts, type Wanted } from './attach.ts';
import { useContainer } from './container.ts';
import { withProcessList } from './processes.ts';
import { findEnvironment } from './tools.ts';

interface Extension {
  activate(context: vscode.ExtensionContext): unknown;
}

declare const require: (name: string) => unknown;

export async function activate(context: vscode.ExtensionContext): Promise<unknown> {
  const here = await findEnvironment();
  // Without a container, there is nothing to debug.
  if (!here) return undefined;
  const { tools, environment, place, terminals } = here;
  const cauldron = new CauldronClient(tools.connection);
  const processes = async () => (await cauldron.machine()).processes.filter(({ container }) => container === environment.container);
  useContainer(terminals.on(withProcessList(containerHost(tools.connection, environment), processes)), place, chromehash);
  context.subscriptions.push(vscode.commands.registerCommand('cauldron.js-debug.attach', (wanted: Wanted) => attach(wanted)), ...watchPorts(environment.container));
  // It asks for the user's folder as soon as it loads, so it cannot load before.
  const original = require('js-debug:extension') as Extension;
  const storage = { storagePath: `${MEMORY}/js-debug`, globalStoragePath: `${MEMORY}/js-debug`, logPath: `${MEMORY}/js-debug/log` };
  return original.activate(Object.create(context, Object.fromEntries(Object.entries(storage).map(([name, value]) => [name, { value }]))));
}
