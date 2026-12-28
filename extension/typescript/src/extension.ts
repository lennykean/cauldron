// VS Code's TypeScript extension, in its version for the desktop, with the container as the computer below it.
//
// The page would otherwise use the version for browsers, which does not follow links and knows nothing outside of the
// project's folder. So packages from pnpm and of workspaces would be missing there.

import * as vscode from 'vscode';
import { containerHost, setHost, shareNames } from '@cauldron/node-api';
import { forkInWorker } from '@cauldron/node-worker';
import type { ContainerTools } from '../../container-tools/api.ts';
import { hostFiles } from '../../node-worker/src/host-files.ts';
import * as desktop from 'vscode-typescript/extension';
import { openFiles } from './files.ts';
import { TYPESCRIPT } from './places.ts';

export async function activate(context: vscode.ExtensionContext): Promise<unknown> {
  const tools = await vscode.extensions.getExtension<ContainerTools>('cauldron.container-tools')!.activate();
  const environment = await tools.environment;
  if (!environment) throw new Error('This window is in no container');
  const at = (name: string) => vscode.Uri.joinPath(context.extensionUri, name).toString(true);
  const { files, seat } = await openFiles(context, environment.container, {
    worker: at('dist/files-worker.js'),
    packs: [{ folder: TYPESCRIPT, url: at('dist/typescript.pack') }],
  });
  const names = new SharedArrayBuffer(1 << 14);
  shareNames(names);
  const { home, user } = environment;
  setHost({
    ...containerHost(tools.connection, environment),
    filesSync: hostFiles(files),
    fork: (script, args, options) => forkInWorker({ worker: at('dist/node-worker.js'), home, user, seat, names }, script, args, options),
  });
  return desktop.activate(context);
}

export const deactivate = () => desktop.deactivate();
