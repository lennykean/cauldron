// Where a window can go: into a dev environment, into any other container, or to Cauldron itself.

import * as vscode from 'vscode';
import type { ContainerSummary } from '@cauldron/api-client';
import { imageOf, nameOf, stateOf } from '@cauldron/shared';
import { ENVIRONMENT, type Place, type Wanted } from '../place.ts';
import { isOwnTerminal } from '../terminals/own.ts';

/** A place to go to. Without a name, it is Cauldron itself. */
export type Destination = Wanted & { apart?: boolean };

interface Item extends vscode.QuickPickItem {
  wanted?: Wanted;
  is?: 'new' | 'access';
}

const APART: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('empty-window'), tooltip: 'New tab' };

const NEW: Item = { label: 'Create Environment…', description: 'empty or from Git', iconPath: new vscode.ThemeIcon('add'), alwaysShow: true, is: 'new' };

/** Asks the user. The answer can also be that they want a new project, if there can be one, or to see what this one may use. */
export function pickPlace(containers: readonly ContainerSummary[], here: Place | undefined, canBeNew: boolean): Promise<Destination | 'new' | 'access' | undefined> {
  const { promise, resolve } = Promise.withResolvers<Destination | 'new' | 'access' | undefined>();
  const list = vscode.window.createQuickPick<Item>();
  list.placeholder = canBeNew ? 'Open or create an environment' : 'Open an environment or container';
  list.matchOnDescription = true;
  const places = itemsFor(containers, here);
  const ofThis: Item[] = here?.isEnvironment ? [{ label: here.name, kind: vscode.QuickPickItemKind.Separator }, { label: 'Access…', iconPath: new vscode.ThemeIcon('shield'), is: 'access' }] : [];
  list.items = [...ofThis, ...places, ...(canBeNew ? [NEW] : [])];
  // Enter is for a project.
  list.activeItems = places.filter(({ kind }) => kind !== vscode.QuickPickItemKind.Separator).slice(0, 1);
  const choose = (item: Item | undefined, apart: boolean) => {
    resolve(item?.is ?? (item?.wanted && { ...item.wanted, apart }));
    list.hide();
  };
  list.onDidAccept(() => choose(list.selectedItems[0], false));
  list.onDidTriggerItemButton(({ item }) => choose(item, true));
  list.onDidHide(() => {
    resolve(undefined);
    list.dispose();
  });
  list.show();
  return promise;
}

function itemsFor(containers: readonly ContainerSummary[], here: Place | undefined): Item[] {
  const item = (container: ContainerSummary, wanted: Wanted, name: string): Item => ({
    label: name,
    description: `${stateOf(container)} · ${imageOf(container)}${container.Id === here?.container ? ' · this window' : ''}`,
    iconPath: new vscode.ThemeIcon(wanted.environment ? 'code' : 'package'),
    buttons: [APART],
    wanted,
  });
  const others = containers.filter((container) => !isOwnTerminal(container));
  const environments = others.filter(({ Labels }) => Labels[ENVIRONMENT]);
  const rest = others.filter(({ Labels, State }) => !Labels[ENVIRONMENT] && State === 'running');
  const section = (label: string, items: Item[]): Item[] => (items.length > 0 ? [{ label, kind: vscode.QuickPickItemKind.Separator }, ...items] : []);
  return [
    ...section('Environments', environments.map((container) => item(container, { environment: container.Labels[ENVIRONMENT]! }, container.Labels[ENVIRONMENT]!))),
    ...section('Containers', rest.map((container) => item(container, { container: nameOf(container) }, nameOf(container)))),
    ...section('This machine', [{ label: 'Cauldron', description: `all containers${here ? '' : ' · this window'}`, iconPath: new vscode.ThemeIcon('home'), buttons: [APART], wanted: {} }]),
  ];
}
