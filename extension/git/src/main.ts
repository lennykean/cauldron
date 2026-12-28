// VS Code's own Git extension, for the container that is open in the editor. Everything that people see is
// VS Code's code, unchanged, and runs in the page. Only `git` runs in the container: see node/child_process.ts.

import * as vscode from 'vscode';
import { CauldronClient } from '@cauldron/api-client';
import type { ContainerTools } from '../../container-tools/api.ts';
import { setEnvironment } from './environment.ts';
import { process } from './node/process.ts';
import { refreshSooner } from './overrides.ts';
import { explainOldLocks } from './interrupted.ts';
import { askWhoCommits } from './who.ts';
import * as git from 'vscode-git/main';
import { GitExtensionImpl } from 'vscode-git/api/extension';
import { GitEditor } from 'vscode-git/gitEditor';

export async function activate(context: vscode.ExtensionContext): Promise<unknown> {
  const tools = await vscode.extensions.getExtension<ContainerTools>('cauldron.container-tools')!.activate();
  const environment = await tools.environment;
  // Without an open container, there is nothing that Git could work on.
  if (!environment) return new GitExtensionImpl();
  const { home, folder, env, container } = environment;
  Object.assign(process.env, env);
  const { files } = new CauldronClient(tools.connection);
  const place = { container };
  setEnvironment({
    home,
    folder,
    env,
    place,
    files,
    spawn: (...program) => environment.spawn(...program),
    edit: editInTab,
  });
  refreshSooner();
  askWhoCommits();
  explainOldLocks({
    changedAt: async (path) => (await files.stat(place, path)).modified,
    startedAt: async () => Date.parse((await tools.docker.containers.inspect(container)).State.StartedAt),
    remove: (path) => files.remove(place, path),
  });
  // Terminals that an older version has given something to still know it.
  context.environmentVariableCollection.clear();
  return git.activate(withoutTerminals(context));
}

/**
 * VS Code gives its own programs for passwords and commit messages to every terminal. They are files of this extension,
 * which no container has, so `git push` in a terminal began with an error. They also came after the first terminal had
 * begun, which then had a warning sign. Git's own questions and the logins of Cauldron work there without them.
 */
function withoutTerminals(context: vscode.ExtensionContext): vscode.ExtensionContext {
  const nothing = { clear() {}, replace() {}, description: undefined };
  return Object.create(context, { environmentVariableCollection: { value: nothing } });
}

async function editInTab(path: string): Promise<void> {
  await GitEditor.prototype.handle({ commitMessagePath: path });
  // VS Code can close a tab before it has saved the last words.
  const { fsPath } = vscode.Uri.file(path);
  const document = vscode.workspace.textDocuments.find(({ uri, isDirty }) => isDirty && uri.fsPath === fsPath);
  await document?.save();
}

export const deactivate = (): Promise<void> => git.deactivate();
