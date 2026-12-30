// Asks whose files somebody wants to see. What a volume holds is only in the names of those that use it, so these are in the
// list as well, and `mysql` finds a volume that has only a number for a name.

import * as vscode from 'vscode';
import type { AnyPlace, CauldronClient, KeptThing } from '@cauldron/api-client';
import { imageOf, nameOf, stateOf, type DockerStore } from '@cauldron/shared';
import { isOwnTerminal } from '../terminals/own.ts';
import { HOME } from './folders.ts';
import { sizeWords } from './sizes.ts';

interface Item extends vscode.QuickPickItem {
  files?: { place: AnyPlace; path: string };
}

export async function pickFiles(cauldron: CauldronClient, store: DockerStore, nameOfPlace: (place: AnyPlace) => string): Promise<Item['files']> {
  const picked = await vscode.window.showQuickPick(itemsFor(cauldron, store, nameOfPlace), { placeHolder: 'Open the files of a volume, a container or an environment', matchOnDescription: true });
  return picked?.files;
}

async function itemsFor(cauldron: CauldronClient, store: DockerStore, nameOfPlace: (place: AnyPlace) => string): Promise<Item[]> {
  // Without either of them, the list is only shorter.
  const [projects, { things }] = await Promise.all([cauldron.environments.list().catch(() => []), cauldron.kept().catch(() => ({ things: [] as KeptThing[] }))]);
  const { containers, volumes } = store.getSnapshot();
  const ofProjects = new Set(projects.map(({ volume }) => volume));
  const section = (label: string, items: Item[]): Item[] => (items.length > 0 ? [{ label, kind: vscode.QuickPickItemKind.Separator }, ...items] : []);
  const aboutVolume = (name: string): string => {
    const kept = things.find(({ kind, id }) => kind === 'volume' && id === name);
    const users = containers.filter((container) => !isOwnTerminal(container) && container.Mounts?.some((mount) => mount.Type === 'volume' && mount.Name === name));
    const last = kept?.lastUser;
    const by = users.length > 0 ? `used by ${users.map((container) => `${nameOf(container)} from ${imageOf(container)}`).join(', ')}` : last ? `left by ${last.container} from ${last.image}` : 'nobody uses it';
    return kept?.size == null ? by : `${sizeWords(kept.size)}, ${by}`;
  };
  return [
    ...section('Environments', projects.flatMap(({ name, volume, volumePath, state }) => (volume ? [{ label: name, description: state === 'running' ? 'runs' : 'stopped', iconPath: new vscode.ThemeIcon('repo'), files: { place: { volume }, path: volumePath || '/' } }] : []))),
    ...section('Volumes', volumes.filter(({ Name }) => !ofProjects.has(Name)).map(({ Name }) => ({ label: nameOfPlace({ volume: Name }), description: aboutVolume(Name), iconPath: new vscode.ThemeIcon('database'), files: { place: { volume: Name }, path: '/' } }))),
    ...section('Containers', containers.map((container) => ({ label: nameOf(container), description: `${stateOf(container)}, from ${imageOf(container)}`, iconPath: new vscode.ThemeIcon('package'), files: { place: { container: container.Id }, path: '/' } }))),
    ...section('Cauldron', [{ label: '~', description: 'Cauldron Home', iconPath: new vscode.ThemeIcon('home'), files: { place: { host: true }, path: HOME } }]),
  ];
}
