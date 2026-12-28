// One of VS Code's own extensions for the desktop, with a container as its computer. build.ts puts the original in the
// place of `from-desktop:extension`.

import * as vscode from 'vscode';
import { containerHost, setHost } from '@cauldron/node-api';
import type { ContainerTools } from '../../container-tools/api.ts';
import { setManifest } from './vscode.ts';

interface Extension {
  activate(context: vscode.ExtensionContext): unknown;
}

declare const require: (name: string) => unknown;

export async function activate(context: vscode.ExtensionContext): Promise<unknown> {
  const tools = await vscode.extensions.getExtension<ContainerTools>('cauldron.container-tools')?.activate();
  const environment = await tools?.environment;
  // Without a container, there is no project.
  if (!tools || !environment) return undefined;
  setHost(containerHost(tools.connection, environment));
  setManifest(context.extension.packageJSON);
  // It can look at the computer as soon as it loads, so it cannot load before.
  const original = require('from-desktop:extension') as Extension;
  return original.activate(context);
}
