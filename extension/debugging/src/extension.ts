// The debuggers that Cauldron brings, except for that of JavaScript, which is VS Code's own: see ../js-debug.

import * as vscode from 'vscode';
import type { ContainerTools } from '../../container-tools/api.ts';
import { PythonAdapter } from './python/adapter.ts';
import { PythonConfigurations } from './python/configuration.ts';
import { PythonContainers } from './python/programs.ts';
import { PythonTools } from './python/tools.ts';
import { FROM_FILES, OWN } from './python/types.ts';
import { OwnTypes } from './own-types.ts';
import { RunningPrograms } from './running/connect.ts';
import type { InstalledDebugger } from './running/others.ts';
import { StartKey } from './start/key.ts';
import { PROJECT, ProjectStarts } from './start/project.ts';

export async function activate({ extensionUri, subscriptions, workspaceState }: vscode.ExtensionContext): Promise<void> {
  const starts = new ProjectStarts(workspaceState);
  const startKey = new StartKey();
  subscriptions.push(
    startKey,
    vscode.debug.registerDebugConfigurationProvider(PROJECT, starts),
    vscode.commands.registerCommand('cauldron.debugging.choose', () => starts.ask()),
  );

  const tools = await vscode.extensions.getExtension<ContainerTools>('cauldron.container-tools')?.activate();
  const environment = await tools?.environment;
  // Without a container, there is nothing to debug.
  if (!tools || !environment) return;

  const debugpy = new PythonTools(async () => vscode.workspace.fs.readFile(vscode.Uri.joinPath(extensionUri, 'python.tgz')));
  const programs = new PythonContainers(tools, debugpy, environment);
  const running = new RunningPrograms(tools, environment, programs, workspaceState, startKey);
  subscriptions.push(running);
  starts.running = running;
  const configurations = new PythonConfigurations(environment, running);
  const answerFor = (type: string) => vscode.debug.registerDebugConfigurationProvider(type, configurations);
  const types = new OwnTypes(FROM_FILES, answerFor);
  const know = (installed: InstalledDebugger[]) => {
    types.leaveTo(installed.map(({ type }) => type));
    running.others.installed = installed;
  };
  subscriptions.push(
    answerFor(OWN),
    types,
    vscode.debug.registerDebugAdapterDescriptorFactory(OWN, {
      createDebugAdapterDescriptor: async (session) => new vscode.DebugAdapterInlineImplementation(new PythonAdapter(await programs.of(session), session)),
    }),
    vscode.commands.registerCommand('cauldron.debugging.others', know),
  );
  // Also asks to hear of changes. Another editor around this extension does not have the command.
  know(await vscode.commands.executeCommand<InstalledDebugger[]>('_cauldron.debuggersOfInstalled').then((installed) => installed ?? [], () => []));
}
