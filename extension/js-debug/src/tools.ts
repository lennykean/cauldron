import * as vscode from 'vscode';
import { Pipes } from '@cauldron/debugging/pipes';
import { Terminals } from '@cauldron/debugging/terminal';
import type { ContainerTools, Environment } from '../../container-tools/api.ts';
import type { Place } from './inspectors.ts';
import { NumberedTerminals } from './terminals.ts';

interface Here {
  tools: ContainerTools;
  environment: Environment;
  place: Place;
  terminals: NumberedTerminals;
}

/** The container that this window works in, and the way to the engine. Set by extension.ts, before js-debug loads. */
export let here: Here | undefined;

/** Nothing if the window is in no container. */
export async function findEnvironment(): Promise<Here | undefined> {
  const tools = await vscode.extensions.getExtension<ContainerTools>('cauldron.container-tools')?.activate();
  const environment = await tools?.environment;
  if (!tools || !environment) return undefined;
  const place = placeIn(environment);
  return (here = { tools, environment, place, terminals: new NumberedTerminals(new Terminals(tools, environment, place.pipes)) });
}

export const placeIn = (environment: Environment): Place => ({
  container: environment.container,
  pipes: new Pipes((script) => environment.spawn('sh', ['-c', script])),
  connect: (port) => environment.connect(port),
});
